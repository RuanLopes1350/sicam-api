import { type Job, UnrecoverableError, Worker } from 'bullmq';
import type { RasterType } from '../config/db/schema/enums.js';
import { withTransaction } from '../config/dbConfig.js';
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import auditRepository from '../repository/auditRepository.js';
import runEventsRepository, {
	type GeoAnalysisJobPayload,
} from '../repository/runEventsRepository.js';
import runRepository, {
	type PersistRasterAssetInput,
} from '../repository/runRepository.js';
import { storageRepository } from '../repository/storageRepository.js';
import { loadDeforestationModelCached } from '../utils/geo/core/deforestationModel.js';
import { runGeoCoreAnalysisPipeline } from '../utils/geo/core/geoCorePipeline.js';
import type { SafeFetchOptions } from '../utils/helpers/antiSsrfHttp.js';
import { scheduleSeriesPrewarm } from '../service/seriesPrewarmService.js';
import seriesService from '../service/seriesService.js';
import { DomainError } from '../utils/helpers/domainError.js';

const RASTER_TYPES: readonly RasterType[] = [
	't0_rgb',
	't1_rgb',
	't0_false_color',
	't1_false_color',
	'delta_ndvi_mask',
];

const STAGE_PROGRESS_META: Record<
	'fetching_bands' | 'processing_ndvi' | 'vectorizing',
	{ progressPct: number; step: string }
> = {
	fetching_bands: {
		progressPct: 25,
		step: 'Lendo bandas COG Sentinel-2 (T0/T1)',
	},
	processing_ndvi: {
		progressPct: 60,
		step: 'Calculando Delta-NDVI e aplicando máscara SCL',
	},
	vectorizing: {
		progressPct: 85,
		step: 'Vetorizando polígonos e gerando evidências PNG',
	},
};

export interface GeoAnalysisWorkerOptions {
	concurrency?: number;
	safeFetchOptions?: SafeFetchOptions;
}

type WorkerContext = NonNullable<Awaited<ReturnType<typeof runRepository.findWorkerExecutionContext>>>;
type PipelineResult = Awaited<ReturnType<typeof runGeoCoreAnalysisPipeline>>;

// Guarda no armazenamento privado as 5 imagens de evidência e devolve os dados que o banco precisa registrar
async function uploadRasterEvidences(
	ctx: WorkerContext,
	runId: string,
	pipelineResult: PipelineResult,
): Promise<PersistRasterAssetInput[]> {
	return Promise.all(
		RASTER_TYPES.map(async (assetType) => {
			const rendered = pipelineResult.postClassification.rasterEvidences.rasters[assetType];
			const key = storageRepository.buildRasterStorageKey(ctx.caseId, runId, assetType);
			const stored = await storageRepository.putPrivateObject({
				key,
				body: rendered.buffer,
				contentType: rendered.mimeType,
				sha256Hex: rendered.sha256,
				metadata: {
					caseId: ctx.caseId,
					runId,
					assetType,
				},
			});

			return {
				assetType,
				storageBucket: stored.bucket,
				storageKey: stored.key,
				mimeType: rendered.mimeType,
				sizeBytes: rendered.sizeBytes,
				sha256: stored.sha256,
				widthPx: rendered.widthPx,
				heightPx: rendered.heightPx,
				bounds4674: rendered.bounds4674,
			};
		}),
	);
}

// Grava o resultado no banco numa transação só (execução concluída, polígonos e auditoria)
async function completeRun(
	ctx: WorkerContext,
	runId: string,
	correlationId: string,
	pipelineResult: PipelineResult,
	uploadedRasters: PersistRasterAssetInput[],
) {
	return withTransaction(async (tx) => {
		const completed = await runRepository.completeRunInTransaction(
			{
				runId,
				utmSrid: ctx.utmSrid,
				aoiAreaHa: ctx.aoiAreaHa,
				aoiTotalPixels: pipelineResult.postClassification.filteredMetrics.aoiTotalPixels,
				cloudMaskedPixels: pipelineResult.postClassification.filteredMetrics.cloudMaskedPixels,
				noDataPixels: pipelineResult.postClassification.filteredMetrics.noDataPixels,
				dataQuality: pipelineResult.dataQuality,
				rasters: uploadedRasters,
				features: pipelineResult.postClassification.features,
			},
			tx,
		);

		await auditRepository.insert(
			{
				actorUserId: ctx.executedBy,
				action: 'run_completed',
				entityType: 'analysis_run',
				entityId: runId,
				correlationId,
				metadata: {
					caseId: ctx.caseId,
					engineVersion: pipelineResult.engineVersion,
					dataDegraded: pipelineResult.dataQuality.degraded,
					dataWarnings: pipelineResult.dataQuality.warnings,
					...completed,
				},
			},
			tx,
		);

		return completed;
	});
}

// Decide se a falha é definitiva (erro 4xx do domínio ou última tentativa) e, se for, marca a execução como falha.
// Devolve o que o chamador precisa para relançar o erro do jeito certo.
async function handleJobFailure(job: Job<GeoAnalysisJobPayload>, ctx: WorkerContext, err: unknown) {
	const { runId, correlationId } = job.data;
	const isDomain4xx =
		err instanceof DomainError && err.statusCode >= 400 && err.statusCode < 500;
	const errorCode =
		err instanceof DomainError ? err.errorCode : 'ERR_INTERNAL_SERVER_ERROR';
	const safeMessage =
		err instanceof DomainError
			? err.message
			: 'Falha inesperada durante o processamento multitemporal geo-core.';

	const maxAttempts = job.opts.attempts ?? 1;
	const isFinalAttempt = isDomain4xx || job.attemptsMade + 1 >= maxAttempts;

	logger.error(
		{
			runId,
			attempt: job.attemptsMade + 1,
			maxAttempts,
			isFinalAttempt,
			errorCode,
			err,
		},
		'Erro ao processar job geo-analysis',
	);

	if (isFinalAttempt) {
		await withTransaction(async (tx) => {
			await runRepository.markRunFailed(runId, errorCode, safeMessage, tx);
			await auditRepository.insert(
				{
					actorUserId: ctx.executedBy,
					action: 'run_failed',
					entityType: 'analysis_run',
					entityId: runId,
					correlationId,
					metadata: {
						caseId: ctx.caseId,
						errorCode,
						errorDetail: safeMessage,
					},
				},
				tx,
			);
		});

		await seriesService.refreshStatusForRun(runId).catch((e) => logger.warn({ err: e, runId }, 'Falha ao atualizar status da série.'));
		await runEventsRepository.publishEvent(runId, 'run.failed', {
			runId,
			status: 'failed',
			errorCode,
			message: safeMessage,
		});
	}
	return { isDomain4xx, safeMessage };
}

// Recalcula o estado da série a que a execução pertence. Se a série ficou pronta para revisão, começa a baixar as
// imagens de 2 m em segundo plano (sem esperar), enquanto a pessoa revisa. Nunca faz a análise falhar.
export async function refreshSeriesAfterRun(runId: string): Promise<void> {
	const refreshed = await seriesService.refreshStatusForRun(runId).catch((e) => {
		logger.warn({ err: e, runId }, 'Falha ao atualizar status da série.');
		return null;
	});
	if (refreshed?.status === 'ready_for_review') {
		void scheduleSeriesPrewarm(refreshed.seriesId);
	}
}

export async function processGeoAnalysisJob(
	job: Job<GeoAnalysisJobPayload>,
	opts: { safeFetchOptions?: SafeFetchOptions } = {},
): Promise<void> {
	const { runId, correlationId } = job.data;

	const ctx = await runRepository.findWorkerExecutionContext(runId);
	if (!ctx) {
		logger.warn({ runId }, 'Job geo-analysis ignorado: runId inexistente no PostgreSQL.');
		return;
	}

	if (
		ctx.status === 'ready_for_review' ||
		ctx.status === 'frozen' ||
		ctx.status === 'failed'
	) {
		logger.info(
			{ runId, status: ctx.status },
			'Job geo-analysis ignorado de forma idempotente (execução já finalizada).',
		);
		return;
	}

	// Tempo de cada etapa da análise (ms desde o início do job), para saber onde o tempo vai
	const startedAtMs = Date.now();
	const stageStartedAtMs: Record<string, number> = {};

	try {
		const t0Items = ctx.t0StacMetadata.items.map((item) => item.raw);
		const t1Items = ctx.t1StacMetadata.items.map((item) => item.raw);

		// Modelo configurado e inválido derruba a análise (de propósito): não se cai em silêncio para só NDVI
		const deforestationModel = env.DEFORESTATION_MODEL_DIR
			? await loadDeforestationModelCached(env.DEFORESTATION_MODEL_DIR)
			: null;

		const pipelineResult = await runGeoCoreAnalysisPipeline({
			aoiGeoJson: ctx.aoiGeoJson,
			utmSrid: ctx.utmSrid,
			t0Provider: ctx.t0Provider,
			t0Items,
			t1Provider: ctx.t1Provider,
			t1Items,
			algorithmParams: ctx.algorithmParams,
			maxPixelsGuard: env.GEO_MAX_PIXELS_GUARD,
			safeFetchOptions: opts.safeFetchOptions,
			deforestationModel,
			onStage: async (stage, detail) => {
				const stageMeta = STAGE_PROGRESS_META[stage];
				stageStartedAtMs[stage] = Date.now() - startedAtMs;
				await runRepository.updateRunProcessingStage(runId, stage);
				await runEventsRepository.publishEvent(runId, 'progress', {
					runId,
					status: stage,
					step: stageMeta.step,
					progressPct: stageMeta.progressPct,
					message: detail,
					timestamp: new Date().toISOString(),
				});
			},
		});

		const pipelineEndedAtMs = Date.now() - startedAtMs;
		const uploadedRasters = await uploadRasterEvidences(ctx, runId, pipelineResult);
		const uploadEndedAtMs = Date.now() - startedAtMs;

		const summary = await completeRun(ctx, runId, correlationId, pipelineResult, uploadedRasters);
		logger.info(
			{ runId, totalMs: Date.now() - startedAtMs, stageStartedAtMs, pipelineEndedAtMs, uploadEndedAtMs },
			'Análise concluída (tempos em ms desde o início).',
		);

		await refreshSeriesAfterRun(runId);

		await runEventsRepository.publishEvent(runId, 'run.ready_for_review', {
			runId,
			status: 'ready_for_review',
			summary: {
				deforestationHa: summary.deforestationHa,
				degradationHa: summary.degradationHa,
				regrowthHa: summary.regrowthHa,
				cloudMaskedHa: summary.cloudMaskedHa,
				featureCount: summary.featureCount,
			},
			dataQuality: {
				degraded: pipelineResult.dataQuality.degraded,
				warnings: pipelineResult.dataQuality.warnings,
			},
		});
	} catch (err) {
		const { isDomain4xx, safeMessage } = await handleJobFailure(job, ctx, err);

		if (isDomain4xx) {
			throw new UnrecoverableError(safeMessage);
		}
		throw err;
	}
}

export function startGeoAnalysisWorker(
	opts: GeoAnalysisWorkerOptions = {},
): Worker<GeoAnalysisJobPayload> {
	const worker = new Worker<GeoAnalysisJobPayload>(
		'geo-analysis',
		async (job) => processGeoAnalysisJob(job, { safeFetchOptions: opts.safeFetchOptions }),
		{
			connection: {
				url: env.REDIS_URL,
				maxRetriesPerRequest: null,
			},
			concurrency: opts.concurrency ?? 2,
			// Leitura de COG + vetorização pode passar de 30 s (padrão do BullMQ); a renovação automática do lock cobre o restante
			lockDuration: 300_000,
		},
	);

	worker.on('failed', (job, err) => {
		logger.error(
			{ jobId: job?.id, runId: job?.data?.runId, err: err.message },
			'Worker geo-analysis registrou falha no job.',
		);
	});

	return worker;
}
