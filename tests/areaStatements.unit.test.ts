import { describe, expect, it } from 'vitest';
import {
	AUTOMATIC_AREAS_NOTE,
	automaticAreasBoxHtml,
	buildAutomaticAreaRows,
	countFeaturesNotReviewed,
	damageHighlightHtml,
	detectedHighlightHtml,
	toBrazilianDate,
	unreviewedNoticeHtml,
} from '../src/utils/geo/cartography/areaStatements.js';
import { buildPlateAreaBlockHtml } from '../src/utils/geo/cartography/plateAreaBlock.js';
import { pickSuppressedComparison, summarizeAutomaticAreas } from '../src/utils/geo/cartography/automaticAreaSummary.js';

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

	it('nenhuma área passa da área do lote: a contagem de pixels das bordas é limitada ao tamanho dele', () => {
		const temporal = {
			startYear: 2019,
			intervals: [{ lastForestYear: 2022, firstClearedYear: 2023, areaHa: 1.2 }],
			suppressedHa: 1.15,
			regrowthHa: 1.13,
		};
		const areas = summarizeAutomaticAreas({
			plan: { temporal, forestYear: 2022, clearingYear: 2023, clearedAreaPct: 100, anchor: { ...anchor, consolidatedHa: 1.14, afterCutoffHa: 1.3 } },
			referenceDate: '03/07/2024',
			lotAreaHa: 1.1,
			comparisons,
			dateOfYear: (year) => `01/07/${year}`,
		});

		expect(areas.anchor).toMatchObject({ consolidatedHa: 1.1, afterCutoffHa: 1.1 });
		expect(areas.suppression!.areaHa).toBe(1.1);
		expect(areas.history).toEqual({ sinceYear: 2019, suppressedHa: 1.1, regrowthHa: 1.1 });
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

describe('aviso de detecção automática não revisada', () => {
	const notReviewed = { reviewStatus: 'auto_detected' };
	const confirmed = { reviewStatus: 'confirmed' };
	const suppression = { fromDate: '01/07/2022', toDate: '02/07/2023', areaHa: 3 };

	it('conta só as marcações que ninguém confirmou nem descartou', () => {
		expect(countFeaturesNotReviewed([notReviewed, confirmed, notReviewed, { reviewStatus: 'dismissed_noise' }])).toBe(2);
		expect(countFeaturesNotReviewed([])).toBe(0);
	});

	it('o aviso só aparece quando há marcação sem revisão', () => {
		expect(unreviewedNoticeHtml(0)).toBe('');
		expect(unreviewedNoticeHtml(-1)).toBe('');
		expect(unreviewedNoticeHtml(3)).toContain('Detecção automática não revisada');
		expect(unreviewedNoticeHtml(3)).toContain('3 marcação(ões)');
	});

	it('aparece no destaque do desmatamento detectado e na caixa de áreas automáticas', () => {
		expect(detectedHighlightHtml(suppression, 2)).toContain('Detecção automática não revisada');
		expect(detectedHighlightHtml(suppression)).not.toContain('Detecção automática não revisada');
		expect(detectedHighlightHtml(null, 2)).toBe('');
		expect(automaticAreasBoxHtml([['a', 'b']], 2)).toContain('Detecção automática não revisada');
		expect(automaticAreasBoxHtml([['a', 'b']])).not.toContain('Detecção automática não revisada');
	});

	it('a análise automática guarda a contagem, e sem o dado ela vale zero', () => {
		const base = { plan: null, referenceDate: '2024', lotAreaHa: 100, comparisons };

		expect(summarizeAutomaticAreas({ ...base, unreviewedCount: 4 }).unreviewedCount).toBe(4);
		expect(summarizeAutomaticAreas(base).unreviewedCount).toBe(0);
	});

	it('o bloco de áreas da carta de uma execução também avisa', () => {
		const bundle = (features: Array<{ reviewStatus: string }>) =>
			({
				aoiAreaHa: 100, validAnalyzedHa: 90, cloudMaskedHa: 10, deforestationHa: 5, degradationHa: 0, regrowthHa: 0, stableHa: 85,
				t0AcquiredAt: new Date('2023-07-01T00:00:00Z'), t1AcquiredAt: new Date('2024-07-01T00:00:00Z'),
				damage: null, activeFeatures: features,
			}) as never;

		expect(buildPlateAreaBlockHtml(bundle([notReviewed, confirmed]))).toContain('1 marcação(ões)');
		expect(buildPlateAreaBlockHtml(bundle([confirmed]))).not.toContain('Detecção automática não revisada');
	});
});

describe('qual comparação o destaque usa', () => {
	const periods = [
		{ fromYear: 2021, toYear: 2022 },
		{ fromYear: 2022, toYear: 2023 },
		{ fromYear: 2023, toYear: 2024 },
	];

	it('usa a comparação do período em que o desmate foi localizado', () => {
		expect(pickSuppressedComparison({ forestYear: 2022, clearingYear: 2023 }, periods)).toBe(periods[1]);
	});

	it('sem esse período (ou sem plano), cai na comparação mais recente', () => {
		expect(pickSuppressedComparison({ forestYear: 1999, clearingYear: 2000 }, periods)).toBe(periods[2]);
		expect(pickSuppressedComparison(null, periods)).toBe(periods[2]);
		expect(pickSuppressedComparison(undefined, [])).toBeUndefined();
	});

	it('na história anual, sem o período do desmate não há comparação de reserva', () => {
		const temporal = { startYear: 2016, intervals: [], suppressedHa: 0, regrowthHa: 0 };

		expect(pickSuppressedComparison({ temporal, forestYear: 2022, clearingYear: 2023 }, periods)).toBe(periods[1]);
		expect(pickSuppressedComparison({ temporal, forestYear: 1999, clearingYear: 2000 }, periods)).toBeUndefined();
	});
});
