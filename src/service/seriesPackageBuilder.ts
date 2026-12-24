// Pacote da série: PDF + PNGs avulsos (cena limpa, máscara da AOI, marcações do NDVI, camada transparente,
// pranchas de verificação com mapa do estado/grade UTM) + manifesto SHA-256 com métricas de custo.
// Este arquivo só conduz a receita; cada passo vive em src/service/seriesPackage/.
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import { DomainError } from '../utils/helpers/domainError.js';
import { ImageReviewRequiredError } from '../utils/helpers/imageReviewRequired.js';
import { buildDeterministicZipBuffer } from '../utils/geo/cartography/manifestAndZipBuilder.js';
import { renderSheetsToPdfAndPngs } from '../utils/geo/cartography/pdfRenderer.js';
import { buildPlateAnnexPages } from '../utils/geo/cartography/plateAnnex.js';
import { computeLockedCartographicFrame, MIN_SERIES_SCALE_DENOMINATOR } from '../utils/geo/cartography/scaleAndLayout.js';
import { buildTemporalSheets, wrapSheetsHtml } from '../utils/geo/cartography/seriesPlates.js';
import type { SceneDecisions } from './cbersImageService.js';
import { loadSeriesData } from './seriesPackage/loadSeriesData.js';
import { buildMainSheetEntry } from './seriesPackage/mainSheet.js';
import { createFileCollector } from './seriesPackage/packageFiles.js';
import { buildManifest } from './seriesPackage/packageManifest.js';
import type { Sheet } from './seriesPackage/packageTypes.js';
import { addComparisonMarkings, addHighResolutionImages, renderSceneImages } from './seriesPackage/sceneImages.js';
import { buildSheetCommons, computeFingerprint } from './seriesPackage/sheetCommons.js';
import { buildAutomaticAreas, buildSummarySheetEntry, buildVerificationSheets } from './seriesPackage/seriesSheets.js';
import { buildTemporalPanels } from './seriesPackage/temporalPanels.js';
import { listAnchors, planOutcomeLabel } from './seriesPackageFormat.js';

export interface SeriesPackageOptions {
	issuer: { fullName: string; registrationCode: string };
	// Ampliação das imagens avulsas sobre o raster nativo de 10 m: 1 = nativo, 2 = padrão, 4 = alta (Lanczos)
	upscale?: number;
	// Baixa imagens de alta resolução (Esri Wayback) ano a ano; padrão: ligado fora de testes
	highRes?: boolean;
	// Fundo do mapa principal: 'auto' (padrão), 'sentinel' ou o identificador de uma cena CBERS
	mainImage?: string;
	// Respostas do analista sobre as cenas em dúvida de nuvem
	imageDecisions?: SceneDecisions;
	// 'aoi' (padrão): recorta na AOI + 25% de margem; 'contexto': raster inteiro da grade canônica
	focus?: 'aoi' | 'contexto';
	// Escala de renderização dos PNGs das pranchas (2 ≈ 190 DPI; 3.125 ≈ 300 DPI)
	pngScale?: number;
	emittedAt?: Date;
	onProgress?: (pct: number, step: string) => Promise<void>;
}

export interface SeriesPackageResult {
	pdfBuffer: Buffer;
	pdfSha256: string;
	zipBuffer: Buffer;
	zipSha256: string;
	manifest: Record<string, unknown>;
	fileCount: number;
	caseId: string;
	seriesNumber: number;
	protocolCode: string;
}

// Mede o pico de memória do processo enquanto o pacote é gerado (leitura a cada 200 ms)
function startPeakMemorySampler() {
	let peakRss = 0;
	const timer = setInterval(() => {
		peakRss = Math.max(peakRss, process.memoryUsage().rss);
	}, 200);
	return {
		stop(): number {
			clearInterval(timer);
			return peakRss;
		},
	};
}

// Âncoras Landsat são de 30 m: aparecem, e o resumo avisa que a resolução é baixa
function anchorImageNotes(anchors: ReadonlyArray<{ year: number; rgbStorageKey?: string | null }>, expectSharp: boolean): string[] {
	if (!expectSharp) {
		return [];
	}
	return anchors.filter((anchor) => anchor.rgbStorageKey).map((anchor) => `${anchor.year}: imagem Landsat de 30 m (baixa resolução).`);
}

// Roda um passo e guarda quanto ele levou
async function timed<T>(steps: Record<string, number>, name: string, work: () => Promise<T>): Promise<T> {
	const started = Date.now();
	try {
		return await work();
	} finally {
		steps[name] = Date.now() - started;
	}
}

export async function buildSeriesPackage(seriesId: string, opts: SeriesPackageOptions): Promise<SeriesPackageResult> {
	const timings = { start: Date.now(), load: 0, images: 0, render: 0, zip: 0 };
	// Duração de cada passo grande, registrada no log para achar onde o pacote demora
	const steps: Record<string, number> = {};
	const memory = startPeakMemorySampler();
	try {
		const emittedAt = opts.emittedAt ?? new Date();
		const upscale = opts.upscale ?? 4;
		const focus = opts.focus ?? 'aoi';
		const pngScale = opts.pngScale ?? 3;
		const useHighRes = opts.highRes ?? env.NODE_ENV !== 'test';
		const progress = opts.onProgress ?? (async () => {});
		const files = createFileCollector();

		// 1. Dados da série
		const data = await loadSeriesData(seriesId, progress);
		const { first, series } = data;
		timings.load = Date.now() - timings.start;

		// A moldura das pranchas só depende da AOI; a imagem de 2 m é baixada já cobrindo-a
		const lockedFrame = computeLockedCartographicFrame(first.aoiBoundsUtm, 'A4', MIN_SERIES_SCALE_DENOMINATOR);

		// 2. Imagens avulsas (PNG + world file)
		await progress(25, 'Gerando imagens PNG (cena limpa, máscara da AOI, marcações do NDVI)');
		const imagesStart = Date.now();
		const images = await timed(steps, 'imagensAvulsasMs', () => renderSceneImages(data, { upscale, focus }, files));
		await progress(40, 'Baixando imagens de alta resolução ano a ano');
		// O download é a parte mais demorada: a barra anda de 40% a 55% conforme os anos
		const onYear = (year: number, position: number, total: number) =>
			progress(40 + Math.floor((15 * (position - 1)) / total), `Baixando a imagem de ${year} (${position} de ${total})`);
		const highRes = await timed(steps, 'altaResolucaoMs', () => addHighResolutionImages(data, images, files, useHighRes, lockedFrame.mapBboxUtm, onYear, opts.imageDecisions));
		// Imagem que existe mas não baixou não vira imagem borrada: nesse caso a carta espera
		if (images.requireSharp && highRes.failedYears.length > 0) {
			throw new DomainError(
				'ERR_EMISSION_BLOCKED',
				`A consulta de imagens falhou para o(s) ano(s) ${highRes.failedYears.join(', ')}. Gere o pacote de novo daqui a pouco. ${highRes.notes.join(' ')}`.trim(),
			);
		}
		if (highRes.pendingReviews.length > 0) {
			throw new ImageReviewRequiredError(highRes.pendingReviews);
		}
		// Ano sem imagem nítida em nenhuma fonte entra com a de 10 m, e o resumo diz isso
		const lowResolutionNotes = (images.requireSharp ? data.years.filter((year) => !images.sharpByYear.has(year)) : []).map(
			(year) => `${year}: não há imagem nítida deste ano; a carta mostra a imagem de 10 m usada no cálculo (baixa resolução).`,
		);
		await timed(steps, 'marcacoesMs', () => addComparisonMarkings(data, images, files));
		timings.images = Date.now() - imagesStart;

		// 3. Pranchas do PDF, numa única passada do Chromium
		await progress(55, 'Renderizando pranchas de verificação e PDF da série');
		const renderStart = Date.now();
		const fingerprint = computeFingerprint(data);
		const commonWithInset = await timed(steps, 'comunsDasPranchasMs', () => buildSheetCommons({ data, lockedFrame, fingerprint, issuer: opts.issuer, emittedAt, sharpByYear: images.sharpByYear }));
		const anchors = listAnchors(series.planSummary);
		const imageNotes = [...highRes.notes, ...lowResolutionNotes, ...anchorImageNotes(anchors, images.requireSharp)];
		const outcomeLabel = planOutcomeLabel(series.planSummary);
		const automaticAreas = buildAutomaticAreas(data);

		const panels = await timed(steps, 'paineisTemporaisMs', () => buildTemporalPanels(data, images, anchors, focus, files));
		// O quadro traz TODOS os anos da série (nenhum pode ficar de fora); passando de uma folha, ele continua na seguinte
		const temporalHtml = buildTemporalSheets(commonWithInset(128, 50), panels.items, panels.panelFrame.widthPx / panels.panelFrame.heightPx);

		const sheets: Sheet[] = [];
		sheets.push(
			await timed(steps, 'pranchaPrincipalMs', () =>
				buildMainSheetEntry({
					data,
					images,
					panels,
					common: commonWithInset(70, 44),
					automaticAreas,
					outcomeLabel,
					mainImageChoice: opts.mainImage ?? 'auto',
					imageDecisions: opts.imageDecisions,
					files,
				}),
			),
		);
		temporalHtml.forEach((html, index) => {
			sheets.push({ html, pngPath: `analise_temporal/analise_temporal_${String(index + 1).padStart(2, '0')}.png` });
		});
		sheets.push(buildSummarySheetEntry(data, commonWithInset(112, 56), automaticAreas, outcomeLabel, imageNotes));
		sheets.push(...(await timed(steps, 'pranchasDeVerificacaoMs', () => buildVerificationSheets(data, images, commonWithInset(128, 50), lockedFrame))));
		// Anexo com identificação e todos os vértices (as pranchas listam só os primeiros)
		buildPlateAnnexPages({ bundle: first, paperFormat: 'A4', fingerprint, issueLabel: `Série #${series.seriesNumber}` }).forEach((html, index) => {
			sheets.push({ html, pngPath: `anexo_vertices/anexo_${String(index + 1).padStart(2, '0')}.png` });
		});

		const rendered = await timed(steps, 'chromiumMs', () => renderSheetsToPdfAndPngs(wrapSheetsHtml(sheets.map((sheet) => sheet.html)), sheets.length, 'A4', pngScale));
		rendered.sheetPngs.forEach((png, index) => {
			const pngPath = sheets[index]?.pngPath;
			if (pngPath) files.add(pngPath, png);
		});
		timings.render = Date.now() - renderStart;

		// 4. Manifesto e .zip
		await progress(85, 'Empacotando arquivo .zip e selando hashes SHA-256');
		const zipStart = Date.now();
		const manifest = buildManifest({
			data,
			issuer: opts.issuer,
			emittedAt,
			fingerprint,
			frame: images.frame,
			focus,
			scaleDenominator: lockedFrame.scaleDenominator,
			pngScale,
			highRes,
			pdf: { sha256: rendered.pdfSha256, sizeBytes: rendered.pdfBuffer.byteLength },
			files: files.files,
			sheetCount: sheets.length,
			timings: { loadMs: timings.load, imagesMs: timings.images, renderMs: timings.render },
		});
		const zipEntries = [
			{ path: '01_serie_relatorio.pdf', buffer: rendered.pdfBuffer },
			...files.files.map((file) => ({ path: file.path, buffer: file.buffer })),
			{ path: '00_manifesto_serie.json', buffer: Buffer.from(JSON.stringify(manifest, null, 2)) },
		];
		const { zipBuffer, zipSha256 } = await timed(steps, 'zipMs', () => buildDeterministicZipBuffer(zipEntries, emittedAt));
		timings.zip = Date.now() - zipStart;
		await progress(100, 'Pacote da série concluído');

		(manifest.cost as Record<string, unknown>).zipMs = timings.zip;
		logger.info(
			{ seriesId, totalMs: Date.now() - timings.start, ...timings, steps, zipBytes: zipBuffer.byteLength, pdfBytes: rendered.pdfBuffer.byteLength, files: zipEntries.length },
			'Pacote da série gerado.',
		);
		return {
			pdfBuffer: rendered.pdfBuffer,
			pdfSha256: rendered.pdfSha256,
			zipBuffer,
			zipSha256,
			manifest,
			fileCount: zipEntries.length,
			caseId: first.caseId,
			seriesNumber: series.seriesNumber,
			protocolCode: first.protocolCode,
		};
	} finally {
		const peakRss = memory.stop();
		logger.info({ seriesId, nodePeakRssMb: Math.round(peakRss / 1048576) }, 'Pico de memória do processo Node na geração do pacote da série.');
	}
}
