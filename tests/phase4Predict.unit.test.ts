import { describe, expect, it } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import type { ChipMeta, SceneBandsLite } from '../src/scripts/phase4/chipCache.js';
import { chipPolygon4674 } from '../src/scripts/phase4/chips.js';
import type { ChipSpec } from '../src/scripts/phase4/labelTypes.js';
import { predictChip } from '../src/scripts/phase4/predict.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

const chip: ChipSpec = { id: 'pos-t', kind: 'positive', split: 'train', stratum: '6-10 ha', year: 2021, imageDate: '2021-08-17', center: [-60.1, -12.7], sideM: 600, utmSrid: 31980, labelId: 'x' };
const scene = (acquiredAt: string) => ({ provider: 'inpe_bdc', collection: 'S2_L2A-1', itemIds: ['i'], acquiredAt, aoiCloudPct: 0, aoiCoveragePct: 100 });

// Grade e máscara do recorte (a mesma que a previsão usa), para montar bandas do tamanho certo
function gridOf() {
	const grid = createCanonicalGrid(chipPolygon4674(chip.center, chip.sideM, chip.utmSrid) as never, chip.utmSrid);
	return { grid, mask: buildCanonicalAoiMask(grid) };
}

// Mata em toda a grade (vermelho 0,05 e infravermelho 0,5: NDVI de 0,82); o bloco `clear` fica sem mata (NDVI de 0,11)
function bands(forestEverywhere: boolean, clear: (index: number) => boolean, pixelCount: number): SceneBandsLite {
	const red = new Float32Array(pixelCount).fill(0.05);
	const nir = new Float32Array(pixelCount).fill(0.5);
	const scl = new Uint8Array(pixelCount).fill(4);
	for (let i = 0; i < pixelCount; i++) {
		if (!forestEverywhere && clear(i)) {
			red[i] = 0.2;
			nir[i] = 0.25;
			scl[i] = 5;
		}
	}
	return { red, nir, scl };
}

describe('previsão do método atual em um recorte guardado', () => {
	const { grid, mask } = gridOf();
	const meta: ChipMeta = { chip, t0: scene('2020-08-01'), t1: scene('2021-08-20'), pixelCount: grid.pixelCount };
	// Bloco de 20 x 20 pixels (4 ha) dentro do recorte
	const insideBlock = (index: number) => {
		const x = index % grid.width;
		const y = Math.floor(index / grid.width);
		const cx = Math.floor(grid.width / 2);
		const cy = Math.floor(grid.height / 2);
		return mask[index] === 1 && Math.abs(x - cx) < 10 && Math.abs(y - cy) < 10;
	};

	it('aponta como desmatamento o bloco que tinha mata antes e não tem depois, com o ano da cena T1', async () => {
		const t0 = bands(true, () => false, grid.pixelCount);
		const t1 = bands(false, insideBlock, grid.pixelCount);

		const result = await predictChip(meta, t0, t1, ANALYSIS_PRESETS.TECHNICAL_STANDARD);

		expect(result.predictedYear).toBe(2021);
		expect(result.predicted.type).toBe('MultiPolygon');
		expect(result.predicted.coordinates.length).toBeGreaterThan(0);
		// 20 x 20 pixels de 10 m = 4 ha (a limpeza das bordas tira um pouco)
		expect(result.predictedHa).toBeGreaterThan(2.5);
		expect(result.predictedHa).toBeLessThan(4.5);
	});

	it('mata estável nas duas datas não aponta nada', async () => {
		const forest = bands(true, () => false, grid.pixelCount);

		const result = await predictChip(meta, forest, forest, ANALYSIS_PRESETS.TECHNICAL_STANDARD);

		expect(result.predicted).toEqual({ type: 'MultiPolygon', coordinates: [] });
		expect(result.predictedHa).toBe(0);
	});

	it('limiares mais rígidos deixam de apontar uma mudança pequena', async () => {
		const t0 = bands(true, () => false, grid.pixelCount);
		// Bloco de 9 x 9 pixels (0,81 ha): passa com 0,25 ha de unidade mínima e não passa com 1 ha
		const tiny = (index: number) => {
			const x = index % grid.width;
			const y = Math.floor(index / grid.width);
			return mask[index] === 1 && Math.abs(x - Math.floor(grid.width / 2)) < 5 && Math.abs(y - Math.floor(grid.height / 2)) < 5;
		};
		const t1 = bands(false, tiny, grid.pixelCount);

		const standard = await predictChip(meta, t0, t1, ANALYSIS_PRESETS.TECHNICAL_STANDARD);
		const strict = await predictChip(meta, t0, t1, { ...ANALYSIS_PRESETS.TECHNICAL_STANDARD, minMappingUnitHa: 1 });

		expect(standard.predictedHa).toBeGreaterThan(0);
		expect(strict.predictedHa).toBe(0);
	});
});
