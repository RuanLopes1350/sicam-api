import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readCbersFrame, searchCbersScenes } from '../src/utils/geo/cbersClient.js';

// O arquivo CBERS e o catálogo são de mentira
const mocks = vi.hoisted(() => ({ fromCustomClient: vi.fn(), safeExternalFetch: vi.fn() }));
vi.mock('geotiff', async (importOriginal) => ({
	...(await importOriginal<typeof import('geotiff')>()),
	fromCustomClient: mocks.fromCustomClient,
}));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => ({ safeExternalFetch: mocks.safeExternalFetch }));

describe('busca no catálogo CBERS', () => {
	const search = () => searchCbersScenes({ bbox: [-60, -13, -59, -12], fromDate: '2024-01-01', toDate: '2024-12-31' });

	it('resposta sem a lista de cenas vale como nenhuma cena', async () => {
		mocks.safeExternalFetch.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));

		expect(await search()).toEqual([]);
	});

	it('guarda só cenas com imagem e data', async () => {
		const features = [
			{ id: 'ok', properties: { datetime: '2024-07-10T14:00:00Z' }, assets: { tci: { href: 'https://data.inpe.br/a.tif' } } },
			{ id: 'sem-imagem', properties: { datetime: '2024-07-11T14:00:00Z' }, assets: {} },
			{ id: 'sem-data', properties: {}, assets: { tci: { href: 'https://data.inpe.br/b.tif' } } },
		];
		mocks.safeExternalFetch.mockResolvedValue(new Response(JSON.stringify({ features }), { status: 200 }));

		expect(await search()).toEqual([{ id: 'ok', acquiredAt: '2024-07-10', imageHref: 'https://data.inpe.br/a.tif' }]);
	});

	it('catálogo com erro vira falha de serviço externo', async () => {
		mocks.safeExternalFetch.mockResolvedValue(new Response('', { status: 503 }));

		await expect(search()).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});
});

describe('escolha da visão reduzida do arquivo', () => {
	const UTM_SRID = 31980;
	const bboxUtm: [number, number, number, number] = [800000, 8600000, 800400, 8600400];

	// Imagem de mentira de `width` pixels, cada um com `pixelM` metros, cobrindo a moldura inteira
	function fakeImage(width: number, pixelM: number) {
		return {
			getGeoKeys: () => ({ ProjectedCSTypeGeoKey: 32720 }),
			getOrigin: () => [799000, 8601000],
			getResolution: () => [pixelM, -pixelM],
			getWidth: () => width,
			getHeight: () => width,
			readRasters: vi.fn(async ({ window }: { window: [number, number, number, number] }) =>
				new Uint8Array((window[2] - window[0]) * (window[3] - window[1]) * 3).fill(120)),
		};
	}

	const request = { utmSrid: UTM_SRID, bboxUtm, widthPx: 40, heightPx: 40 };
	let images: ReturnType<typeof fakeImage>[];

	beforeEach(() => {
		// Nível 0: 2 m; nível 1: 4 m; nível 2: 8 m
		images = [fakeImage(1000, 2), fakeImage(500, 4), fakeImage(250, 8)];
		mocks.fromCustomClient.mockReset();
		mocks.fromCustomClient.mockResolvedValue({
			getImage: async (level: number) => images[level]!,
			getImageCount: async () => images.length,
		});
	});

	it('usa a visão mais grosseira que ainda tem o detalhe pedido (10 m por pixel pede o nível de 8 m)', async () => {
		await readCbersFrame({ imageHref: 'https://data.inpe.br/cena.tif' }, request);

		expect(images[2]!.readRasters).toHaveBeenCalled();
		expect(images[0]!.readRasters).not.toHaveBeenCalled();
	});

	it('para no nível seguinte quando ele é grosseiro demais (pedido de 5 m fica no nível de 4 m)', async () => {
		await readCbersFrame({ imageHref: 'https://data.inpe.br/cena.tif' }, { ...request, widthPx: 80, heightPx: 80 });

		expect(images[1]!.readRasters).toHaveBeenCalled();
		expect(images[2]!.readRasters).not.toHaveBeenCalled();
	});

	it('arquivo com um nível só usa o próprio nível', async () => {
		images = [fakeImage(1000, 2)];

		await readCbersFrame({ imageHref: 'https://data.inpe.br/cena.tif' }, request);

		expect(images[0]!.readRasters).toHaveBeenCalled();
	});
});
