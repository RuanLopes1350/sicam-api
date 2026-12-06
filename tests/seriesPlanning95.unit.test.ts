import { describe, expect, it } from 'vitest';
import { decideBackToForest } from '../src/service/seriesPlanningRules.js';

const rule = { yearsBeforeClearing: 2, minGainPct: 5 };
const obs = (year: number, gainPct: number, cleared = 1000) => ({
	epochId: `e${year}`,
	year,
	validPct: 100,
	forestCoverPct: gainPct,
	forestInClearedPx: Math.round((gainPct / 100) * cleared),
});

describe('regra dos 95% de mata', () => {
	it('não para na primeira marquinha de floresta: segue até 95%', () => {
		const o = [obs(2026, 0), obs(2025, 3), obs(2024, 10), obs(2023, 40), obs(2022, 96), obs(2021, 97), obs(2020, 97)];
		const d = decideBackToForest(o, 1000, rule, false);
		expect(d.done).toBe(true);
		if (d.done) {
			expect(d.summary.forestYear).toBe(2022);
			expect(d.summary.clearingYear).toBe(2023);
			expect(d.years).toEqual([2021, 2022, 2023, 2024, 2025, 2026]);
		}
	});

	it('continua buscando enquanto não chega a 95% e a pesquisa não esgotou', () => {
		const o = [obs(2026, 0), obs(2025, 3), obs(2024, 10)];
		expect(decideBackToForest(o, 1000, rule, false).done).toBe(false);
	});

	it('esgotada a pesquisa sem 95%, usa o ano de maior cobertura e avisa', () => {
		const o = [obs(2026, 0), obs(2025, 30), obs(2024, 60), obs(2023, 50)];
		const d = decideBackToForest(o, 1000, rule, true);
		expect(d.done).toBe(true);
		if (d.done) {
			expect(d.summary.forestYear).toBe(2024);
			expect(d.summary.notes.some((n) => n.includes('95%'))).toBe(true);
		}
	});
});
