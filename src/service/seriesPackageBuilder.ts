import { createHash } from 'node:crypto';
import { logger } from '../config/loggerConfig.js';
import { env } from '../config/env.js';
import cartographyRepository, { type CartographyRunBundle } from '../repository/cartographyRepository.js';
import seriesRepository from '../repository/seriesRepository.js';
import { storageRepository } from '../repository/storageRepository.js';
import brandingService from './brandingService.js';
import { createCanonicalGrid } from '../utils/geo/core/canonicalGrid.js';
import { renderIbgeInsetMapSvg } from '../utils/geo/cartography/insetMapSvg.js';
import { composeWaybackUtmFramePng } from '../utils/geo/cartography/waybackPlateComposer.js';
import { discoverLocalWaybackVintages } from '../utils/geo/waybackClient.js';
import { buildDeterministicZipBuffer } from '../utils/geo/cartography/manifestAndZipBuilder.js';
import { renderSheetsToPdfAndPngs } from '../utils/geo/cartography/pdfRenderer.js';
import { composePrintFramePngDataUri } from '../utils/geo/cartography/rasterFrameComposer.js';
import { computeLockedCartographicFrame, formatAreaPtBr } from '../utils/geo/cartography/scaleAndLayout.js';
import {
	buildComparisonSheet,
	buildMainSheet,
	buildSummarySheet,
	buildTemporalSheets,
	buildYearSheet,
	type SheetCommon,
	wrapSheetsHtml,
} from '../utils/geo/cartography/seriesPlates.js';
import { buildPlateAnnexPages, listPlateVertices } from '../utils/geo/cartography/plateAnnex.js';
import {
	buildSceneFrame,
	EXPORT_MIN_LONG_SIDE_PX,
	buildWorldFile,
	type FeatureForImage,
	renderAoiMaskScenePng,
	renderCleanScenePng,
	renderNdviMarkingsScenePng,
	renderNdviMarkingsTransparentPng,
} from '../utils/geo/cartography/seriesImages.js';
import { renderTemporalPanelSvg } from '../utils/geo/cartography/seriesTemporalPanel.js';
import { accessSketchBboxUtm, renderAccessSketchSvg } from '../utils/geo/cartography/accessSketch.js';
import { fetchOsmRoads } from '../utils/geo/osmRoadsClient.js';
import { getDb } from '../config/dbConfig.js';
import { analysisCases } from '../config/db/schema/cases.js';
import { eq } from 'drizzle-orm';
import { projectCoords } from '../utils/geo/projRegistry.js';
import { renderMapPanelSvg } from '../utils/geo/cartography/utmGridSvg.js';
import sharp from 'sharp';
import { DomainError } from '../utils/helpers/domainError.js';

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const SENSOR_LABEL: Record<string, string> = {
	aws_earth_search: 'Sentinel-2 L2A (AWS Earth Search)',
	inpe_bdc: 'Sentinel-2 L2A (INPE BDC)',
};
const ROLE_LABEL: Record<string, string> = {
	reference: 'Referência',
	clearing: 'Desmate',
	forest: 'Último ano com mata',
	pre_clearing: 'Anterior ao desmate',
	floor: 'Mais antigo examinado',
};
const OUTCOME_LABEL: Record<string, string> = {
	forest_found: 'Mata encontrada: desmate localizado no período',
	forest_present_now: 'Sem desmatamento relevante no ano de referência',
	forest_not_found: 'Sem mata recuperável nos anos examinados',
	insufficient_epochs: 'Cenas insuficientes para decidir',
};
// Imagens de alta resolução: lado maior de até 4096 px (~0,6 m/px numa moldura de 2,5 km); só aceita vintage a até 400 dias da cena Sentinel
const HIGHRES_MAX_SIDE_PX = 4096;
const HIGHRES_MAX_GAP_DAYS = 400;
const COMPARABLE_RUN_STATUS = new Set(['ready_for_review', 'exporting', 'frozen']);

export interface SeriesPackageOptions {
	issuer: { fullName: string; registrationCode: string };
	// Ampliação das imagens avulsas sobre o raster nativo de 10 m: 1 = nativo, 2 = padrão, 4 = alta (Lanczos)
	upscale?: number;
	/** Baixa imagens de alta resolução (Esri Wayback) ano a ano; padrão: ligado fora de testes */
	highRes?: boolean;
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

// Pacote da série: PDF + PNGs avulsos (cena limpa, máscara da AOI, marcações do NDVI, camada transparente,
// pranchas de verificação com mapa do estado/grade UTM) + manifesto SHA-256 com métricas de custo.
export async function buildSeriesPackage(
	seriesId: string,
	opts: SeriesPackageOptions,
): Promise<SeriesPackageResult> {
	const t = { start: Date.now(), load: 0, images: 0, render: 0, zip: 0 };
	let peakRss = 0;
	const sampler = setInterval(() => {
		peakRss = Math.max(peakRss, process.memoryUsage().rss);
	}, 200);
	try {
		const emittedAt = opts.emittedAt ?? new Date();
		const upscale = opts.upscale ?? 4;
		const focus = opts.focus ?? 'aoi';
		const pngScale = opts.pngScale ?? 3;
		const progress = opts.onProgress ?? (async () => {});

		const detail = await seriesRepository.findDetailById(seriesId);
		if (!detail) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série multitemporal não encontrada.');
		const { series, epochs, runs } = detail;
		const epochById = new Map(epochs.map((e) => [e.id, e]));

		const usableRuns = runs.filter((r) => COMPARABLE_RUN_STATUS.has(r.status) && r.fromEpochId && r.toEpochId);
		if (usableRuns.length === 0) {
			throw new DomainError(
				'ERR_RUN_NOT_REVIEWABLE',
				'A série ainda não tem comparações concluídas para exportar.',
			);
		}

		await progress(10, 'Carregando comparações, rasters e feições');
		const bundles = new Map<string, CartographyRunBundle>();
		for (const r of usableRuns) {
			const b = await cartographyRepository.findCartographyRunBundle(r.runId);
			if (b) bundles.set(r.runId, b);
		}
		const first = [...bundles.values()][0];
		if (!first) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execuções da série indisponíveis.');

		// Raster RGB por ano (T0 do par "de" e T1 do par "para"; o mesmo ano em dois pares só é baixado uma vez)
		const yearRaster = new Map<number, Buffer>();
		const fetchRaster = async (b: CartographyRunBundle, type: 't0_rgb' | 't1_rgb') => {
			const meta = b.rastersByType[type];
			if (!meta) return null;
			const obj = await storageRepository.getPrivateObjectBytes(meta.storageKey, meta.storageBucket);
			if (sha256(obj.buffer) !== meta.sha256) {
				throw new DomainError('ERR_INTERNAL_SERVER_ERROR', `Divergência de integridade no raster ${type}.`);
			}
			return obj.buffer;
		};
		for (const r of usableRuns) {
			const b = bundles.get(r.runId);
			if (!b) continue;
			const from = epochById.get(r.fromEpochId!)!;
			const to = epochById.get(r.toEpochId!)!;
			if (!yearRaster.has(from.year)) {
				const buf = await fetchRaster(b, 't0_rgb');
				if (buf) yearRaster.set(from.year, buf);
			}
			if (!yearRaster.has(to.year)) {
				const buf = await fetchRaster(b, 't1_rgb');
				if (buf) yearRaster.set(to.year, buf);
			}
		}
		const years = [...yearRaster.keys()].sort((a, b) => a - b);
		// Trava de integridade: o pacote precisa cobrir TODAS as comparações e TODOS os anos do plano
		if (usableRuns.length < runs.length) {
			throw new DomainError(
				'ERR_RUN_NOT_REVIEWABLE',
				`Exportação interrompida: só ${usableRuns.length} de ${runs.length} comparações da série estão concluídas.`,
			);
		}
		const plannedYears = series.planSummary?.years ?? [];
		const missingYears = plannedYears.filter((y) => !years.includes(y));
		if (missingYears.length > 0) {
			throw new DomainError(
				'ERR_RUN_NOT_REVIEWABLE',
				`Exportação interrompida: faltam imagens dos anos ${missingYears.join(', ')} previstos no plano.`,
			);
		}
		t.load = Date.now() - t.start;

		// ---- Moldura das imagens avulsas (grade canônica = extensão do raster) e moldura A4 das pranchas
		await progress(25, 'Gerando imagens PNG (cena limpa, máscara da AOI, marcações do NDVI)');
		const tImg = Date.now();
		const grid = createCanonicalGrid(first.aoiGeoJson, first.utmSrid);
		const gridBbox: [number, number, number, number] = [grid.e0, grid.n0, grid.e1, grid.n1];
		const frame = await buildSceneFrame(
			yearRaster.get(years[0]!)!,
			gridBbox,
			first.utmSrid,
			upscale,
			focus === 'aoi' ? first.aoiBoundsUtm : null,
			0.25,
			150,
			upscale > 1 ? EXPORT_MIN_LONG_SIDE_PX : 0,
		);
		const aoiRings = first.aoiGeoJson.coordinates as ReadonlyArray<ReadonlyArray<[number, number]>>;
		const damageRings = first.damage?.geoJson.coordinates.flat() as ReadonlyArray<ReadonlyArray<[number, number]>> | undefined;
		const pgw = buildWorldFile(frame);

		const files: Array<{ path: string; buffer: Buffer; mimeType: string }> = [];
		const add = (path: string, buffer: Buffer, mimeType = 'image/png') => files.push({ path, buffer, mimeType });
		const addGeoref = (pngPath: string) => add(pngPath.replace(/\.png$/, '.pgw'), Buffer.from(pgw), 'text/plain');

		const cleanByYear = new Map<number, Buffer>();
		for (const y of years) {
			const clean = await renderCleanScenePng(yearRaster.get(y)!, frame);
			cleanByYear.set(y, clean);
			const base = `anos/${y}/${y}`;
			add(`${base}_cena_limpa.png`, clean);
			addGeoref(`${base}_cena_limpa.png`);
			add(`${base}_mascara_aoi.png`, await renderAoiMaskScenePng(clean, aoiRings, frame));
			addGeoref(`${base}_mascara_aoi.png`);
		}

		// ---- Imagens avulsas de ALTA RESOLUÇÃO (Esri Wayback, ~0,3 a 1 m/px), uma por ano, na mesma moldura
		const highRes: Array<Record<string, unknown>> = [];
		const highResNotes: string[] = [];
		const wantHighRes = opts.highRes ?? (env.ENABLE_WAYBACK_HIRES && env.NODE_ENV !== 'test');
		if (wantHighRes) {
			await progress(40, 'Baixando imagens de alta resolução (Wayback) ano a ano');
			try {
				const discovery = await discoverLocalWaybackVintages({
					lon: first.aoiCenterLonLat[0],
					lat: first.aoiCenterLonLat[1],
				});
				const [fe0, fn0, fe1, fn1] = frame.bboxUtm;
				const longM = Math.max(fe1 - fe0, fn1 - fn0);
				const pxSizeM = Math.max(0.3, longM / HIGHRES_MAX_SIDE_PX);
				const hrW = Math.max(64, Math.round((fe1 - fe0) / pxSizeM));
				const hrH = Math.max(64, Math.round((fn1 - fn0) / pxSizeM));
				const hrFrame = { ...frame, widthPx: hrW, heightPx: hrH, upscale: 4 };
				const hrPgw = Buffer.from(buildWorldFile(hrFrame));
				const parseMs = (v: { effectiveDate: string; releaseDate: string }) => {
					const ms = Date.parse(v.effectiveDate);
					return Number.isFinite(ms) ? ms : Date.parse(v.releaseDate);
				};
				for (const y of years) {
					const ep = epochs.find((e) => e.year === y && e.acquiredAt);
					const targetMs = ep?.acquiredAt ? new Date(ep.acquiredAt).getTime() : Date.UTC(y, 6, 15);
					let best: (typeof discovery.vintages)[number] | null = null;
					let bestDist = Number.POSITIVE_INFINITY;
					for (const v of discovery.vintages) {
						const d = Math.abs(parseMs(v) - targetMs);
						if (d < bestDist) {
							best = v;
							bestDist = d;
						}
					}
					if (!best || bestDist > HIGHRES_MAX_GAP_DAYS * 86_400_000) {
						highResNotes.push(`${y}: sem imagem de alta resolução com data próxima (menos de ${HIGHRES_MAX_GAP_DAYS} dias).`);
						continue;
					}
					let composed: { buffer: Buffer; zoom: number } | null = null;
					for (const z of [18, 17]) {
						try {
							composed = await composeWaybackUtmFramePng({
								releaseNum: best.releaseNum,
								maxZoom: z,
								maxTiles: 900,
								utmSrid: first.utmSrid,
								mapBboxUtm: frame.bboxUtm,
								targetWidthPx: hrW,
								targetHeightPx: hrH,
							});
							break;
						} catch {
							composed = null;
						}
					}
					if (!composed) {
						highResNotes.push(`${y}: falha ao baixar os tiles de alta resolução.`);
						continue;
					}
					// JPEG q92: fotografia de satélite em PNG passaria de 25 MB por ano sem ganho de nitidez
					const toJpeg = (png: Buffer) => sharp(png).jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: '4:4:4' }).toBuffer();
					const base = `anos/${y}/${y}_alta_resolucao`;
					add(`${base}.jpg`, await toJpeg(composed.buffer), 'image/jpeg');
					add(`${base}.jgw`, hrPgw, 'text/plain');
					add(`${base}_mascara_aoi.jpg`, await toJpeg(await renderAoiMaskScenePng(composed.buffer, aoiRings, hrFrame)), 'image/jpeg');
					add(`${base}_mascara_aoi.jgw`, hrPgw, 'text/plain');
					highRes.push({
						year: y,
						file: `${base}.jpg`,
						widthPx: hrW,
						heightPx: hrH,
						pixelSizeM: Number(pxSizeM.toFixed(3)),
						tileZoom: composed.zoom,
						wayback: {
							releaseNum: best.releaseNum,
							captureDate: best.captureDate,
							effectiveDate: best.effectiveDate,
							sourceResolutionM: best.resolutionM,
							provider: best.providerLabel,
						},
						gapDaysToSentinel: Math.round(bestDist / 86_400_000),
					});
				}
			} catch (err) {
				highResNotes.push('Imagens de alta resolução indisponíveis (catálogo Wayback fora do ar).');
				logger.warn({ err }, 'Alta resolução Wayback indisponível na exportação da série.');
			}
		}

		const featuresOf = (b: CartographyRunBundle): FeatureForImage[] =>
			b.activeFeatures.map((f) => ({
				featureClass: f.featureClass,
				geomRings4674: f.geomGeoJson.coordinates as ReadonlyArray<ReadonlyArray<[number, number]>>,
			}));

		const comparisons = usableRuns
			.map((r) => ({ run: r, bundle: bundles.get(r.runId)!, from: epochById.get(r.fromEpochId!)!, to: epochById.get(r.toEpochId!)! }))
			.filter((c) => c.bundle && cleanByYear.has(c.to.year))
			.sort((a, b) => a.from.year - b.from.year || a.to.year - b.to.year);

		for (const c of comparisons) {
			const feats = featuresOf(c.bundle);
			const base = `comparacoes/${c.from.year}-${c.to.year}/${c.from.year}-${c.to.year}`;
			add(`${base}_marcacoes_ndvi.png`, await renderNdviMarkingsScenePng(cleanByYear.get(c.to.year)!, aoiRings, feats, frame));
			addGeoref(`${base}_marcacoes_ndvi.png`);
			add(`${base}_marcacoes_ndvi_transparente.png`, await renderNdviMarkingsTransparentPng(feats, frame));
			addGeoref(`${base}_marcacoes_ndvi_transparente.png`);
		}
		t.images = Date.now() - tImg;

		// ---- Pranchas de verificação (PDF + PNG por prancha) numa única passada do Chromium
		await progress(55, 'Renderizando pranchas de verificação e PDF da série');
		const tRender = Date.now();
		const lockedFrame = computeLockedCartographicFrame(first.aoiBoundsUtm, 'A4');
		const targetW = lockedFrame.layout.mapInnerWidthPx;
		const targetH = lockedFrame.layout.mapInnerHeightPx;
		const insetFor = (widthMm: number, heightMm: number) =>
			renderIbgeInsetMapSvg({
				widthMm,
				heightMm,
				stateUf: first.stateUf,
				stateName: first.ibgeInset.stateName,
				stateGeom: first.ibgeInset.stateGeom,
				municipalities: first.ibgeInset.municipalities,
				primaryMunicipalityIbge: first.primaryMunicipalityIbge,
				primaryMunicipalityName: first.primaryMunicipalityName,
				aoiCenterLonLat: first.aoiCenterLonLat,
			});
		const fingerprint = sha256(
			JSON.stringify({
				seriesId,
				runs: comparisons.map((c) => c.run.runId),
				rasters: years.map((y) => sha256(yearRaster.get(y)!)),
			}),
		);
		const commonBase = {
			protocolCode: first.protocolCode,
			seriesNumber: series.seriesNumber,
			title: first.title,
			municipality: first.primaryMunicipalityName,
			uf: first.stateUf,
			utmSrid: first.utmSrid,
			aoiAreaHa: first.aoiAreaHa,
			aoiCenterLonLat: first.aoiCenterLonLat,
			frame: lockedFrame,
			issuerLine: `${opts.issuer.fullName} (${opts.issuer.registrationCode})`,
			emittedAtLabel: emittedAt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
			fingerprintShort: `#${fingerprint.slice(0, 12)}`,
		};
		const ring0 = (aoiRings[0] ?? []) as ReadonlyArray<[number, number]>;
		const openRing = ring0.length > 1 && ring0[0]![0] === ring0[ring0.length - 1]![0] && ring0[0]![1] === ring0[ring0.length - 1]![1] ? ring0.slice(0, -1) : ring0;
		const aoiVertices = openRing.map(([lon, lat]) => {
			const [e, n] = projectCoords('EPSG:4674', `EPSG:${first.utmSrid}`, lon, lat);
			return { lon, lat, e, n };
		});
		const selectedEpochs = epochs.filter((e) => e.status === 'selected' && e.acquiredAt);
		const sensorYears = selectedEpochs.map((e) => e.year);
		const imageryLine =
			`Sentinel-2 L2A ${sensorYears.length ? `(${Math.min(...sensorYears)}-${Math.max(...sensorYears)})` : ''}` +
			(series.planSummary?.anchor ? `; Landsat (${series.planSummary.anchor.year}, âncora legal)` : '');
		// Identificação do responsável: colunas preparadas, sem fonte ainda (cadastro SEDAM) → normalmente em branco
		const [caseRow] = await getDb()
			.select({ name: analysisCases.responsibleName, doc: analysisCases.responsibleDocument, mun: analysisCases.responsibleMunicipality })
			.from(analysisCases)
			.where(eq(analysisCases.id, first.caseId))
			.limit(1);
		const responsible = { name: caseRow?.name ?? null, document: caseRow?.doc ?? null, municipality: caseRow?.mun ?? null };
		const brand = await brandingService.loadBrandInfo();
		const annotations: Pick<SheetCommon, 'damage' | 'referencePoint'> = {
			damage: first.damage
				? {
						areaHa: first.damage.areaHa,
						centroidLonLat: first.damage.centroidLonLat,
						vertices: listPlateVertices(first).filter((v) => v.label.startsWith('D')),
					}
				: null,
			referencePoint: first.referencePoint?.lonLat ?? null,
		};
		const common: SheetCommon = { ...commonBase, ...annotations, insetSvg: insetFor(128, 50), aoiVertices, imageryLine, responsible, brand };
		const commonSummary: SheetCommon = { ...commonBase, ...annotations, insetSvg: insetFor(112, 56), aoiVertices, imageryLine, responsible, brand };

		// Fundo da prancha em JPEG (q90): a foto é a parte pesada do PDF; grade, AOI e feições continuam vetoriais
		const jpegDataUri = async (pngDataUri: string) => {
			const raw = Buffer.from(pngDataUri.slice(pngDataUri.indexOf(',') + 1), 'base64');
			const jpg = await sharp(raw).flatten({ background: '#F1F5F9' }).jpeg({ quality: 93, mozjpeg: true }).toBuffer();
			return `data:image/jpeg;base64,${jpg.toString('base64')}`;
		};
		const panelFor = async (year: number, features: CartographyRunBundle['activeFeatures']) =>
			renderMapPanelSvg({
				panelKey: 't1',
				frame: lockedFrame,
				utmSrid: first.utmSrid,
				rgbDataUri: await jpegDataUri(
					await composePrintFramePngDataUri({
						sourcePngBuffer: yearRaster.get(year)!,
						gridBboxUtm: gridBbox,
						mapBboxUtm: lockedFrame.mapBboxUtm,
						targetWidthPx: targetW,
						targetHeightPx: targetH,
					}),
				),
				aoiGeoJson: first.aoiGeoJson,
				features,
				damageGeoJson: first.damage?.geoJson,
				referencePoint: first.referencePoint?.lonLat,
			});

		const sheetPaths: string[] = [];
		const sheetHtml: string[] = [];
		const epochByYear = new Map(epochs.map((e) => [e.year, e]));
		const sensorOf = (provider: string | null) => (provider ? (SENSOR_LABEL[provider] ?? provider) : '-');

		const plan = series.planSummary;
		sheetHtml.push(
			buildSummarySheet(commonSummary, {
				status: series.status,
				strategy: series.strategy === 'back_to_forest' ? 'Automática (voltar até achar mata)' : 'Anos definidos',
				referenceYear: series.referenceYear,
				presetName: series.presetName,
				engineVersion: series.engineVersion,
				planNotes: plan?.notes ?? [],
				planOutcomeLabel: plan ? (OUTCOME_LABEL[plan.outcome] ?? plan.outcome) : '-',
				epochs: [...epochs]
					.filter((e) => e.status === 'selected')
					.sort((a, b) => b.year - a.year)
					.map((e) => ({
						year: e.year,
						role: e.role ? (ROLE_LABEL[e.role] ?? e.role) : '-',
						acquiredAt: e.acquiredAt ? e.acquiredAt.toISOString().slice(0, 10) : '-',
						sensor: e.provider === 'inpe_bdc' ? 'Sentinel-2 (INPE)' : 'Sentinel-2 (AWS)',
						forestCoverPct: e.forestCoverPct != null ? Number(e.forestCoverPct) : null,
						inClearedPct: e.forestInClearedPct != null ? Number(e.forestInClearedPct) : null,
					})),
				comparisons: comparisons.map((c) => ({
					label: `${c.from.year} → ${c.to.year}`,
					deforestationHa: c.run.deforestationHa != null ? Number(c.run.deforestationHa) : null,
					degradationHa: c.run.degradationHa != null ? Number(c.run.degradationHa) : null,
					regrowthHa: c.run.regrowthHa != null ? Number(c.run.regrowthHa) : null,
				})),
				anchor: plan?.anchor ?? null,
			}),
		);
		sheetPaths.push('');

		// Quadro temporal (todos os anos na mesma moldura da AOI) - logo após o resumo
		const panelFrame = frame.upscale >= 2 ? frame : await buildSceneFrame(yearRaster.get(years[0]!)!, gridBbox, first.utmSrid, 2, focus === 'aoi' ? first.aoiBoundsUtm : null, 0.25, 150, EXPORT_MIN_LONG_SIDE_PX);
		const temporalItems: Array<{ svg: string }> = [];
		const panelJpgByYear = new Map<number, Buffer>();

		// Painel da âncora legal (Landsat de jul/2008): miniatura guardada no planejamento; séries antigas seguem sem ela
		const anchorInfo = plan?.anchor;
		if (anchorInfo?.rgbStorageKey) {
			try {
				const obj = await storageRepository.getPrivateObjectBytes(anchorInfo.rgbStorageKey);
				if (anchorInfo.rgbSha256 && sha256(obj.buffer) !== anchorInfo.rgbSha256) {
					throw new Error('Divergência de integridade na cena da âncora.');
				}
				const factor = Math.max(1, Math.round(panelFrame.widthPx / Math.max(1, panelFrame.crop.width)));
				const aFrame = await buildSceneFrame(obj.buffer, gridBbox, first.utmSrid, factor, focus === 'aoi' ? first.aoiBoundsUtm : null);
				const aClean = await renderCleanScenePng(obj.buffer, aFrame);
				const base = `anos/${anchorInfo.year}/${anchorInfo.year}`;
				const aPgw = Buffer.from(buildWorldFile(aFrame));
				add(`${base}_cena_limpa.png`, aClean);
				add(`${base}_cena_limpa.pgw`, aPgw, 'text/plain');
				add(`${base}_mascara_aoi.png`, await renderAoiMaskScenePng(aClean, aoiRings, aFrame));
				add(`${base}_mascara_aoi.pgw`, aPgw, 'text/plain');
				const aJpg = await sharp(aClean).jpeg({ quality: 93, mozjpeg: true }).toBuffer();
				temporalItems.push({
					svg: renderTemporalPanelSvg({
						jpegDataUri: `data:image/jpeg;base64,${aJpg.toString('base64')}`,
						widthPx: aFrame.widthPx,
						heightPx: aFrame.heightPx,
						bboxUtm: aFrame.bboxUtm,
						utmSrid: first.utmSrid,
						aoiRings4674: aoiRings,
						damageRings4674: damageRings,
						label: `${anchorInfo.sensor.replace(/^landsat-?/i, 'Landsat ')} · ${anchorInfo.acquiredAt.split('-').reverse().join('/')}`,
						subLabel: `Âncora legal ${anchorInfo.year} · ${formatAreaPtBr(anchorInfo.forestCoverPct, 0)}% mata`,
						nameForClip: `t${anchorInfo.year}`,
					}),
				});
			} catch (err) {
				logger.warn({ err, seriesId }, 'Painel da âncora omitido do quadro temporal.');
			}
		}
		for (const y of years) {
			const e = epochByYear.get(y);
			const clean = frame.upscale >= 2 ? cleanByYear.get(y)! : await renderCleanScenePng(yearRaster.get(y)!, panelFrame);
			const jpg = await sharp(clean).jpeg({ quality: 93, mozjpeg: true }).toBuffer();
			panelJpgByYear.set(y, jpg);
			const when = e?.acquiredAt ? e.acquiredAt.toISOString().slice(0, 10).split('-').reverse().join('/') : String(y);
			temporalItems.push({
				svg: renderTemporalPanelSvg({
					jpegDataUri: `data:image/jpeg;base64,${jpg.toString('base64')}`,
					widthPx: panelFrame.widthPx,
					heightPx: panelFrame.heightPx,
					bboxUtm: panelFrame.bboxUtm,
					utmSrid: first.utmSrid,
					aoiRings4674: aoiRings,
					damageRings4674: damageRings,
					label: `${sensorOf(e?.provider ?? null).split(' ')[0]} · ${when}`,
					subLabel: e?.forestCoverPct != null ? `Mata na AOI ${formatAreaPtBr(Number(e.forestCoverPct), 0)}%` : undefined,
					nameForClip: `t${y}`,
				}),
			});
		}
		const temporalSheets = buildTemporalSheets(common, temporalItems, panelFrame.widthPx / panelFrame.heightPx);
		temporalSheets.forEach((h, i) => {
			sheetHtml.push(h);
			sheetPaths.push(`analise_temporal/analise_temporal_${String(i + 1).padStart(2, '0')}.png`);
		});

		// Croqui de acesso (OpenStreetMap): falha de rede não derruba a exportação
		const sketchBbox = accessSketchBboxUtm(first.aoiBoundsUtm);
		const [swLon, swLat] = projectCoords(`EPSG:${first.utmSrid}`, 'EPSG:4674', sketchBbox[0], sketchBbox[1]);
		const [neLon, neLat] = projectCoords(`EPSG:${first.utmSrid}`, 'EPSG:4674', sketchBbox[2], sketchBbox[3]);
		const roads = await fetchOsmRoads([Math.min(swLon, neLon), Math.min(swLat, neLat), Math.max(swLon, neLon), Math.max(swLat, neLat)]);
		const sketchInput = { roads, bboxUtm: sketchBbox, utmSrid: first.utmSrid, aoiRings4674: aoiRings };
		add('croqui_acesso.png', await sharp(Buffer.from(renderAccessSketchSvg({ ...sketchInput, widthMm: 180, heightMm: 180 })), { density: 200 }).png({ compressionLevel: 6 }).toBuffer());

		// Carta principal (1ª folha): mapa da referência + estado + croqui + legenda + vértices + resultado
		const refYear = years[years.length - 1]!;
		const refEpoch = epochByYear.get(refYear);
		const refJpg = panelJpgByYear.get(refYear);
		if (refJpg) {
			const refWhen = refEpoch?.acquiredAt ? refEpoch.acquiredAt.toISOString().slice(0, 10).split('-').reverse().join('/') : String(refYear);
			const clearedHa = plan?.clearedAreaPct != null ? (plan.clearedAreaPct / 100) * first.aoiAreaHa : null;
			const findings: Array<[string, string]> = [['Resultado', plan ? (OUTCOME_LABEL[plan.outcome] ?? plan.outcome) : '-']];
			if (plan?.forestYear && plan?.clearingYear) findings.push(['Período do desmate', `entre ${plan.forestYear} (com mata) e ${plan.clearingYear}`]);
			if (clearedHa != null) findings.push(['Hoje sem mata', `${formatAreaPtBr(clearedHa)} ha (${formatAreaPtBr(plan!.clearedAreaPct!, 1)}% da AOI)`]);
			if (plan?.anchor) {
				findings.push([`Já sem mata em ${plan.anchor.year}`, `${formatAreaPtBr(plan.anchor.consolidatedHa)} ha`]);
				findings.push(['Desmatado depois', `${formatAreaPtBr(plan.anchor.afterCutoffHa)} ha`]);
			}
			const mainSvg = renderTemporalPanelSvg({
				jpegDataUri: `data:image/jpeg;base64,${refJpg.toString('base64')}`,
				widthPx: panelFrame.widthPx,
				heightPx: panelFrame.heightPx,
				bboxUtm: panelFrame.bboxUtm,
				utmSrid: first.utmSrid,
				aoiRings4674: aoiRings,
				damageRings4674: damageRings,
				label: `${sensorOf(refEpoch?.provider ?? null).split(' ')[0]} · ${refWhen}`,
				subLabel: 'Ano de referência',
				nameForClip: 'main',
				outlineColor: '#E11D48',
				refPoint: first.referencePoint?.lonLat ?? first.aoiCenterLonLat,
			});
			sheetHtml.unshift(
				buildMainSheet({ ...common, insetSvg: insetFor(70, 44) }, {
					mapSvg: mainSvg,
					sketchSvg: renderAccessSketchSvg({ ...sketchInput, widthMm: 76, heightMm: 76 }),
					roadsAvailable: roads !== null,
					referenceLabel: `Imagem de referência: ${sensorOf(refEpoch?.provider ?? null)}, ${refWhen}. Coordenadas geográficas SIRGAS 2000; grade UTM nas folhas por ano.`,
					findings,
				}),
			);
			sheetPaths.unshift('carta_principal.png');
		}

		for (const y of years) {
			const e = epochByYear.get(y);
			sheetHtml.push(
				buildYearSheet(
					common,
					{
						year: y,
						sensor: sensorOf(e?.provider ?? null),
						acquiredAt: e?.acquiredAt ? e.acquiredAt.toISOString().slice(0, 10) : '-',
						cloudPct: e?.aoiCloudPct != null ? Number(e.aoiCloudPct) : null,
						forestCoverPct: e?.forestCoverPct != null ? Number(e.forestCoverPct) : null,
						role: e?.role ? (ROLE_LABEL[e.role] ?? e.role) : null,
					},
					await panelFor(y, []),
				),
			);
			sheetPaths.push(`anos/${y}/${y}_verificacao.png`);
		}
		for (const c of comparisons) {
			sheetHtml.push(
				buildComparisonSheet(
					common,
					{
						fromYear: c.from.year,
						toYear: c.to.year,
						fromDate: c.from.acquiredAt ? c.from.acquiredAt.toISOString().slice(0, 10) : '-',
						toDate: c.to.acquiredAt ? c.to.acquiredAt.toISOString().slice(0, 10) : '-',
						deforestationHa: c.run.deforestationHa != null ? Number(c.run.deforestationHa) : null,
						degradationHa: c.run.degradationHa != null ? Number(c.run.degradationHa) : null,
						regrowthHa: c.run.regrowthHa != null ? Number(c.run.regrowthHa) : null,
						cloudMaskedHa: c.run.cloudMaskedHa != null ? Number(c.run.cloudMaskedHa) : null,
						featureClasses: [...new Set(c.bundle.activeFeatures.map((f) => f.featureClass))],
					},
					await panelFor(c.to.year, c.bundle.activeFeatures),
				),
			);
			sheetPaths.push(`comparacoes/${c.from.year}-${c.to.year}/${c.from.year}-${c.to.year}_verificacao.png`);
		}

		// Anexo com identificação e todos os vértices (as pranchas listam só os primeiros)
		buildPlateAnnexPages({
			bundle: first,
			paperFormat: 'A4',
			fingerprint,
			issueLabel: `Série #${series.seriesNumber}`,
		}).forEach((sheet, i) => {
			sheetHtml.push(sheet);
			sheetPaths.push(`anexo_vertices/anexo_${String(i + 1).padStart(2, '0')}.png`);
		});

		const rendered = await renderSheetsToPdfAndPngs(wrapSheetsHtml(sheetHtml), sheetHtml.length, 'A4', pngScale);
		rendered.sheetPngs.forEach((png, i) => {
			if (sheetPaths[i]) add(sheetPaths[i]!, png);
		});
		t.render = Date.now() - tRender;

		await progress(85, 'Empacotando arquivo .zip e selando hashes SHA-256');
		const tZip = Date.now();
		const manifest = {
			schema: 'sicam.series-package.v1',
			generatedAt: emittedAt.toISOString(),
			issuer: opts.issuer,
			case: { caseId: first.caseId, protocolCode: first.protocolCode, title: first.title, municipality: first.primaryMunicipalityName, uf: first.stateUf },
			series: { seriesId, seriesNumber: series.seriesNumber, strategy: series.strategy, referenceYear: series.referenceYear, years, presetName: series.presetName, engineVersion: series.engineVersion, planSummary: plan ?? null },
			highResolution: { source: 'Esri Wayback (World Imagery)', attribution: 'Esri, Maxar, Earthstar Geographics e comunidade de usuários GIS', items: highRes, notes: highResNotes },
			georeferencing: {
				crs: `EPSG:${first.utmSrid}`,
				note: 'PNGs avulsos compartilham a mesma moldura; cada um acompanha um .pgw (world file) para abrir georreferenciado em SIG.',
				frame: { bboxUtm: frame.bboxUtm, widthPx: frame.widthPx, heightPx: frame.heightPx, upscaleOverNative10m: frame.upscale, focus },
				sheets: { paper: 'A4 paisagem', scale: lockedFrame.scaleDenominator, pngScale },
			},
			fingerprintSha256: fingerprint,
			pdf: { path: '01_serie_relatorio.pdf', sha256: rendered.pdfSha256, sizeBytes: rendered.pdfBuffer.byteLength },
			files: files.map((f) => ({ path: f.path, mimeType: f.mimeType, sizeBytes: f.buffer.byteLength, sha256: sha256(f.buffer) })),
			cost: {
				imagesPng: files.filter((f) => f.path.endsWith('.png')).length,
				sheets: sheetHtml.length,
				loadMs: t.load,
				imagesMs: t.images,
				renderMs: t.render,
			},
		};
		const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2));
		const zipEntries = [
			{ path: '01_serie_relatorio.pdf', buffer: rendered.pdfBuffer },
			...files.map((f) => ({ path: f.path, buffer: f.buffer })),
			{ path: '00_manifesto_serie.json', buffer: manifestBuf },
		];
		const { zipBuffer, zipSha256 } = await buildDeterministicZipBuffer(zipEntries, emittedAt);
		t.zip = Date.now() - tZip;
		await progress(100, 'Pacote da série concluído');

		(manifest.cost as Record<string, unknown>).zipMs = t.zip;
		logger.info(
			{ seriesId, totalMs: Date.now() - t.start, ...t, zipBytes: zipBuffer.byteLength, pdfBytes: rendered.pdfBuffer.byteLength, files: zipEntries.length },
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
		clearInterval(sampler);
		logger.info({ seriesId, nodePeakRssMb: Math.round(peakRss / 1048576) }, 'Pico de memória do processo Node na geração do pacote da série.');
	}
}
