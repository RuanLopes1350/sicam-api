import { describe, expect, it } from 'vitest';
import { applyTemporalRule } from '../src/utils/geo/core/temporalRule.js';

const _ = 0; // sem observação
const N = 1; // sem mata
const F = 2; // mata

// Recebe a história de cada pixel e monta uma máscara por ano, a partir de 2016
function series(...pixels: number[][]) {
	return pixels[0]!.map((_value, index) => ({
		year: 2016 + index,
		mask: Uint8Array.from(pixels.map((pixel) => pixel[index]!)),
	}));
}

describe('regra temporal', () => {
	it('mata, corte, rebrota e novo corte: marca uma vez, no primeiro corte', () => {
		const result = applyTemporalRule(series([F, N, F, N]));

		expect(result.intervals).toEqual([{ lastForestYear: 2016, firstClearedYear: 2017, pixels: 1 }]);
		expect(result.suppressedPixels).toBe(1);
		expect(result.regrowthPixels).toBe(0);
	});

	it('área que rebrotou continua marcada e é contada em regeneração', () => {
		const result = applyTemporalRule(series([F, N, F, F]));

		expect(result.suppressedPixels).toBe(1);
		expect(result.regrowthPixels).toBe(1);
	});

	it('ano encoberto não conta: o intervalo salta por cima dele', () => {
		const result = applyTemporalRule(series([F, _, _, N], [F, N, _, _]));

		expect(result.intervals).toEqual([
			{ lastForestYear: 2016, firstClearedYear: 2017, pixels: 1 },
			{ lastForestYear: 2016, firstClearedYear: 2019, pixels: 1 },
		]);
		// o último ano visto do segundo pixel é sem mata
		expect(result.regrowthPixels).toBe(0);
	});

	it('quem nunca foi visto com mata, ou sempre teve mata, não é supressão', () => {
		const result = applyTemporalRule(series([N, N, N, N], [F, F, _, F], [N, F, F, F], [_, _, _, _]));

		expect(result).toEqual({ intervals: [], suppressedPixels: 0, regrowthPixels: 0 });
	});

	it('soma pixels do mesmo intervalo e aceita anos fora de ordem', () => {
		const years = series([F, F, N], [F, F, N], [N, F, N]).reverse();
		const result = applyTemporalRule(years);

		expect(result.intervals).toEqual([{ lastForestYear: 2017, firstClearedYear: 2018, pixels: 3 }]);
		expect(applyTemporalRule([]).suppressedPixels).toBe(0);
	});
});
