import { describe, expect, it } from 'vitest';
import {
	clearedAreaPixels,
	computeForestCover,
	forestInClearedPixels,
} from '../src/utils/geo/core/forestCover.js';
import {
	decideBackToForest,
	type ForestObservation,
	gainTolerancePx,
	isAnomalousForestDrop,
} from '../src/service/seriesPlanningRules.js';

const rule = { yearsBeforeClearing: 2, minGainPct: 5 };
// gain = pixels hoje sem mata (C) que eram mata naquele ano
const obs = (year: number, forestInClearedPx: number, validPct = 100, forestCoverPct = 50): ForestObservation => ({
	epochId: `e${year}`,
	year,
	validPct,
	forestCoverPct,
	forestInClearedPx,
});

describe('decideBackToForest - regra por pixel', () => {
	it('exemplo do operador: 2026 desmatado, mata em 2023 → 2026, 2025, 2024, 2023 e 2022', () => {
		// C = 1000 px; 2025/2024 ainda sem mata nessas áreas; 2023 já era mata (950); 2022/2021 estáveis
		const o = [obs(2026, 0), obs(2025, 5), obs(2024, 8), obs(2023, 950), obs(2022, 960), obs(2021, 955), obs(2020, 958)];
		const d = decideBackToForest(o, 1000, rule, false);
		expect(d.done).toBe(true);
		if (!d.done) return;
		expect(d.years).toEqual([2022, 2023, 2024, 2025, 2026]);
		expect(d.summary).toMatchObject({ outcome: 'forest_found', forestYear: 2023, clearingYear: 2024, referenceYear: 2026 });
		expect(Object.fromEntries(d.roles.map((r) => [r.epochId, r.role]))).toEqual({
			e2026: 'reference',
			e2025: 'clearing',
			e2024: 'clearing',
			e2023: 'forest',
			e2022: 'pre_clearing',
		});
	});

	it('desmate PARCIAL dentro de floresta: acha o ano em que as clareiras ainda eram mata', () => {
		// AOI 9000 px, clareiras atuais C = 400 px. Clareira surgiu entre 2022 (mata) e 2023
		const o = [obs(2025, 0), obs(2024, 30), obs(2023, 120), obs(2022, 380), obs(2021, 385), obs(2020, 0, 100), obs(2019, 383)];
		const d = decideBackToForest(o, 400, rule, false);
		expect(d.done && d.years).toEqual([2021, 2022, 2023, 2024, 2025]);
		expect(d.done && d.summary.forestYear).toBe(2022);
		expect(d.done && d.summary.notes.join(' ')).toMatch(/95% da área hoje sem mata/);
	});

	it('um ano ruim (fumaça/haze) no meio não encerra a busca antes da hora', () => {
		// 2021 anômalo (ganho 0) mas a paciência de 2 anos alcança 2019, onde a mata aparece
		const o = [obs(2025, 0), obs(2024, 2), obs(2023, 150), obs(2022, 152), obs(2021, 0), obs(2020, 380), obs(2019, 385), obs(2018, 384), obs(2017, 386)];
		const d = decideBackToForest(o, 400, rule, false);
		expect(d.done && d.summary.forestYear).toBe(2020);
	});

	it('só conclui ao atingir 95% de mata e carregar os anos de mata anteriores pedidos', () => {
		// 95% de C=400 = 380 px. Com 300 px (75%) ainda não basta: continua voltando
		expect(decideBackToForest([obs(2025, 0), obs(2024, 100), obs(2023, 300)], 400, rule, false)).toEqual({ done: false });
		// Atingiu 95% em 2024, mas falta carregar 1 ano de mata anterior (N=2)
		expect(decideBackToForest([obs(2025, 0), obs(2024, 380)], 400, rule, false)).toEqual({ done: false });
		expect(decideBackToForest([obs(2025, 0), obs(2024, 380), obs(2023, 385)], 400, rule, false).done).toBe(true);
	});

	it('marquinha de floresta (poucos %) não encerra a busca: exige 95%', () => {
		const o = [obs(2025, 0), obs(2024, 40), obs(2023, 120), obs(2022, 200), obs(2021, 390), obs(2020, 392)];
		const d = decideBackToForest(o, 400, rule, false);
		expect(d.done && d.summary.forestYear).toBe(2021);
	});

	it('sem nenhum ganho de mata, segue até o piso antes de concluir', () => {
		const sem = [obs(2025, 0), obs(2024, 2), obs(2023, 1), obs(2022, 3), obs(2021, 2)];
		expect(decideBackToForest(sem, 1000, rule, false)).toEqual({ done: false });
		expect(decideBackToForest(sem, 1000, rule, true).done).toBe(true);
	});

	it('sem clareira relevante na referência: nada desmatado (referência + anos anteriores)', () => {
		const d = decideBackToForest([obs(2026, 0), obs(2025, 0), obs(2024, 0)], 4, rule, false);
		expect(d.done && d.years).toEqual([2025, 2026]);
		expect(d.done && d.summary.outcome).toBe('forest_present_now');
		expect(d.done && d.summary.clearingYear).toBeNull();
	});

	it('área que já estava sem mata nos anos examinados: referência × ano mais antigo examinado', () => {
		const o = [obs(2026, 0), obs(2025, 3), obs(2024, 4), obs(2023, 2)];
		const d = decideBackToForest(o, 1000, rule, true);
		expect(d.done && d.summary.outcome).toBe('forest_not_found');
		expect(d.done && d.years).toEqual([2023, 2026]);
	});

	it('piso atingido com poucos anos disponíveis: aceita e registra', () => {
		const d = decideBackToForest([obs(2018, 0), obs(2017, 900)], 1000, rule, true);
		expect(d.done && d.years).toEqual([2017, 2018]);
		expect(d.done && d.summary.notes.join(' ')).toMatch(/Só 1 de 2 anos/);
	});

	it('ano muito nublado é ignorado como evidência', () => {
		const o = [obs(2026, 0), obs(2025, 960, 30), obs(2024, 10), obs(2023, 960), obs(2022, 965), obs(2021, 965), obs(2020, 966)];
		const d = decideBackToForest(o, 1000, rule, false);
		expect(d.done && d.summary.forestYear).toBe(2023);
	});

	it('sem nenhum ano utilizável: insufficient_epochs apenas ao esgotar o período', () => {
		expect(decideBackToForest([], 0, rule, false)).toEqual({ done: false });
		const d = decideBackToForest([], 0, rule, true);
		expect(d.done && d.summary.outcome).toBe('insufficient_epochs');
	});

	it('yearsBeforeClearing=3 inclui três anos de mata', () => {
		const o = [obs(2026, 0), obs(2025, 960), obs(2024, 965), obs(2023, 970), obs(2022, 970), obs(2021, 970), obs(2020, 971), obs(2019, 971)];
		const d = decideBackToForest(o, 1000, { yearsBeforeClearing: 3, minGainPct: 5 }, false);
		expect(d.done && d.years).toEqual([2023, 2024, 2025, 2026]);
	});

	it('tolerância mínima de pixels evita tratar ruído como ganho', () => {
		expect(gainTolerancePx(100, rule)).toBe(10);
		expect(gainTolerancePx(10_000, rule)).toBe(500);
	});
});

describe('decideBackToForest - só a referência existe', () => {
	it('sem anos anteriores, esgotada a busca, fica só a referência e registra o motivo', () => {
		const d = decideBackToForest([obs(2025, 0)], 1000, rule, true);

		expect(d.done && d.years).toEqual([2025]);
		expect(d.done && d.summary).toMatchObject({ outcome: 'forest_not_found', startYear: 2025 });
		expect(d.done && d.summary.notes.join(' ')).toContain('Não há anos anteriores com cena utilizável');
	});
});

describe('computeForestCover / máscara por pixel', () => {
	it('mede % de mata nos pixels válidos e devolve a máscara (0 inválido, 1 sem mata, 2 mata)', () => {
		const red = Float32Array.from([0.05, 0.3, 0.05, 0.05, 0.05]);
		const nir = Float32Array.from([0.5, 0.37, 0.5, 0.5, 0.5]);
		const scl = Uint8Array.from([4, 5, 9, 4, 4]);
		const aoiMask = Uint8Array.from([1, 1, 1, 1, 0]);
		const r = computeForestCover({ scene: { red, nir, scl }, aoiMask, ndviForestMin: 0.62 });
		expect(r).toMatchObject({ aoiTotalPixels: 4, validPixels: 3, forestPixels: 2 });
		expect(r.forestCoverPct).toBeCloseTo(66.67, 1);
		expect(r.validPct).toBe(75);
		expect(Array.from(r.forestMask)).toEqual([2, 1, 0, 2, 0]);
	});

	it('conta a área hoje sem mata e quanto dela era mata em outro ano', () => {
		const ref = Uint8Array.from([2, 1, 1, 1, 0, 2]);
		const antes = Uint8Array.from([2, 2, 2, 1, 2, 0]);
		expect(clearedAreaPixels(ref)).toBe(3);
		expect(forestInClearedPixels(ref, antes)).toBe(2);
	});
});

describe('isAnomalousForestDrop', () => {
	it('marca ano antigo com muito menos mata que o seguinte (caso Vilhena 2020: 31% contra 82%)', () => {
		expect(isAnomalousForestDrop(31, 82)).toBe(true);
	});
	it('não marca variação normal nem anos antigos com mais mata (desmate real visto de trás para frente)', () => {
		expect(isAnomalousForestDrop(80, 85)).toBe(false);
		expect(isAnomalousForestDrop(90, 5)).toBe(false);
		expect(isAnomalousForestDrop(60, 85)).toBe(false);
	});
});
