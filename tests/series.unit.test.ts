import { describe, expect, it } from 'vitest';
import {
	buildComparisonPairs,
	decideEpochCandidate,
	seasonWindowForYear,
} from '../src/service/seriesService.js';
import {
	buildCreateSeriesBodySchema,
	MIN_SERIES_YEAR,
} from '../src/utils/validation/seriesValidation.js';

const E = (year: number) => ({ id: `e${year}`, year });

describe('seasonWindowForYear', () => {
	const season = { start: '06-01', end: '09-30' };

	it('usa a estação inteira em anos passados', () => {
		expect(seasonWindowForYear(2023, season, new Date('2026-12-05T00:00:00Z'))).toEqual({
			from: '2023-06-01',
			to: '2023-09-30',
		});
	});

	it('limita o fim da estação a hoje quando ela está em curso', () => {
		expect(seasonWindowForYear(2026, season, new Date('2026-08-10T12:00:00Z'))).toEqual({
			from: '2026-06-01',
			to: '2026-08-10',
		});
	});

	it('retorna null quando a estação do ano ainda não começou', () => {
		expect(seasonWindowForYear(2026, season, new Date('2026-03-01T00:00:00Z'))).toBeNull();
	});
});

describe('buildComparisonPairs', () => {
	const eps = [E(2025), E(2023), E(2024), E(2022)];

	it('consecutive: liga cada ano ao seguinte, em ordem cronológica', () => {
		const pairs = buildComparisonPairs(eps, 'consecutive').map((p) => [p.from.year, p.to.year]);
		expect(pairs).toEqual([
			[2022, 2023],
			[2023, 2024],
			[2024, 2025],
		]);
	});

	it('to_reference: compara todos os anos anteriores com o mais recente', () => {
		const pairs = buildComparisonPairs(eps, 'to_reference').map((p) => [p.from.year, p.to.year]);
		expect(pairs).toEqual([
			[2022, 2025],
			[2023, 2025],
			[2024, 2025],
		]);
	});

	it('both: une os dois modos sem duplicar o par 2024->2025', () => {
		const pairs = buildComparisonPairs(eps, 'both').map((p) => `${p.from.year}-${p.to.year}`);
		expect(pairs).toHaveLength(5);
		expect(new Set(pairs).size).toBe(5);
	});

	it('pula anos sem cena: a ligação consecutiva usa o próximo ano utilizável', () => {
		const pairs = buildComparisonPairs([E(2022), E(2025)], 'consecutive').map((p) => [p.from.year, p.to.year]);
		expect(pairs).toEqual([[2022, 2025]]);
	});

	it('menos de 2 épocas utilizáveis não gera comparações', () => {
		expect(buildComparisonPairs([E(2024)], 'both')).toEqual([]);
		expect(buildComparisonPairs([], 'consecutive')).toEqual([]);
	});
});

describe('decideEpochCandidate', () => {
	const limits = { maxAoiCloudPct: 30, minAoiCoveragePct: 90 };

	it('seleciona cena limpa e com cobertura suficiente', () => {
		expect(decideEpochCandidate({ aoiCloudPct: 5, aoiCoveragePct: 100 }, limits)).toEqual({
			status: 'selected',
			rejectionReason: null,
		});
	});

	it('rejeita por nuvem acima do limite, com motivo legível', () => {
		const d = decideEpochCandidate({ aoiCloudPct: 45, aoiCoveragePct: 100 }, limits);
		expect(d.status).toBe('unusable');
		expect(d.rejectionReason).toMatch(/^HIGH_AOI_CLOUD/);
	});

	it('rejeita cena com fumaça, mesmo sem nuvem nenhuma', () => {
		const d = decideEpochCandidate({ aoiCloudPct: 0, aoiCoveragePct: 100, hazy: true }, limits);
		expect(d.status).toBe('unusable');
		expect(d.rejectionReason).toMatch(/^SMOKE_OR_HAZE/);
	});

	it('rejeita por cobertura baixa antes de avaliar nuvem', () => {
		const d = decideEpochCandidate({ aoiCloudPct: 99, aoiCoveragePct: 60 }, limits);
		expect(d.rejectionReason).toMatch(/^LOW_AOI_COVERAGE/);
	});
});

describe('CreateSeriesBody', () => {
	const schema = buildCreateSeriesBodySchema(2026);
	const base = { years: [2023, 2024, 2025], presetName: 'TECHNICAL_STANDARD' };

	it('aplica padrões: estação seca jun-set, ambos provedores, modo consecutive', () => {
		const parsed = schema.parse(base);
		expect(parsed.season).toEqual({ start: '06-01', end: '09-30' });
		expect(parsed.providers).toEqual(['aws_earth_search', 'inpe_bdc']);
		expect(parsed.comparisonMode).toBe('consecutive');
		expect(parsed.maxAoiCloudPct).toBe(30);
	});

	it('rejeita anos anteriores ao Sentinel-2, duplicados, futuros e menos de 2 anos', () => {
		expect(schema.safeParse({ ...base, years: [MIN_SERIES_YEAR - 1, 2024] }).success).toBe(false);
		expect(schema.safeParse({ ...base, years: [2024, 2024] }).success).toBe(false);
		expect(schema.safeParse({ ...base, years: [2024, 2027] }).success).toBe(false);
		expect(schema.safeParse({ ...base, years: [2024] }).success).toBe(false);
	});

	it('rejeita estação inválida ou maior que 180 dias e campos desconhecidos', () => {
		expect(schema.safeParse({ ...base, season: { start: '06-01', end: '12-31' } }).success).toBe(false);
		expect(schema.safeParse({ ...base, season: { start: '09-30', end: '06-01' } }).success).toBe(false);
		expect(schema.safeParse({ ...base, season: { start: '6-1', end: '9-30' } }).success).toBe(false);
		expect(schema.safeParse({ ...base, extra: 1 }).success).toBe(false);
	});
});
