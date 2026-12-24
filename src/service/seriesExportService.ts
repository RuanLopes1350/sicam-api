import { withTransaction } from '../config/dbConfig.js';
import { logger } from '../config/loggerConfig.js';
import auditRepository from '../repository/auditRepository.js';
import caseRepository from '../repository/caseRepository.js';
import exportRepository from '../repository/exportRepository.js';
import runEventsRepository, { type SeriesExportProgress } from '../repository/runEventsRepository.js';
import runRepository from '../repository/runRepository.js';
import seriesExportRepository from '../repository/seriesExportRepository.js';
import seriesImageReviewRepository from '../repository/seriesImageReviewRepository.js';
import seriesRepository from '../repository/seriesRepository.js';
import { storageRepository } from '../repository/storageRepository.js';
import { DomainError } from '../utils/helpers/domainError.js';
import { ImageReviewRequiredError } from '../utils/helpers/imageReviewRequired.js';
import type { AuthenticatedUser, RequestClientContext } from '../utils/helpers/requestGuard.js';
import {
	ImageReviewDecisionBodySchema,
	ImageReviewParamsSchema,
	RequestSeriesExportBodySchema,
	SeriesExportDownloadQuerySchema,
	SeriesExportIdParamsSchema,
} from '../utils/validation/seriesExportValidation.js';
import { assertDetectionsReviewed, assertReadyForEmission } from '../utils/validation/emissionRules.js';
import { SeriesIdParamsSchema } from '../utils/validation/seriesValidation.js';
import { buildSeriesPackage } from './seriesPackageBuilder.js';
import { listPerimeterVertices } from '../utils/geo/cartography/plateAnnex.js';
import cbersImageService, { buildCbersFrameRequest } from './cbersImageService.js';

type ReviewRow = Awaited<ReturnType<typeof seriesImageReviewRepository.listBySeries>>[number];

const toReview = (row: ReviewRow) => ({
	id: row.id,
	year: row.year,
	acquiredAt: row.acquiredAt,
	cloudPct: Number(row.cloudPct),
	thumbnailDataUri: `data:image/png;base64,${row.thumbnailPng}`,
	decision: row.decision,
});

type ExportRow = NonNullable<Awaited<ReturnType<typeof seriesExportRepository.findById>>>;

const THUMBNAIL_SIDE_PX = 320;

// Retângulo do lote com a mesma folga das imagens do pacote: 25% do maior lado, no mínimo 150 m
function frameAroundAoi(vertices: ReadonlyArray<{ e: number; n: number }>): [number, number, number, number] {
	const eastings = vertices.map((vertex) => vertex.e);
	const northings = vertices.map((vertex) => vertex.n);
	const [west, east] = [Math.min(...eastings), Math.max(...eastings)];
	const [south, north] = [Math.min(...northings), Math.max(...northings)];
	const margin = Math.max(150, Math.max(east - west, north - south) * 0.25);
	return [west - margin, south - margin, east + margin, north + margin];
}

const toItem = (r: ExportRow, progress: SeriesExportProgress | null) => ({
	progress,
	id: r.id,
	seriesId: r.seriesId,
	status: r.status,
	upscale: r.upscale,
	focus: r.focus,
	mainImage: r.mainImage,
	fileCount: r.fileCount,
	pdfSizeBytes: r.pdfSizeBytes,
	pdfSha256: r.pdfSha256,
	zipSizeBytes: r.zipSizeBytes,
	zipSha256: r.zipSha256,
	errorCode: r.errorCode,
	errorDetail: r.errorDetail,
	queuedAt: r.queuedAt.toISOString(),
	finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
});

export class SeriesExportService {
	async requestExport(rawParams: unknown, rawBody: unknown, actor: AuthenticatedUser, ctx: RequestClientContext) {
		const { seriesId } = SeriesIdParamsSchema.parse(rawParams);
		const body = RequestSeriesExportBodySchema.parse(rawBody ?? {});

		const detail = await seriesRepository.findDetailById(seriesId);
		if (!detail) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série multitemporal não encontrada.');
		// Exportação só de série COMPLETA: um pacote parcial (ex.: 2018 a 2021 de uma série 2018 a 2025) nunca pode ser gerado
		const total = detail.runs.length;
		const done = detail.runs.filter((r) => ['ready_for_review', 'exporting', 'frozen'].includes(r.status)).length;
		if (detail.series.status === 'planning' || detail.series.status === 'running' || done < total) {
			throw new DomainError(
				'ERR_RUN_NOT_REVIEWABLE',
				`A série ainda não terminou: ${done} de ${total} comparações concluídas. Aguarde a conclusão para exportar o pacote completo.`,
			);
		}
		const ready = detail.runs.some((r) => ['ready_for_review', 'exporting', 'frozen'].includes(r.status));
		if (!ready) {
			throw new DomainError('ERR_RUN_NOT_REVIEWABLE', 'A série ainda não tem comparações concluídas para exportar.');
		}
		assertReadyForEmission(await caseRepository.findEmissionFields(detail.series.caseId));
		// As marcações de todas as comparações da série contam juntas
		const unreviewedCount = await runRepository.countUnreviewedFeatures(detail.runs.map((run) => run.runId));
		assertDetectionsReviewed(unreviewedCount, body.acknowledgeUnreviewed);
		if (await seriesExportRepository.hasActiveForSeries(seriesId)) {
			throw new DomainError('ERR_CONCURRENT_JOBS_LIMIT', 'Já existe uma exportação em andamento para esta série.');
		}

		const created = await seriesExportRepository.create({
			seriesId,
			upscale: body.upscale,
			focus: body.focus,
			mainImage: body.mainImage,
			requestedBy: actor.id,
		});
		try {
			await runEventsRepository.enqueueSeriesExportJob({
				exportId: created.id,
				seriesId,
				correlationId: ctx.correlationId,
			});
		} catch (err) {
			await seriesExportRepository.markFailed(created.id, 'ERR_INTERNAL_SERVER_ERROR', 'Falha ao enfileirar a exportação.');
			throw err;
		}
		return {
			exportId: created.id,
			seriesId,
			status: created.status,
			statusUrl: `/api/v1/series/${seriesId}/exports`,
		};
	}

	async listExports(rawParams: unknown) {
		const { seriesId } = SeriesIdParamsSchema.parse(rawParams);
		const rows = await seriesExportRepository.listBySeries(seriesId);
		const items = await Promise.all(
			rows.map(async (row) => {
				const active = row.status === 'queued' || row.status === 'processing';
				return toItem(row, active ? await runEventsRepository.getSeriesExportProgress(row.id) : null);
			}),
		);
		return { items };
	}

	async listImageReviews(rawParams: unknown) {
		const { seriesId } = SeriesIdParamsSchema.parse(rawParams);
		const rows = await seriesImageReviewRepository.listBySeries(seriesId);
		return { items: rows.map(toReview) };
	}

	// A resposta vale para os próximos pacotes da série e pode ser trocada
	async decideImageReview(rawParams: unknown, rawBody: unknown, actor: AuthenticatedUser, ctx: RequestClientContext) {
		const { seriesId, reviewId } = ImageReviewParamsSchema.parse(rawParams);
		const { decision } = ImageReviewDecisionBodySchema.parse(rawBody);
		const row = await seriesImageReviewRepository.decide({ seriesId, reviewId, decision, decidedBy: actor.id });
		if (!row) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Imagem em conferência não encontrada.');
		await auditRepository.insert({
			actorUserId: actor.id,
			action: 'series_image_reviewed',
			entityType: 'analysis_series',
			entityId: seriesId,
			ipAddress: ctx.ipAddress,
			userAgent: ctx.userAgent,
			correlationId: ctx.correlationId,
			metadata: { year: row.year, sceneId: row.sceneId, cloudPct: Number(row.cloudPct), decision },
		});
		return toReview(row);
	}

	// Miniaturas CBERS do lote no ano de referência, para o analista escolher o fundo do mapa principal
	async listMainImageOptions(rawParams: unknown) {
		const { seriesId } = SeriesIdParamsSchema.parse(rawParams);
		const detail = await seriesRepository.findDetailById(seriesId);
		if (!detail) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série multitemporal não encontrada.');
		const envelope = await caseRepository.findSpatialEnvelopeById(detail.series.caseId);
		if (!envelope) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Caso de análise não encontrado.');

		const bboxUtm = frameAroundAoi(listPerimeterVertices(envelope.aoiGeoJson, envelope.utmSrid));
		const referenceYear = detail.series.referenceYear;
		const referenceEpoch = detail.epochs.find((epoch) => epoch.year === referenceYear && epoch.acquiredAt);
		const targetDate = referenceEpoch?.acquiredAt?.toISOString().slice(0, 10) ?? `${referenceYear}-07-15`;

		const images = await cbersImageService.listOptions({
			request: buildCbersFrameRequest(envelope.utmSrid, bboxUtm, THUMBNAIL_SIDE_PX),
			targetDate,
		});
		return {
			items: images.map((image) => ({
				sceneId: image.sceneId,
				acquiredAt: image.acquiredAt,
				coveragePct: Number(image.validPct.toFixed(1)),
				thumbnailDataUri: `data:image/png;base64,${image.png.toString('base64')}`,
			})),
		};
	}

	// Executado pelo worker `series-export`
	async processExportJob(
		exportId: string,
		correlationId: string,
		onProgress?: (progress: SeriesExportProgress) => Promise<void>,
	): Promise<void> {
		const exp = await seriesExportRepository.findById(exportId);
		if (!exp) {
			logger.warn({ exportId }, 'Job series-export ignorado: exportação inexistente.');
			return;
		}
		if (exp.status === 'ready') return;
		await seriesExportRepository.markProcessing(exportId);

		const issuer = await exportRepository.findIssuerById(exp.requestedBy);
		if (!issuer) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Operador solicitante não encontrado.');

		const reviews = await seriesImageReviewRepository.listBySeries(exp.seriesId);
		const scenesDecided = (decision: 'approved' | 'rejected') => new Set(reviews.filter((row) => row.decision === decision).map((row) => row.sceneId));
		const options = {
			issuer: { fullName: issuer.fullName, registrationCode: issuer.registrationCode },
			upscale: exp.upscale,
			focus: exp.focus,
			mainImage: exp.mainImage,
			imageDecisions: { approved: scenesDecided('approved'), rejected: scenesDecided('rejected') },
			// Falha ao registrar o andamento não pode perder o pacote
			onProgress: async (pct: number, step: string) => {
				await onProgress?.({ pct, step }).catch((err) => logger.warn({ err, exportId }, 'Andamento do pacote não registrado.'));
			},
		};
		let pkg: Awaited<ReturnType<typeof buildSeriesPackage>>;
		try {
			pkg = await buildSeriesPackage(exp.seriesId, options);
		} catch (error) {
			// Guarda as cenas em dúvida para o analista responder; o erro segue e encerra este pedido
			if (error instanceof ImageReviewRequiredError) {
				await seriesImageReviewRepository.addMissing(
					error.pending.map(({ thumbnailPng, cloudPct, ...review }) => ({
						...review,
						seriesId: exp.seriesId,
						cloudPct: String(cloudPct),
						thumbnailPng: thumbnailPng.toString('base64'),
					})),
				);
			}
			throw error;
		}

		const base = `cases/${pkg.caseId}/series/${exp.seriesId}/exports/${exportId}`;
		const pdfKey = `${base}/SERIE_${pkg.protocolCode}_s${pkg.seriesNumber}.pdf`;
		const zipKey = `${base}/PACOTE_SERIE_${pkg.protocolCode}_s${pkg.seriesNumber}.zip`;
		const [storedPdf, storedZip] = await Promise.all([
			storageRepository.putPrivateObject({
				key: pdfKey,
				body: pkg.pdfBuffer,
				contentType: 'application/pdf',
				sha256Hex: pkg.pdfSha256,
				metadata: { caseId: pkg.caseId, seriesId: exp.seriesId, artifact: 'pdf', exportId },
			}),
			storageRepository.putPrivateObject({
				key: zipKey,
				body: pkg.zipBuffer,
				contentType: 'application/zip',
				sha256Hex: pkg.zipSha256,
				metadata: { caseId: pkg.caseId, seriesId: exp.seriesId, artifact: 'zip', exportId },
			}),
		]);

		await withTransaction(async (tx) => {
			await seriesExportRepository.markReady(
				exportId,
				{
					storageBucket: storedZip.bucket,
					pdfStorageKey: storedPdf.key,
					pdfSizeBytes: pkg.pdfBuffer.byteLength,
					pdfSha256: pkg.pdfSha256,
					zipStorageKey: storedZip.key,
					zipSizeBytes: pkg.zipBuffer.byteLength,
					zipSha256: pkg.zipSha256,
					fileCount: pkg.fileCount,
					manifest: pkg.manifest,
				},
				tx,
			);
			await auditRepository.insert(
				{
					actorUserId: exp.requestedBy,
					action: 'series_export_generated',
					entityType: 'analysis_series',
					entityId: exp.seriesId,
					correlationId,
					metadata: {
						exportId,
						caseId: pkg.caseId,
						protocolCode: pkg.protocolCode,
						seriesNumber: pkg.seriesNumber,
						upscale: exp.upscale,
						focus: exp.focus,
						pdfSha256: pkg.pdfSha256,
						zipSha256: pkg.zipSha256,
						fileCount: pkg.fileCount,
					},
				},
				tx,
			);
		});
	}

	async onExportFailed(exportId: string, errorCode: string, message: string): Promise<void> {
		await seriesExportRepository.markFailed(exportId, errorCode, message);
	}

	async downloadArtifact(rawParams: unknown, rawQuery: unknown, actor: AuthenticatedUser, ctx: RequestClientContext) {
		const { exportId } = SeriesExportIdParamsSchema.parse(rawParams);
		const { artifact } = SeriesExportDownloadQuerySchema.parse(rawQuery ?? {});
		const found = await seriesExportRepository.findForDownload(exportId);
		if (!found) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Exportação da série não encontrada.');
		const { exp } = found;
		if (exp.status !== 'ready' || !exp.zipStorageKey || !exp.pdfStorageKey) {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'O pacote desta exportação ainda não está disponível.');
		}
		const isPdf = artifact === 'pdf';
		const key = isPdf ? exp.pdfStorageKey : exp.zipStorageKey;
		const sha256 = (isPdf ? exp.pdfSha256 : exp.zipSha256)!;
		const sizeBytes = isPdf ? exp.pdfSizeBytes : exp.zipSizeBytes;
		const fileName = isPdf
			? `SERIE_${found.protocolCode}_s${found.seriesNumber}.pdf`
			: `PACOTE_SERIE_${found.protocolCode}_s${found.seriesNumber}.zip`;

		await auditRepository.insert({
			actorUserId: actor.id,
			action: 'series_export_downloaded',
			entityType: 'analysis_series',
			entityId: exp.seriesId,
			ipAddress: ctx.ipAddress,
			userAgent: ctx.userAgent,
			correlationId: ctx.correlationId,
			metadata: { exportId, artifact, sha256, fileName, caseId: found.caseId },
		});
		const s3 = await storageRepository.getPrivateObjectStream(key, exp.storageBucket ?? undefined);
		return {
			stream: s3.stream,
			contentType: isPdf ? 'application/pdf' : 'application/zip',
			sizeBytes: sizeBytes ?? undefined,
			sha256,
			fileName,
		};
	}
}

export default new SeriesExportService();
