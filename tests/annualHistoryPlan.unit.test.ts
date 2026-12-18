import { describe, expect, it } from 'vitest';
import { buildAnnualSummary } from '../src/service/annualHistoryPlan.js';

// 0 = sem observação, 1 = sem mata, 2 = mata (mesmos valores da máscara anual)
const year = (value: number, pixels: number[]) => ({ year: value, mask: Uint8Array.from(pixels) });

describe('resumo da história anual', () => {
	it('área que perdeu a mata: indica o período do desmate e o percentual sem mata hoje', () => {
		const summary = buildAnnualSummary([year(2022, [2, 2, 2, 2]), year(2023, [2, 1, 1, 2]), year(2024, [2, 1, 1, 1])]);

		expect(summary).toMatchObject({
			outcome: 'forest_found',
			referenceYear: 2024,
			forestYear: 2022,
			clearingYear: 2023,
			startYear: 2022,
			years: [2022, 2023, 2024],
			clearedAreaPct: 75,
		});
	});

	it('mata que voltou: avisa que parte da área segue marcada mesmo com vegetação', () => {
		const summary = buildAnnualSummary([year(2022, [2, 2]), year(2023, [1, 1]), year(2024, [2, 1])]);

		expect(summary.notes.join(' ')).toContain('voltaram a ter vegetação');
	});

	it('sem nenhuma perda de mata: a mata segue presente e não há período destacado', () => {
		const summary = buildAnnualSummary([year(2024, [2, 2]), year(2023, [2, 2])]);

		expect(summary).toMatchObject({ outcome: 'forest_present_now', forestYear: null, clearingYear: null, clearedAreaPct: 0 });
	});

	it('observação mais recente sem nenhum pixel observado (nuvem): percentual desconhecido', () => {
		const summary = buildAnnualSummary([year(2023, [2, 2]), year(2024, [0, 0])]);

		expect(summary.clearedAreaPct).toBeNull();
	});
});
