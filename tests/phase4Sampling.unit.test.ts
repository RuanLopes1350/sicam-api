import { describe, expect, it } from 'vitest';
import { chipPolygon4674, sceneWindowsFor, utmSridForLon } from '../src/scripts/phase4/chips.js';
import type { LabelPolygon } from '../src/scripts/phase4/labelTypes.js';
import {
	boundsOf,
	cellKey,
	chipFrameFor,
	centerOf,
	createRng,
	sampleLabels,
	sampleNegatives,
	shuffled,
	splitOfCell,
	stratumOf,
} from '../src/scripts/phase4/sampling.js';

// Quadradinho de ~0,001 grau (cerca de 11 ha) com o canto sudoeste no ponto
const squareAt = (lon: number, lat: number, size = 0.001) => ({
	type: 'Polygon' as const,
	coordinates: [[[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]]],
});
const label = (id: string, lon: number, lat: number, areaHa: number, year = 2021, imageDate: string | null = '2021-08-01'): LabelPolygon => ({
	id,
	year,
	imageDate,
	areaHa,
	geometry: squareAt(lon, lat),
});

describe('sorteio com semente', () => {
	it('a mesma semente dá a mesma sequência, e sementes diferentes dão sequências diferentes', () => {
		const a = createRng(7);
		const b = createRng(7);
		const c = createRng(8);

		const first = [a(), a(), a()];
		expect(first).toEqual([b(), b(), b()]);
		expect(first).not.toEqual([c(), c(), c()]);
		expect(first.every((value) => value >= 0 && value < 1)).toBe(true);
	});

	it('embaralha uma cópia, sem perder nem repetir itens e sem mexer na lista original', () => {
		const original = [1, 2, 3, 4, 5, 6, 7, 8];

		const result = shuffled(original, createRng(3));

		expect([...result].sort((x, y) => x - y)).toEqual(original);
		expect(original).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
		expect(shuffled(original, createRng(3))).toEqual(result);
	});
});

describe('faixas, centro e células', () => {
	it('classifica a área nas quatro faixas de tamanho', () => {
		expect([6.5, 9.99, 10, 19.9, 20, 49.9, 50, 400].map(stratumOf)).toEqual([
			'6-10 ha', '6-10 ha', '10-20 ha', '10-20 ha', '20-50 ha', '20-50 ha', '50 ha ou mais', '50 ha ou mais',
		]);
	});

	it('acha a caixa e o centro de polígonos e multipolígonos', () => {
		const multi = { type: 'MultiPolygon' as const, coordinates: [squareAt(-60, -12).coordinates, squareAt(-59.99, -11.99).coordinates] };

		const box = boundsOf(multi);
		expect([box.west, box.south]).toEqual([-60, -12]);
		expect(box.east).toBeCloseTo(-59.989, 6);
		expect(box.north).toBeCloseTo(-11.989, 6);
		const [lon, lat] = centerOf(squareAt(-60, -12, 0.002));
		expect(lon).toBeCloseTo(-59.999, 6);
		expect(lat).toBeCloseTo(-11.999, 6);
	});

	it('pontos próximos caem na mesma célula e pontos distantes não', () => {
		expect(cellKey([-60.1, -12.7], 5)).toBe(cellKey([-60.1001, -12.7001], 5));
		expect(cellKey([-60.1, -12.7], 5)).not.toBe(cellKey([-60.2, -12.7], 5));
	});

	it('a divisão treino e teste é fixa por célula e manda cerca de um terço para o teste', () => {
		const keys = Array.from({ length: 3000 }, (_, i) => `celula-${i}`);

		const tests = keys.filter((key) => splitOfCell(key, 42) === 'test').length;

		expect(splitOfCell('celula-1', 42)).toBe(splitOfCell('celula-1', 42));
		expect(tests / keys.length).toBeGreaterThan(0.3);
		expect(tests / keys.length).toBeLessThan(0.37);
	});
});

describe('amostra de positivos', () => {
	const labels = [
		// Faixa 6-10 ha: três na mesma célula (só um entra), um sem data e um de ano fora do pedido
		label('a1', -60.1, -12.7, 8),
		label('a2', -60.1005, -12.7005, 8),
		label('a3', -60.1002, -12.7002, 9),
		label('a4', -60.5, -12.7, 7, 2021, null),
		label('a5', -60.6, -12.7, 7, 2010),
		label('b1', -60.2, -12.8, 15),
		label('c1', -60.3, -12.9, 30),
		label('d1', -60.4, -13, 120),
	];
	const options = { years: [2020, 2021], perStratum: 3, seed: 5, cellKm: 5 };

	it('escolhe no máximo um polígono por célula e ignora os sem data ou fora dos anos pedidos', () => {
		const chips = sampleLabels(labels, options);

		expect(chips.filter((chip) => chip.stratum === '6-10 ha')).toHaveLength(1);
		expect(chips.map((chip) => chip.labelId)).not.toContain('a4');
		expect(chips.map((chip) => chip.labelId)).not.toContain('a5');
		expect(chips.map((chip) => chip.stratum).sort()).toEqual(['10-20 ha', '20-50 ha', '50 ha ou mais', '6-10 ha']);
	});

	it('preenche cada recorte: id, tipo, fuso, tamanho, ano e data da imagem', () => {
		const chip = sampleLabels(labels, options).find((item) => item.labelId === 'd1')!;

		expect(chip).toMatchObject({ id: 'pos-d1', kind: 'positive', year: 2021, imageDate: '2021-08-01', utmSrid: 31980, labelId: 'd1' });
		expect(chip.sideM).toBe(chipFrameFor(labels.find((item) => item.id === 'd1')!.geometry).sideM);
		expect(['train', 'test']).toContain(chip.split);
	});

	it('o mesmo pedido dá a mesma amostra', () => {
		expect(sampleLabels(labels, options)).toEqual(sampleLabels(labels, options));
	});

	it('limita quantos polígonos de um mesmo ano entram numa faixa', () => {
		const many = Array.from({ length: 6 }, (_, i) => label(`y${i}`, -60 - i * 0.3, -12.5, 8, 2021));

		const chips = sampleLabels(many, { years: [2020, 2021], perStratum: 4, seed: 1, cellKm: 5 });

		// Teto por ano: ceil(4 / 2 * 2) = 4; com os seis do mesmo ano entram quatro (o pedido da faixa)
		expect(chips).toHaveLength(4);
		const limited = sampleLabels(many, { years: [2020, 2021, 2022, 2023], perStratum: 4, seed: 1, cellKm: 5 });
		// Teto por ano: ceil(4 / 4 * 2) = 2
		expect(limited).toHaveLength(2);
	});
});

describe('amostra de negativos', () => {
	const positives = sampleLabels([label('p1', -60.1, -12.7, 8), label('p2', -60.4, -12.9, 15), label('p3', -60.7, -13.1, 30)], {
		years: [2021],
		perStratum: 3,
		seed: 9,
		cellKm: 5,
	});
	const options = { count: 3, seed: 9, cellKm: 5, minGapM: 1000, sideM: 600, minOffsetM: 2000, maxOffsetM: 5000 };

	it('fica longe de qualquer desmatamento e de células já usadas, e marca o tipo e o fuso', () => {
		const all = [label('p1', -60.1, -12.7, 8), label('p2', -60.4, -12.9, 15), label('p3', -60.7, -13.1, 30)];

		const negatives = sampleNegatives(positives, all, options);

		expect(negatives.length).toBeGreaterThan(0);
		for (const chip of negatives) {
			expect(chip).toMatchObject({ kind: 'negative', stratum: null, labelId: null, sideM: 600, utmSrid: 31980 });
			const usedByPositives = positives.map((positive) => cellKey(positive.center, 5));
			expect(usedByPositives).not.toContain(cellKey(chip.center, 5));
		}
		expect(new Set(negatives.map((chip) => chip.id)).size).toBe(negatives.length);
	});

	it('rejeita pontos perto de desmatamento: com a região toda cercada, nenhum negativo sai', () => {
		// Polígono enorme que cobre toda a vizinhança dos positivos
		const blanket = { id: 'cobertor', year: 2021, imageDate: '2021-08-01', areaHa: 1e7, geometry: { type: 'Polygon' as const, coordinates: [[[-62, -15], [-58, -15], [-58, -10], [-62, -10], [-62, -15]]] } };

		expect(sampleNegatives(positives, [blanket], options)).toEqual([]);
	});

	it('para quando atinge a quantidade pedida', () => {
		expect(sampleNegatives(positives, [], { ...options, count: 1 })).toHaveLength(1);
	});
});

describe('tamanho e centro do recorte de cada polígono', () => {
	it('polígono pequeno: recorte mínimo de 600 m centrado nele', () => {
		const { center, sideM } = chipFrameFor(squareAt(-60.1, -12.7, 0.001));

		expect(sideM).toBe(600);
		expect(center[0]).toBeCloseTo(-60.0995, 5);
		expect(center[1]).toBeCloseTo(-12.6995, 5);
	});

	it('polígono de cerca de 1 km: o recorte o contém inteiro, com folga, em múltiplos de 100 m', () => {
		// 0,009 grau são cerca de 1 km: 1 km vezes 1,25 dá 1,3 km
		const { sideM } = chipFrameFor(squareAt(-60.1, -12.7, 0.009));

		expect(sideM).toBe(1300);
	});

	it('polígono que não cabe em 2 km (ou de partes espalhadas): recorte de 2 km na maior parte', () => {
		const wide = { type: 'MultiPolygon' as const, coordinates: [squareAt(-60.1, -12.7, 0.002).coordinates, squareAt(-60.06, -12.7, 0.004).coordinates] };

		const { center, sideM } = chipFrameFor(wide);

		expect(sideM).toBe(2000);
		// A maior parte é a segunda (0,004 grau): o centro fica nela
		expect(center[0]).toBeCloseTo(-60.058, 5);
		expect(chipFrameFor({ type: 'Polygon', coordinates: squareAt(-60.1, -12.7, 0.03).coordinates }).sideM).toBe(2000);
	});
});

describe('recorte, fuso e janelas de cenas', () => {
	it('escolhe o fuso UTM Sul pelo meridiano', () => {
		expect(utmSridForLon(-60.1)).toBe(31980);
		expect(utmSridForLon(-66.5)).toBe(31979);
		expect(utmSridForLon(-59.9)).toBe(31981);
	});

	it('monta um quadrado fechado em SIRGAS 2000 em volta do centro', () => {
		const polygon = chipPolygon4674([-60.1, -12.7], 600, 31980);
		const ring = polygon.coordinates[0]!;

		expect(polygon.type).toBe('Polygon');
		expect(ring).toHaveLength(5);
		expect(ring[0]).toEqual(ring[4]);
		const lons = ring.map(([lon]) => lon);
		// 600 m são cerca de 0,0055 grau de longitude nesta latitude
		expect(Math.max(...lons) - Math.min(...lons)).toBeGreaterThan(0.005);
		expect(Math.max(...lons) - Math.min(...lons)).toBeLessThan(0.006);
	});

	it('T1 fica em volta da data da imagem e T0 um ano antes, sempre antes do desmate', () => {
		const windows = sceneWindowsFor('2021-08-17');

		expect(windows.t1).toEqual({ from: '2021-07-28', to: '2021-10-16' });
		expect(windows.t0).toEqual({ from: '2020-06-18', to: '2020-08-17' });
	});
});
