import { describe, expect, it } from 'vitest';
import {
	AUTOMATIC_AREAS_NOTE,
	automaticAreasBoxHtml,
	buildAutomaticAreaRows,
	damageHighlightHtml,
	toBrazilianDate,
} from '../src/utils/geo/cartography/areaStatements.js';
import { summarizeAutomaticAreas } from '../src/utils/geo/cartography/automaticAreaSummary.js';

const comparisons = [
	{ fromYear: 2022, toYear: 2023, fromDate: '01/07/2022', toDate: '02/07/2023', deforestationHa: 3 },
	{ fromYear: 2023, toYear: 2024, fromDate: '02/07/2023', toDate: '03/07/2024', deforestationHa: 5 },
];
const anchor = { year: 2008, acquiredAt: '2008-07-18', consolidatedHa: 4, afterCutoffHa: 6 };

describe('análise automática da carta', () => {
	it('usa a supressão do período em que o desmate foi localizado e a área atual do lote', () => {
		const areas = summarizeAutomaticAreas({
			plan: { forestYear: 2022, clearingYear: 2023, clearedAreaPct: 25, anchor },
			referenceDate: '03/07/2024',
			lotAreaHa: 100,
			comparisons,
		});

		expect(areas.clearedNow).toEqual({ areaHa: 25, percentOfLot: 25 });
		expect(areas.suppression).toEqual({ fromDate: '01/07/2022', toDate: '02/07/2023', areaHa: 3 });
		expect(areas.anchor!.imageDate).toBe('18/07/2008');
	});

	it('sem plano, mostra só a comparação mais recente', () => {
		const areas = summarizeAutomaticAreas({ plan: null, referenceDate: '2024', lotAreaHa: 100, comparisons });

		expect(areas.clearedNow).toBeNull();
		expect(areas.anchor).toBeNull();
		expect(areas.suppression!.areaHa).toBe(5);
	});

	it('não inventa supressão quando não há comparação ou área calculada', () => {
		const base = { plan: undefined, referenceDate: '2024', lotAreaHa: 100 };
		expect(summarizeAutomaticAreas({ ...base, comparisons: [] }).suppression).toBeNull();
		const withoutArea = [{ ...comparisons[0]!, deforestationHa: null }];
		expect(summarizeAutomaticAreas({ ...base, comparisons: withoutArea }).suppression).toBeNull();
	});

	it('toda área automática sai com data e com o aviso, sem total somado', () => {
		const rows = buildAutomaticAreaRows(
			summarizeAutomaticAreas({
				plan: { forestYear: 2022, clearingYear: 2023, clearedAreaPct: 25, anchor },
				referenceDate: '03/07/2024',
				lotAreaHa: 100,
				comparisons,
			}),
		);

		expect(rows.map(([label]) => label)).toEqual([
			'Área do lote sem floresta em 03/07/2024',
			'Floresta suprimida entre 01/07/2022 e 02/07/2023',
			'Já sem floresta em 18/07/2008',
			'Suprimida após 2008 (até 03/07/2024)',
		]);
		const html = automaticAreasBoxHtml(rows);
		expect(html).toContain(AUTOMATIC_AREAS_NOTE);
		expect(html).not.toContain('Total');
		expect(buildAutomaticAreaRows({ referenceDate: 'x', clearedNow: null, suppression: null, anchor: null })).toEqual([]);
	});

	it('destaca a área do dano e formata datas', () => {
		expect(damageHighlightHtml(1.5)).toContain('1,5000 ha');
		expect(toBrazilianDate('2024-07-03T10:00:00.000Z')).toBe('03/07/2024');
	});

	it('na história anual usa o período da regra temporal e a data de cada ano', () => {
		const temporal = {
			startYear: 2018,
			intervals: [
				{ lastForestYear: 2020, firstClearedYear: 2021, areaHa: 7 },
				{ lastForestYear: 2022, firstClearedYear: 2023, areaHa: 2 },
			],
			suppressedHa: 9,
			regrowthHa: 1,
		};
		const input = { referenceDate: '2024', lotAreaHa: 100, comparisons, dateOfYear: (year: number) => `jul/${year}` };

		const found = summarizeAutomaticAreas({ ...input, plan: { temporal, forestYear: 2022, clearingYear: 2023 } });
		expect(found.suppression).toEqual({ fromDate: 'jul/2022', toDate: 'jul/2023', areaHa: 2 });
		expect(found.history).toEqual({ sinceYear: 2018, suppressedHa: 9, regrowthHa: 1 });

		const missing = summarizeAutomaticAreas({ ...input, plan: { temporal, forestYear: 1999, clearingYear: 2000 } });
		expect(missing.suppression).toBeNull();

		const plain = summarizeAutomaticAreas({ referenceDate: '2024', lotAreaHa: 100, comparisons, plan: { temporal, forestYear: 2020, clearingYear: 2021 } });
		expect(plain.suppression).toEqual({ fromDate: '2020', toDate: '2021', areaHa: 7 });
	});
});
