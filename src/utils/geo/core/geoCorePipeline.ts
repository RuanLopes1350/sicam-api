import { isHazy } from '../haze.js';
import type { FeatureClass, StacProvider } from '../../../config/db/schema/enums.js';
import type { RunDataQuality, RunSceneDataQuality } from '../../../config/db/schema/runs.js';
import { DomainError } from '../../helpers/domainError.js';
import type { AlgorithmParams } from '../../../config/presets.js';
import type { SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import type { AoiPolygonGeoJson } from '../../validation/caseValidation.js';
import type { StacItemRaw } from '../stacClient.js';
import {
	buildCanonicalAoiMask,
	type CanonicalGrid,
	createCanonicalGrid,
} from './canonicalGrid.js';
import { type CanonicalSceneBands, readCanonicalSceneBands } from './cogBandReader.js';
import {
	buildModelValidMask,
	type LoadedDeforestationModel,
	modelDeforestationMask,
	type ModelRunSummary,
	predictDeforestationProbability,
	toModelScene,
} from './deforestationModel.js';
import {
	type ConnectedComponentsResult,
	extractApprovedComponents8Conn,
} from './connectedComponents.js';
import {
	applyMorphologicalOpeningCross3x3,
	buildAllowedDomainMask,
} from './morphology.js';
import {
	classifyMultitemporalNdvi,
	type NdviClassificationResult,
	PIXEL_CLASS,
	type PixelClassCode,
} from './ndviClassifier.js';
import {
	renderCanonicalEvidenceRasters,
	type RenderEvidenceRastersResult,
} from './rasterRenderer.js';
import {
	vectorizeAllComponents,
	type VectorizedFeaturePolygon,
} from './vectorizer.js';

export const GEO_CORE_ENGINE_VERSION = 'sicam-geo-core/1.1.0';

// Cobertura mínima de dados raster dentro da AOI para a análise ser considerada utilizável.
export const MIN_AOI_DATA_COVERAGE_PCT = 50;
// Abaixo disso a execução é concluída, porém marcada como degradada (buracos de dados na AOI).
export const DEGRADED_AOI_DATA_COVERAGE_PCT = 99;

export function evaluateSceneDataQuality(
	label: 'T0' | 'T1',
	scene: CanonicalSceneBands,
	aoiMask: Uint8Array,
): RunSceneDataQuality {
	let aoiPixels = 0;
	let withData = 0;
	for (let i = 0; i < aoiMask.length; i++) {
		if (aoiMask[i] !== 1) continue;
		aoiPixels++;
		// scl == 0 só ocorre onde nenhum tile cobriu o pixel (NoData)
		if (scene.scl[i] !== 0) withData++;
	}
	const coveragePct = aoiPixels > 0 ? Number(((withData / aoiPixels) * 100).toFixed(2)) : 0;

	if (coveragePct < MIN_AOI_DATA_COVERAGE_PCT) {
		const failures = scene.tileReports
			.filter((t) => t.status !== 'used')
			.map((t) => `${t.itemId}:${t.status}${t.detail ? `(${t.detail})` : ''}`)
			.join('; ');
		throw new DomainError(
			'ERR_SCENE_DATA_INCOMPLETE',
			`Cena ${label}: apenas ${coveragePct}% da AOI possui dados raster legíveis (mínimo ${MIN_AOI_DATA_COVERAGE_PCT}%).${failures ? ` Tiles: ${failures}` : ''}`.slice(0, 480),
		);
	}

	return {
		coveragePct,
		tiles: scene.tileReports.map((t) => ({ ...t })),
	};
}

export interface FilteredClassDistribution {
	aoiTotalPixels: number;
	validAnalyzedPixels: number;
	cloudMaskedPixels: number;
	// Pixels da AOI sem nenhum dado raster em T0 ou T1 (tile ausente/ilegível): NÃO são nuvem
	noDataPixels: number;
	deforestationPixels: number;
	degradationPixels: number;
	regrowthPixels: number;
	stablePixels: number;
	cloudObstructionPct: number;
	visibilityCompromisedWarning: boolean;
	approxValidAnalyzedHa: number;
	approxCloudMaskedHa: number;
	approxNoDataHa: number;
	approxDeforestationHa: number;
	approxDegradationHa: number;
	approxRegrowthHa: number;
	approxStableHa: number;
}

export interface PostClassificationResult {
	filteredClassMap: Uint8Array;
	filteredMetrics: FilteredClassDistribution;
	componentsByClass: Record<FeatureClass, ConnectedComponentsResult>;
	features: VectorizedFeaturePolygon[];
	rasterEvidences: RenderEvidenceRastersResult;
}

export interface GeoCorePipelineResult {
	engineVersion: string;
	grid: CanonicalGrid;
	aoiMask: Uint8Array;
	t0: CanonicalSceneBands;
	t1: CanonicalSceneBands;
	rawClassification: NdviClassificationResult;
	postClassification: PostClassificationResult;
	dataQuality: RunDataQuality;
	// Preenchido só quando a análise rodou com o modelo; null quando foi só NDVI
	modelRun: (ModelRunSummary & { modelOnlyPixels: number }) | null;
	// Probabilidade de desmatamento de cada pixel segundo o modelo (para dar a confiança de cada polígono)
	modelProbability: Float32Array | null;
}

function buildClassBinaryMask(classMap: Uint8Array, classCode: PixelClassCode): Uint8Array {
	const mask = new Uint8Array(classMap.length);
	for (let i = 0; i < classMap.length; i++) {
		if (classMap[i] === classCode) {
			mask[i] = 1;
		}
	}
	return mask;
}

// Spec Parte I - Seções 5 e 6: Morfologia 3x3, CCL 8-vizinhos + MMU, Vetorização e 5 PNGs PNG lossless
type SceneBandsInput = Pick<CanonicalSceneBands, 'blue' | 'green' | 'red' | 'nir' | 'scl'>;

// Hectares aproximados: cada pixel da grade canônica tem 10 m x 10 m = 0,01 ha
function pixelsToApproxHa(pixels: number): number {
	return Number((pixels * 0.01).toFixed(4));
}

// Limpa uma classe de mudança (abertura morfológica e remoção das áreas menores que a unidade mínima de mapeamento)
function extractApprovedComponentsOfClass(
	grid: CanonicalGrid,
	allowedDomainMask: Uint8Array,
	rawClassification: NdviClassificationResult,
	algorithmParams: AlgorithmParams,
	classCode: PixelClassCode,
	featureClass: FeatureClass,
): ConnectedComponentsResult {
	const rawBinaryMask = buildClassBinaryMask(rawClassification.classMap, classCode);
	const openedMask = applyMorphologicalOpeningCross3x3({
		binaryMask: rawBinaryMask,
		width: grid.width,
		height: grid.height,
		allowedDomainMask,
		kernelSize: algorithmParams.morphologicalKernel,
	});
	return extractApprovedComponents8Conn({
		binaryMask: openedMask,
		width: grid.width,
		height: grid.height,
		featureClass,
		minMappingUnitHa: algorithmParams.minMappingUnitHa,
		ndviT0: rawClassification.ndviT0,
		ndviT1: rawClassification.ndviT1,
		deltaNdvi: rawClassification.deltaNdvi,
	});
}

// Monta o mapa final de classes (só com as áreas aprovadas) e conta os pixels de cada categoria dentro da AOI
function buildFilteredClassMapAndMetrics(
	grid: CanonicalGrid,
	aoiMask: Uint8Array,
	t0: Pick<CanonicalSceneBands, 'scl'>,
	t1: Pick<CanonicalSceneBands, 'scl'>,
	rawClassification: NdviClassificationResult,
	approved: { deforestation: ConnectedComponentsResult; degradation: ConnectedComponentsResult; regrowth: ConnectedComponentsResult },
): { filteredClassMap: Uint8Array; filteredMetrics: FilteredClassDistribution } {
	const filteredClassMap = new Uint8Array(grid.pixelCount);
	let aoiTotalPixels = 0;
	let validAnalyzedPixels = 0;
	let cloudMaskedPixels = 0;
	let noDataPixels = 0;
	let deforestationPixels = 0;
	let degradationPixels = 0;
	let regrowthPixels = 0;
	let stablePixels = 0;

	for (let i = 0; i < grid.pixelCount; i++) {
		if (aoiMask[i] !== 1) {
			continue;
		}
		aoiTotalPixels++;

		if (rawClassification.classMap[i] === PIXEL_CLASS.CLOUD_OBSTRUCTED) {
			filteredClassMap[i] = PIXEL_CLASS.CLOUD_OBSTRUCTED;
			// scl == 0 só ocorre onde nenhum tile cobriu o pixel: é ausência de dado, não nuvem
			if (t0.scl[i] === 0 || t1.scl[i] === 0) {
				noDataPixels++;
			} else {
				cloudMaskedPixels++;
			}
			continue;
		}

		validAnalyzedPixels++;
		if (approved.deforestation.approvedMask[i] === 1) {
			filteredClassMap[i] = PIXEL_CLASS.DEFORESTATION;
			deforestationPixels++;
		} else if (approved.degradation.approvedMask[i] === 1) {
			filteredClassMap[i] = PIXEL_CLASS.DEGRADATION;
			degradationPixels++;
		} else if (approved.regrowth.approvedMask[i] === 1) {
			filteredClassMap[i] = PIXEL_CLASS.REGROWTH;
			regrowthPixels++;
		} else {
			filteredClassMap[i] = PIXEL_CLASS.STABLE;
			stablePixels++;
		}
	}

	const cloudObstructionPct =
		aoiTotalPixels > 0 ? Number(((cloudMaskedPixels / aoiTotalPixels) * 100).toFixed(2)) : 100;

	const filteredMetrics: FilteredClassDistribution = {
		aoiTotalPixels,
		validAnalyzedPixels,
		cloudMaskedPixels,
		noDataPixels,
		deforestationPixels,
		degradationPixels,
		regrowthPixels,
		stablePixels,
		cloudObstructionPct,
		visibilityCompromisedWarning: cloudObstructionPct > 50,
		approxValidAnalyzedHa: pixelsToApproxHa(validAnalyzedPixels),
		approxCloudMaskedHa: pixelsToApproxHa(cloudMaskedPixels),
		approxNoDataHa: pixelsToApproxHa(noDataPixels),
		approxDeforestationHa: pixelsToApproxHa(deforestationPixels),
		approxDegradationHa: pixelsToApproxHa(degradationPixels),
		approxRegrowthHa: pixelsToApproxHa(regrowthPixels),
		approxStableHa: pixelsToApproxHa(stablePixels),
	};
	return { filteredClassMap, filteredMetrics };
}

export type ChangeFeaturesResult = Omit<PostClassificationResult, 'rasterEvidences'>;

// Receita: 1. limpar cada classe de mudança, 2. montar o mapa final e as métricas, 3. vetorizar.
// Não gera as imagens de evidência (que precisam das quatro bandas): serve para medir o método sem elas.
export async function extractChangeFeatures(params: {
	grid: CanonicalGrid;
	aoiMask: Uint8Array;
	t0: Pick<CanonicalSceneBands, 'red' | 'nir' | 'scl'>;
	t1: Pick<CanonicalSceneBands, 'red' | 'nir' | 'scl'>;
	rawClassification: NdviClassificationResult;
	algorithmParams: AlgorithmParams;
	simplifyToleranceM?: number;
	onStage?: (stage: 'vectorizing', detail: string) => Promise<void> | void;
}): Promise<ChangeFeaturesResult> {
	const { grid, aoiMask, t0, t1, rawClassification, algorithmParams, simplifyToleranceM = 5.0, onStage } =
		params;

	const allowedDomainMask = buildAllowedDomainMask(aoiMask, rawClassification.classMap);
	const cleanClass = (classCode: PixelClassCode, featureClass: FeatureClass) =>
		extractApprovedComponentsOfClass(
			grid,
			allowedDomainMask,
			rawClassification,
			algorithmParams,
			classCode,
			featureClass,
		);

	const deforestationCcl = cleanClass(PIXEL_CLASS.DEFORESTATION, 'deforestation');
	const degradationCcl = cleanClass(PIXEL_CLASS.DEGRADATION, 'degradation');
	const regrowthCcl = cleanClass(PIXEL_CLASS.REGROWTH, 'regrowth');

	const { filteredClassMap, filteredMetrics } = buildFilteredClassMapAndMetrics(
		grid,
		aoiMask,
		t0,
		t1,
		rawClassification,
		{ deforestation: deforestationCcl, degradation: degradationCcl, regrowth: regrowthCcl },
	);

	await onStage?.('vectorizing', 'Vetorizando polígonos e renderizando evidências raster PNG.');

	const features = vectorizeAllComponents(
		[...deforestationCcl.components, ...degradationCcl.components, ...regrowthCcl.components],
		grid,
		simplifyToleranceM,
	);
	return {
		filteredClassMap,
		filteredMetrics,
		componentsByClass: {
			deforestation: deforestationCcl,
			degradation: degradationCcl,
			regrowth: regrowthCcl,
		},
		features,
	};
}

// Receita completa: as feições de mudança (extractChangeFeatures) mais as imagens de evidência
export async function executePostClassificationPipeline(params: {
	grid: CanonicalGrid;
	aoiMask: Uint8Array;
	t0: SceneBandsInput;
	t1: SceneBandsInput;
	rawClassification: NdviClassificationResult;
	algorithmParams: AlgorithmParams;
	simplifyToleranceM?: number;
	onStage?: (stage: 'vectorizing', detail: string) => Promise<void> | void;
}): Promise<PostClassificationResult> {
	const changes = await extractChangeFeatures(params);
	const rasterEvidences = await renderCanonicalEvidenceRasters({
		grid: params.grid,
		t0: params.t0,
		t1: params.t1,
		filteredClassMap: changes.filteredClassMap,
	});
	return { ...changes, rasterEvidences };
}

// Junta a opinião do modelo ao resultado do NDVI: onde o modelo aponta desmatamento e o NDVI deixou como estável,
// o pixel passa a ser desmatamento. Nuvem, degradação e rebrota do NDVI não mudam. Devolve quantos pixels foram acrescentados.
export function mergeModelDeforestation(
	classMap: Uint8Array,
	aoiMask: Uint8Array,
	modelMask: Uint8Array,
): number {
	let added = 0;
	for (let i = 0; i < classMap.length; i++) {
		if (aoiMask[i] === 1 && modelMask[i] === 1 && classMap[i] === PIXEL_CLASS.STABLE) {
			classMap[i] = PIXEL_CLASS.DEFORESTATION;
			added++;
		}
	}
	return added;
}

// Orquestrador completo do motor geo-core (Partes 1 + 2)
export async function runGeoCoreAnalysisPipeline(params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	t0Provider: StacProvider;
	t0Items: ReadonlyArray<StacItemRaw>;
	t1Provider: StacProvider;
	t1Items: ReadonlyArray<StacItemRaw>;
	algorithmParams: AlgorithmParams;
	maxPixelsGuard?: number;
	simplifyToleranceM?: number;
	safeFetchOptions?: SafeFetchOptions;
	// Modelo de desmatamento (rede neural em CPU). Sem ele, a análise é só NDVI, como sempre foi.
	deforestationModel?: LoadedDeforestationModel | null;
	onStage?: (
		stage: 'fetching_bands' | 'processing_ndvi' | 'vectorizing',
		detail: string,
	) => Promise<void> | void;
}): Promise<GeoCorePipelineResult> {
	const grid = createCanonicalGrid(params.aoiGeoJson, params.utmSrid, params.maxPixelsGuard);
	const aoiMask = buildCanonicalAoiMask(grid);

	if (params.onStage) {
		await params.onStage(
			'fetching_bands',
			`Lendo blocos COG de T0 e T1 na grade canônica (${grid.width}x${grid.height}).`,
		);
	}

	// O modelo precisa também do infravermelho de ondas curtas (SWIR); sem modelo a leitura continua igual
	const deforestationModel = params.deforestationModel ?? null;
	const withSwir = deforestationModel !== null;
	const [t0, t1] = await Promise.all([
		readCanonicalSceneBands({
			grid,
			provider: params.t0Provider,
			items: params.t0Items,
			safeFetchOptions: params.safeFetchOptions,
			withSwir,
		}),
		readCanonicalSceneBands({
			grid,
			provider: params.t1Provider,
			items: params.t1Items,
			safeFetchOptions: params.safeFetchOptions,
			withSwir,
		}),
	]);

	const t0Quality = evaluateSceneDataQuality('T0', t0, aoiMask);
	const t1Quality = evaluateSceneDataQuality('T1', t1, aoiMask);
	const warnings: string[] = [];
	for (const [label, scene] of [
		['T0', t0],
		['T1', t1],
	] as const) {
		if (isHazy(scene.blue)) {
			warnings.push(`${label}: fumaça ou névoa sobre a área; a mata em pé pode aparecer como desmatada. Refaça a análise com outra data.`);
		}
	}
	for (const [label, q] of [
		['T0', t0Quality],
		['T1', t1Quality],
	] as const) {
		if (q.coveragePct < DEGRADED_AOI_DATA_COVERAGE_PCT) {
			warnings.push(`${label}: cobertura de dados na AOI de ${q.coveragePct}%.`);
		}
		for (const tile of q.tiles) {
			if (tile.status === 'optical_unreadable' || tile.status === 'read_error') {
				warnings.push(`${label}: tile ${tile.itemId} ignorado (${tile.status}).`);
			}
		}
	}
	const dataQuality: RunDataQuality = {
		t0: t0Quality,
		t1: t1Quality,
		degraded: warnings.length > 0,
		warnings,
	};

	if (params.onStage) {
		await params.onStage(
			'processing_ndvi',
			warnings.length > 0
				? `Calculando NDVI multitemporal (ATENÇÃO - dados degradados: ${warnings.join(' ')})`
				: 'Calculando NDVI multitemporal e matriz de mudança.',
		);
	}

	const rawClassification = classifyMultitemporalNdvi({
		t0,
		t1,
		aoiMask,
		algorithmParams: params.algorithmParams,
	});

	let modelRun: GeoCorePipelineResult['modelRun'] = null;
	let modelProbability: Float32Array | null = null;
	if (deforestationModel) {
		const modelT0 = toModelScene(t0);
		const modelT1 = toModelScene(t1);
		const valid = buildModelValidMask(modelT0, modelT1);
		modelProbability = await predictDeforestationProbability({
			model: deforestationModel,
			width: grid.width,
			height: grid.height,
			t0: modelT0,
			t1: modelT1,
			valid,
		});
		const modelMask = modelDeforestationMask(modelProbability, valid, deforestationModel.meta.threshold);
		const modelOnlyPixels = mergeModelDeforestation(rawClassification.classMap, aoiMask, modelMask);
		modelRun = {
			modelSha256: deforestationModel.meta.sha256,
			threshold: deforestationModel.meta.threshold,
			modelOnlyPixels,
		};
	}

	const postClassification = await executePostClassificationPipeline({
		grid,
		aoiMask,
		t0,
		t1,
		rawClassification,
		algorithmParams: params.algorithmParams,
		simplifyToleranceM: params.simplifyToleranceM,
		onStage: params.onStage,
	});

	const { noDataPixels, aoiTotalPixels } = postClassification.filteredMetrics;
	dataQuality.noDataPixels = noDataPixels;
	dataQuality.aoiTotalPixels = aoiTotalPixels;
	// A cobertura mínima já foi conferida acima, então a AOI sempre tem pixels
	dataQuality.noDataPct = Number(((noDataPixels / aoiTotalPixels) * 100).toFixed(2));

	return {
		engineVersion: GEO_CORE_ENGINE_VERSION,
		grid,
		aoiMask,
		t0,
		t1,
		rawClassification,
		postClassification,
		dataQuality,
		modelRun,
		modelProbability,
	};
}
