import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProdesPageUrl, fetchProdesYear, fetchProdesYears, toLabelPolygons } from '../src/scripts/phase4/prodesLabels.js';

// Servidor WFS de mentira: cada teste entrega as páginas de resposta
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => ({ safeExternalFetch: mocks.fetch }));

const polygon = { type: 'MultiPolygon' as const, coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]]] };
const feature = (uuid: string, extra: Record<string, unknown> = {}) => ({
	geometry: polygon,
	properties: { year: 2021, image_date: '2021-08-17', area_km: 0.35, uuid, ...extra },
});
const page = (features: unknown[], numberMatched: number, status = 200) => new Response(JSON.stringify({ numberMatched, features }), { status });

describe('endereço de cada página do PRODES', () => {
	it('filtra por ano e estado, ordena e só pede startIndex depois da primeira página', () => {
		const first = new URL(buildProdesPageUrl(2021, 0));
		const second = new URL(buildProdesPageUrl(2021, 1000));

		expect(first.searchParams.get('cql_filter')).toBe("year=2021 AND state='RO'");
		expect(first.searchParams.get('sortBy')).toBe('fid');
		expect(first.searchParams.get('propertyName')).toBe('geom,year,image_date,area_km,uuid');
		expect(first.searchParams.has('startIndex')).toBe(false);
		expect(second.searchParams.get('startIndex')).toBe('1000');
	});
});

describe('conversão das feições', () => {
	it('converte km² em hectares e guarda só id, ano, data, área e geometria', () => {
		const labels = toLabelPolygons({ features: [feature('a')] });

		expect(labels).toEqual([{ id: 'a', year: 2021, imageDate: '2021-08-17', areaHa: 35, geometry: polygon }]);
	});

	it('data fora do padrão vira nula; feição sem geometria, id, ano ou área é ignorada', () => {
		const labels = toLabelPolygons({
			features: [
				feature('sem-data', { image_date: 'ontem' }),
				feature('data-nula', { image_date: null }),
				{ geometry: null, properties: { year: 2021, area_km: 1, uuid: 'sem-geometria' } },
				feature('', {}),
				feature('sem-ano', { year: undefined }),
				feature('sem-area', { area_km: undefined }),
			],
		});

		expect(labels.map((label) => [label.id, label.imageDate])).toEqual([['sem-data', null], ['data-nula', null]]);
	});
});

describe('leitura paginada do PRODES', () => {
	beforeEach(() => mocks.fetch.mockReset());

	it('segue as páginas até juntar todas as feições e só consulta o servidor do TerraBrasilis', async () => {
		mocks.fetch
			.mockResolvedValueOnce(page([feature('a'), feature('b')], 3))
			.mockResolvedValueOnce(page([feature('c')], 3));

		const labels = await fetchProdesYear(2021);

		expect(labels.map((label) => label.id)).toEqual(['a', 'b', 'c']);
		expect(String(mocks.fetch.mock.calls[1]![0])).toContain('startIndex=2');
		expect(mocks.fetch.mock.calls[0]![2].allowedHosts.has('terrabrasilis.dpi.inpe.br')).toBe(true);
	});

	it('página vazia encerra a leitura, mesmo que o servidor prometa mais feições', async () => {
		mocks.fetch.mockResolvedValue(page([], 10));

		expect(await fetchProdesYear(2021)).toEqual([]);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
	});

	it('resposta sem a contagem total encerra na primeira página', async () => {
		mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ features: [feature('a')] }), { status: 200 }));

		expect((await fetchProdesYear(2021)).length).toBe(1);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
	});

	it('servidor com erro avisa o ano', async () => {
		mocks.fetch.mockResolvedValue(page([], 0, 503));

		await expect(fetchProdesYear(2019)).rejects.toThrow('PRODES 2019 respondeu HTTP 503.');
	});

	it('vários anos juntam os polígonos na ordem pedida', async () => {
		mocks.fetch
			.mockResolvedValueOnce(page([feature('x', { year: 2020 })], 1))
			.mockResolvedValueOnce(page([feature('y', { year: 2021 })], 1));

		const labels = await fetchProdesYears([2020, 2021]);

		expect(labels.map((label) => [label.id, label.year])).toEqual([['x', 2020], ['y', 2021]]);
	});
});
