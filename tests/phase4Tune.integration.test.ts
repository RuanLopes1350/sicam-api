import { afterAll, describe, expect, it } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import { closeDb } from '../src/config/dbConfig.js';
import type { ChipMeta, SceneBandsLite } from '../src/scripts/phase4/chipCache.js';
import { chipPolygon4674 } from '../src/scripts/phase4/chips.js';
import { geometryMask, isStableForest, meanNdviInAoi } from '../src/scripts/phase4/chipStats.js';
import type { ChipSpec } from '../src/scripts/phase4/labelTypes.js';
import { predictChip } from '../src/scripts/phase4/predict.js';
import { evaluateParams, gridCombinations, type LoadedChip, scoreSummary, toReferenceCase, tuneParams } from '../src/scripts/phase4/tune.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

const spec = (id: string, kind: 'positive' | 'negative'): ChipSpec => ({
	id, kind, split: 'train', stratum: kind === 'positive' ? '6-10 ha' : null, year: 2021, imageDate: '2021-08-17', center: [-60.1, -12.7], sideM: 600, utmSrid: 31980, labelId: kind === 'positive' ? 'x' : null,
});
const scene = (acquiredAt: string) => ({ provider: 'inpe_bdc', collection: 'S2_L2A-1', itemIds: ['i'], acquiredAt, aoiCloudPct: 0, aoiCoveragePct: 100 });

const grid = createCanonicalGrid(chipPolygon4674([-60.1, -12.7], 600, 31980) as never, 31980);
const mask = buildCanonicalAoiMask(grid);

function bands(clearedBlock: (index: number) => boolean): SceneBandsLite {
	const red = new Float32Array(grid.pixelCount).fill(0.05);
	const nir = new Float32Array(grid.pixelCount).fill(0.5);
	const scl = new Uint8Array(grid.pixelCount).fill(4);
	for (let i = 0; i < grid.pixelCount; i++) {
		if (clearedBlock(i)) {
			red[i] = 0.2;
			nir[i] = 0.25;
			scl[i] = 5;
		}
	}
	return { red, nir, scl };
}
// Bloco de 20 x 20 pixels (4 ha) no meio do recorte
const block = (index: number) =>
	mask[index] === 1 && Math.abs((index % grid.width) - Math.floor(grid.width / 2)) < 10 && Math.abs(Math.floor(index / grid.width) - Math.floor(grid.height / 2)) < 10;

const forest = bands(() => false);
const cleared = bands(block);
const meta = (chip: ChipSpec): ChipMeta => ({ chip, t0: scene('2020-08-01'), t1: scene('2021-08-20'), pixelCount: grid.pixelCount });

describe('combinações de limiares', () => {
	it('combina a grade sobre o preset padrão e descarta o que os limites do sistema recusam', () => {
		const grid2x2 = { ndviForestMin: [0.62, 0.3], ndviClearedMax: [0.42], deforestationDeltaMax: [-0.25], minMappingUnitHa: [0.25, 0.5] };

		const combos = gridCombinations(grid2x2);

		// 0,3 está abaixo do limite mínimo de ndviForestMin (0,45): sobram as duas combinações de 0,62
		expect(combos).toHaveLength(2);
		expect(combos.map((combo) => combo.minMappingUnitHa)).toEqual([0.25, 0.5]);
		expect(combos[0]).toMatchObject({ ndviForestMin: 0.62, degradationDeltaMax: ANALYSIS_PRESETS.TECHNICAL_STANDARD.degradationDeltaMax });
	});

	it('descarta a combinação em que o limiar de mata não passa o de área limpa', () => {
		const combos = gridCombinations({ ndviForestMin: [0.5], ndviClearedMax: [0.5, 0.45], deforestationDeltaMax: [-0.25], minMappingUnitHa: [0.25] });

		expect(combos.map((combo) => combo.ndviClearedMax)).toEqual([0.45]);
	});
});

describe('verificações das bandas', () => {
	it('mede o NDVI médio dos pixels úteis dentro da AOI e ignora nuvem e dado ausente', () => {
		const withCloud = { ...forest, scl: forest.scl.map((_, i) => (i % 2 === 0 ? 9 : 4)) };

		expect(meanNdviInAoi(forest, mask)).toBeCloseTo(0.818, 2);
		expect(meanNdviInAoi(withCloud, mask)).toBeCloseTo(0.818, 2);
		expect(meanNdviInAoi({ ...forest, scl: new Uint8Array(grid.pixelCount).fill(9) }, mask)).toBeNull();
		expect(meanNdviInAoi({ red: new Float32Array(grid.pixelCount), nir: new Float32Array(grid.pixelCount), scl: forest.scl }, mask)).toBeNull();
	});

	it('mata estável exige NDVI alto nas duas datas', () => {
		expect(isStableForest(0.8, 0.78, 0.7)).toBe(true);
		expect(isStableForest(0.8, 0.5, 0.7)).toBe(false);
		expect(isStableForest(null, 0.8, 0.7)).toBe(false);
		expect(isStableForest(0.8, null, 0.7)).toBe(false);
	});
});

describe('máscara de um polígono na grade', () => {
	it('marca os pixels de dentro de um polígono e de cada parte de um multipolígono', () => {
		const inner = chipPolygon4674([-60.1, -12.7], 200, 31980);
		const outer = chipPolygon4674([-60.1, -12.7], 400, 31980);

		const one = geometryMask(inner, grid);
		const two = geometryMask({ type: 'MultiPolygon', coordinates: [inner.coordinates, outer.coordinates] }, grid);

		const count = (mask: Uint8Array) => mask.reduce((sum, value) => sum + value, 0);
		// 200 m x 200 m são 400 pixels; 400 m x 400 m são 1600
		expect(count(one)).toBeGreaterThan(380);
		expect(count(one)).toBeLessThan(420);
		expect(count(two)).toBeGreaterThan(1550);
		expect(count(two)).toBeLessThan(1650);
	});
});

describe('medição e ajuste em recortes guardados', () => {
	afterAll(closeDb);

	async function chips(): Promise<LoadedChip[]> {
		const positiveMeta = meta(spec('pos', 'positive'));
		const baseline = await predictChip(positiveMeta, forest, cleared, ANALYSIS_PRESETS.TECHNICAL_STANDARD);
		return [
			{ meta: positiveMeta, t0: forest, t1: cleared, reference: baseline.predicted },
			{ meta: meta(spec('neg', 'negative')), t0: forest, t1: forest, reference: null },
		];
	}

	it('monta o caso de referência com o recorte e o ano da cena T1', async () => {
		const [positive] = await chips();

		const item = toReferenceCase(positive!, { type: 'MultiPolygon', coordinates: [] }, 2021);

		expect(item).toMatchObject({ id: 'pos', kind: 'positive', stratum: '6-10 ha', referenceYear: 2021, predictedYear: 2021, split: 'train' });
		expect((item.clip as { type: string }).type).toBe('Polygon');
	});

	it('mede os parâmetros padrão: acerta o bloco e não aponta nada na mata estável', async () => {
		const measured = await evaluateParams(await chips(), ANALYSIS_PRESETS.TECHNICAL_STANDARD);

		expect(measured.find((item) => item.id === 'pos')!.iou).toBeGreaterThan(0.95);
		expect(measured.find((item) => item.id === 'neg')!.falseAlarmHa).toBe(0);
	});

	it('ordena as combinações: a que acha o bloco vem antes da que o perde por unidade mínima grande', async () => {
		const loaded = await chips();
		const combos = [
			{ ...ANALYSIS_PRESETS.TECHNICAL_STANDARD, minMappingUnitHa: 10 },
			ANALYSIS_PRESETS.TECHNICAL_STANDARD,
		];
		const progress: Array<[number, number]> = [];

		const results = await tuneParams(loaded, combos, 1, (done, total) => progress.push([done, total]));

		expect(results[0]!.params.minMappingUnitHa).toBe(0.25);
		expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
		expect(results[1]!.summary.meanIou).toBe(0);
		expect(progress).toEqual([[1, 2], [2, 2]]);
		// Sem função de andamento também funciona
		expect(await tuneParams(loaded, [ANALYSIS_PRESETS.TECHNICAL_STANDARD], 1)).toHaveLength(1);
	});

	it('a pontuação desconta o falso alarme que passa do teto', () => {
		const base = { cases: 1, meanIou: 0.8, meanPrecision: 1, meanRecall: 1, meanAbsAreaErrorPct: 0, pooledAreaErrorPct: 0, yearHitPct: 100, negatives: 1, falseAlarmChipPct: 0, falseAlarmHaPer100Ha: 0 };

		expect(scoreSummary(base, 1)).toBeCloseTo(0.8, 6);
		expect(scoreSummary({ ...base, falseAlarmHaPer100Ha: 3 }, 1)).toBeCloseTo(0.6, 6);
		expect(scoreSummary({ ...base, falseAlarmHaPer100Ha: null }, 1)).toBeCloseTo(0.8, 6);
	});
});
