import { afterEach, describe, expect, it, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({ getPrivateObjectBytes: vi.fn(), putPrivateObject: vi.fn() }));
const fetchMock = vi.hoisted(() => ({ safeExternalFetch: vi.fn() }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: storageMock }));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => fetchMock);

const { fetchOsmRoads, parseOverpassRoads } = await import('../src/utils/geo/osmRoadsClient.js');

const way = (highway: string, extra: object = {}) => ({
	type: 'way',
	tags: { highway, ref: 'BR-364', name: 'Rodovia' },
	geometry: [{ lon: -63, lat: -9 }, { lon: -63.1, lat: -9.1 }],
	...extra,
});
const response = (body: unknown, ok = true) => ({ ok, json: async () => body }) as never;

afterEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
});

describe('leitura das vias do OpenStreetMap', () => {
	it('lê só vias com classe conhecida e pelo menos dois pontos', () => {
		const roads = parseOverpassRoads({
			elements: [
				way('primary'),
				way('track', { tags: { highway: 'track' } }),
				{ type: 'node' },
				way('footway'),
				way('primary', { geometry: [{ lon: 1, lat: 1 }] }),
				way('primary', { geometry: undefined }),
				{ type: 'way', geometry: [{ lon: 1, lat: 1 }, { lon: 2, lat: 2 }] },
			],
		});

		expect(roads.map((road) => road.cls)).toEqual(['major', 'track']);
		expect(roads[0]).toMatchObject({ ref: 'BR-364', name: 'Rodovia', coords: [[-63, -9], [-63.1, -9.1]] });
		expect(roads[1]).toMatchObject({ ref: null, name: null });
	});

	it('resposta vazia ou sem elementos dá lista vazia', () => {
		expect(parseOverpassRoads({})).toEqual([]);
		expect(parseOverpassRoads(null)).toEqual([]);
	});

	it('em área muito urbanizada fica só com as vias principais e secundárias', () => {
		const elements = [
			...Array.from({ length: 3000 }, () => way('residential')),
			way('primary'),
			way('tertiary'),
			way('track'),
		];

		expect(parseOverpassRoads({ elements }).map((road) => road.cls)).toEqual(['major', 'secondary']);
	});
});

describe('busca de vias com cache e espelhos', () => {
	it('sem cache, busca no primeiro espelho, guarda no storage e depois responde da memória', async () => {
		storageMock.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		fetchMock.safeExternalFetch.mockResolvedValue(response({ elements: [way('primary')] }));

		const first = await fetchOsmRoads([-63, -9.2, -62.9, -9.1]);
		const second = await fetchOsmRoads([-63, -9.2, -62.9, -9.1]);

		expect(first).toHaveLength(1);
		expect(second).toBe(first);
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(1);
		expect(storageMock.putPrivateObject).toHaveBeenCalledTimes(1);
	});

	it('usa o cache do storage quando ele é recente e ignora quando é antigo', async () => {
		const roads = [{ cls: 'major', ref: null, name: null, coords: [[0, 0], [1, 1]] }];
		storageMock.getPrivateObjectBytes.mockResolvedValueOnce({ buffer: Buffer.from(JSON.stringify({ at: Date.now(), roads })) });

		expect(await fetchOsmRoads([-10, -10, -9.9, -9.9])).toEqual(roads);
		expect(fetchMock.safeExternalFetch).not.toHaveBeenCalled();

		storageMock.getPrivateObjectBytes.mockResolvedValueOnce({ buffer: Buffer.from(JSON.stringify({ at: 1, roads })) });
		fetchMock.safeExternalFetch.mockResolvedValue(response({ elements: [] }));

		expect(await fetchOsmRoads([-20, -20, -19.9, -19.9])).toEqual([]);
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(1);
	});

	it('o cache em memória vence depois de 24 horas', async () => {
		vi.useFakeTimers();
		storageMock.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		fetchMock.safeExternalFetch.mockResolvedValue(response({ elements: [] }));

		await fetchOsmRoads([-30, -30, -29.9, -29.9]);
		vi.setSystemTime(Date.now() + 25 * 3600_000);
		await fetchOsmRoads([-30, -30, -29.9, -29.9]);

		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(2);
	});

	it('passa para o próximo espelho quando um responde erro ou cai, e devolve null se todos falham', async () => {
		storageMock.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		fetchMock.safeExternalFetch
			.mockResolvedValueOnce(response({}, false))
			.mockRejectedValueOnce(new Error('timeout'))
			.mockResolvedValueOnce(response({ elements: [way('secondary')] }));

		expect(await fetchOsmRoads([-40, -40, -39.9, -39.9], { safeFetchOptions: { timeoutMs: 5 } as never })).toHaveLength(1);
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(3);

		fetchMock.safeExternalFetch.mockRejectedValue(new Error('fora do ar'));
		expect(await fetchOsmRoads([-50, -50, -49.9, -49.9])).toBeNull();
	});

	it('falha ao gravar o cache no storage não impede a resposta', async () => {
		storageMock.getPrivateObjectBytes.mockRejectedValue(new Error('não existe'));
		storageMock.putPrivateObject.mockRejectedValue(new Error('sem espaço'));
		fetchMock.safeExternalFetch.mockResolvedValue(response({ elements: [way('primary')] }));

		expect(await fetchOsmRoads([-60, -60, -59.9, -59.9])).toHaveLength(1);
	});
});
