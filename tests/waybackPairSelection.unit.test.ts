import { describe, expect, it } from 'vitest';
import { selectBestWaybackPair, type WaybackVintageItem } from '../src/utils/geo/waybackClient.js';

// Safra de mentira: só importam o número, a data da foto (effectiveDate) e a data de publicação
function vintage(releaseNum: number, effectiveDate: string, releaseDate = effectiveDate): WaybackVintageItem {
	return {
		releaseNum,
		itemId: `item-${releaseNum}`,
		itemTitle: `Safra ${releaseNum}`,
		releaseDate,
		captureDate: effectiveDate,
		effectiveDate,
		resolutionM: 0.5,
		providerLabel: null,
		maxZoom: 17,
		tileUrlTemplate: 'https://exemplo.invalido/{z}/{y}/{x}',
	};
}

// As safras que a API devolveu de verdade para uma série de Rondônia (comparação 2021 para 2022)
const REAL_VINTAGES = [
	vintage(26334, '2025-05-16', '2026-08-05'),
	vintage(48925, '2024-08-03', '2025-06-26'),
	vintage(49849, '2024-08-03', '2024-11-18'),
	vintage(56102, '2021-07-01', '2023-12-07'),
	vintage(37890, '2021-07-01', '2023-04-05'),
	vintage(26083, '2022-02-02'),
	vintage(9181, '2020-09-02'),
	vintage(21485, '2018-07-13', '2020-01-30'),
];

describe('selectBestWaybackPair', () => {
	it('usa a data da FOTO e não a de publicação: a safra de 2021 publicada em 2023 serve de T0 em 2021', () => {
		const pair = selectBestWaybackPair(REAL_VINTAGES, new Date('2021-08-30T00:00:00Z'), new Date('2022-07-31T00:00:00Z'));
		expect(pair.selectedT0?.effectiveDate).toBe('2021-07-01');
		expect(pair.selectedT1?.effectiveDate).toBe('2022-02-02');
	});

	it('com duas publicações da mesma foto, escolhe a publicação mais recente', () => {
		const pair = selectBestWaybackPair(REAL_VINTAGES, new Date('2021-08-30T00:00:00Z'), new Date('2022-07-31T00:00:00Z'));
		expect(pair.selectedT0?.releaseNum).toBe(56102);
	});

	it('nunca troca o ano pedido por outro: sem foto de 2021, o T0 vem vazio (e não o de 2020)', () => {
		const withoutYear2021 = REAL_VINTAGES.filter((v) => !v.effectiveDate.startsWith('2021'));
		const pair = selectBestWaybackPair(withoutYear2021, new Date('2021-08-30T00:00:00Z'), new Date('2022-07-31T00:00:00Z'));
		expect(pair.selectedT0).toBeNull();
		expect(pair.selectedT1?.effectiveDate).toBe('2022-02-02');
	});

	it('sem foto do ano do T1, o T1 vem vazio mesmo havendo fotos mais novas', () => {
		const pair = selectBestWaybackPair(REAL_VINTAGES, new Date('2022-08-01T00:00:00Z'), new Date('2023-07-21T00:00:00Z'));
		expect(pair.selectedT1).toBeNull();
		expect(pair.selectedT0?.effectiveDate).toBe('2022-02-02');
	});

	it('o T0 precisa ser anterior ao T1 escolhido, mesmo quando os dois são do mesmo ano', () => {
		const sameYear = [vintage(1, '2023-03-10'), vintage(2, '2023-09-10')];
		const pair = selectBestWaybackPair(sameYear, new Date('2023-04-01T00:00:00Z'), new Date('2023-08-20T00:00:00Z'));
		expect(pair.selectedT0?.releaseNum).toBe(1);
		expect(pair.selectedT1?.releaseNum).toBe(2);
		// Só uma foto no ano: ela serve de T1 e o T0 fica vazio (nunca a mesma foto dos dois lados)
		const single = selectBestWaybackPair([vintage(2, '2023-09-10')], new Date('2023-04-01T00:00:00Z'), new Date('2023-08-20T00:00:00Z'));
		expect(single.selectedT0).toBeNull();
		expect(single.selectedT1?.releaseNum).toBe(2);
	});

	it('sem nenhuma safra devolve os dois vazios', () => {
		expect(selectBestWaybackPair([], new Date('2021-08-30T00:00:00Z'), new Date('2022-07-31T00:00:00Z'))).toEqual({
			selectedT0: null,
			selectedT1: null,
		});
	});

	it('data de foto inválida cai para a data de publicação', () => {
		const broken = { ...vintage(7, 'sem-data', '2022-05-05') };
		const pair = selectBestWaybackPair([broken], new Date('2021-08-30T00:00:00Z'), new Date('2022-07-31T00:00:00Z'));
		expect(pair.selectedT1?.releaseNum).toBe(7);
	});

	it('empate de distância entre fotos do mesmo ano: a publicação mais recente ganha', () => {
		const tie = [vintage(10, '2022-06-01', '2022-07-01'), vintage(11, '2022-06-01', '2023-01-01')];
		const pair = selectBestWaybackPair(tie, new Date('2020-06-01T00:00:00Z'), new Date('2022-06-01T00:00:00Z'));
		expect(pair.selectedT1?.releaseNum).toBe(11);
	});
});
