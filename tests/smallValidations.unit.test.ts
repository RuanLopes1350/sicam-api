import { describe, expect, it } from 'vitest';
import { classifyAgainstAnchor } from '../src/utils/geo/core/anchorClassification.js';
import { getDayOfYearUtc, toUtcIso } from '../src/utils/helpers/dateUtils.js';
import { findRingProblem } from '../src/utils/validation/geometryValidation.js';
import { CreateSeriesBodySchema } from '../src/utils/validation/seriesValidation.js';

describe('datas', () => {
	it('converte para texto ISO em UTC', () => {
		expect(toUtcIso(new Date('2026-12-17T10:00:00Z'))).toBe('2026-12-17T10:00:00.000Z');
	});

	it('dia do ano em UTC', () => {
		expect(getDayOfYearUtc(new Date('2026-01-01T00:00:00Z'))).toBe(1);
		expect(getDayOfYearUtc(new Date('2026-12-31T23:00:00Z'))).toBe(365);
	});
});

describe('anel do polígono', () => {
	it('menos de 4 posições nunca forma um anel fechado', () => {
		expect(findRingProblem([[-60, -12], [-59.9, -12], [-60, -12]])).toBe('RING_NOT_CLOSED');
	});
});

describe('classificação contra o ano-âncora', () => {
	it('com máscara de controle: ambíguo, indeterminado e confirmado são contados à parte', () => {
		const reference = Uint8Array.from([1, 1, 1, 1, 0]);
		const anchor = Uint8Array.from([1, 2, 0, 0, 0]);
		// 1 = Landsat de hoje confirma sem mata; 2 = ainda vê mata; 0 = sem dado
		const control = Uint8Array.from([1, 1, 2, 0, 0]);

		expect(classifyAgainstAnchor(reference, anchor, control)).toMatchObject({
			clearedNowPx: 4,
			consolidatedPx: 1,
			afterCutoffPx: 1,
			ambiguousPx: 1,
			undeterminedPx: 1,
		});
	});
});

describe('validação do corpo da série', () => {
	const base = { strategy: 'back_to_forest', minYear: 2020, presetName: 'TECHNICAL_STANDARD' };

	it('referenceYear anterior ao minYear é recusado no modo "voltar até a mata"', () => {
		const result = CreateSeriesBodySchema.safeParse({ ...base, referenceYear: 2019 });

		expect(result.success).toBe(false);
		expect(JSON.stringify(result.error?.issues)).toContain('referenceYear não pode ser anterior a minYear');
	});
});
