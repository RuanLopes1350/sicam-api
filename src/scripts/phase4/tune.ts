// Ajuste dos limiares de NDVI da Fase 4: testa combinações em recortes já guardados (sem rede), mede cada uma
// contra a referência e ordena. O ajuste usa só o grupo de treino; o teste final é olhado uma única vez, depois.
import { ANALYSIS_PRESETS, type AlgorithmParams } from '../../config/presets.js';
import { type CaseAccuracy, measureCase, type ReferenceCase, summarizeAccuracy, type AccuracySummary } from '../../utils/geo/accuracyMetrics.js';
import { resolveAndValidateAlgorithmParams } from '../../utils/geo/core/ndviClassifier.js';
import type { ChipMeta, SceneBandsLite } from './chipCache.js';
import { chipPolygon4674 } from './chips.js';
import { predictChip } from './predict.js';
import type { GeoJsonGeometry } from './labelTypes.js';

export interface TuneGrid {
	ndviForestMin: readonly number[];
	ndviClearedMax: readonly number[];
	deforestationDeltaMax: readonly number[];
	minMappingUnitHa: readonly number[];
}

export const DEFAULT_TUNE_GRID: TuneGrid = {
	ndviForestMin: [0.55, 0.62, 0.7],
	ndviClearedMax: [0.35, 0.42, 0.5],
	deforestationDeltaMax: [-0.2, -0.25, -0.32],
	minMappingUnitHa: [0.25, 0.5],
};

// Todas as combinações da grade sobre o preset padrão, sem as que os limites do sistema recusam
export function gridCombinations(grid: TuneGrid, base: AlgorithmParams = ANALYSIS_PRESETS.TECHNICAL_STANDARD): AlgorithmParams[] {
	const combos: AlgorithmParams[] = [];
	for (const ndviForestMin of grid.ndviForestMin) {
		for (const ndviClearedMax of grid.ndviClearedMax) {
			for (const deforestationDeltaMax of grid.deforestationDeltaMax) {
				for (const minMappingUnitHa of grid.minMappingUnitHa) {
					const candidate = { ...base, ndviForestMin, ndviClearedMax, deforestationDeltaMax, minMappingUnitHa };
					try {
						combos.push(resolveAndValidateAlgorithmParams('CUSTOM', candidate).params);
					} catch {
						// combinação recusada pelos limites ou pela ordem entre os limiares
					}
				}
			}
		}
	}
	return combos;
}

export interface LoadedChip {
	meta: ChipMeta;
	t0: SceneBandsLite;
	t1: SceneBandsLite;
	// Geometria de referência do positivo (nulo no negativo)
	reference: GeoJsonGeometry | null;
}

// Mede um conjunto de parâmetros em todos os recortes
export async function evaluateParams(chips: readonly LoadedChip[], params: AlgorithmParams): Promise<CaseAccuracy[]> {
	const measured: CaseAccuracy[] = [];
	for (const chip of chips) {
		const prediction = await predictChip(chip.meta, chip.t0, chip.t1, params);
		measured.push(await measureCase(toReferenceCase(chip, prediction.predicted, prediction.predictedYear), { yearTolerance: 1 }));
	}
	return measured;
}

export function toReferenceCase(chip: LoadedChip, predicted: unknown, predictedYear: number): ReferenceCase {
	const { chip: spec } = chip.meta;
	return {
		id: spec.id,
		split: spec.split,
		kind: spec.kind,
		stratum: spec.stratum,
		referenceYear: spec.year,
		predictedYear,
		reference: chip.reference,
		predicted,
		clip: chipPolygon4674(spec.center, spec.sideM, spec.utmSrid),
	};
}

export interface TuneResult {
	params: AlgorithmParams;
	summary: AccuracySummary;
	// Pontuação usada na ordenação: IoU médio, com desconto quando o falso alarme passa do teto
	score: number;
}

// IoU médio menos uma multa proporcional ao falso alarme acima do teto (hectares falsos por 100 ha de mata estável)
export function scoreSummary(summary: AccuracySummary, falseAlarmCapHaPer100Ha: number): number {
	const excess = Math.max(0, (summary.falseAlarmHaPer100Ha ?? 0) - falseAlarmCapHaPer100Ha);
	return summary.meanIou - excess / 10;
}

export async function tuneParams(
	chips: readonly LoadedChip[],
	combos: readonly AlgorithmParams[],
	falseAlarmCapHaPer100Ha: number,
	onProgress?: (done: number, total: number) => void,
): Promise<TuneResult[]> {
	const results: TuneResult[] = [];
	for (const [index, params] of combos.entries()) {
		const summary = summarizeAccuracy(await evaluateParams(chips, params));
		results.push({ params, summary, score: scoreSummary(summary, falseAlarmCapHaPer100Ha) });
		onProgress?.(index + 1, combos.length);
	}
	return results.sort((a, b) => b.score - a.score);
}
