import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INPE_BDC_ALBERS_CODE } from '../src/utils/geo/projRegistry.js';
import {
	AntiSsrfGeoTiffClient,
	classifySclPixel,
	computeAoiSclMetrics,
	rasterizePolygonScanline,
} from '../src/utils/geo/sclAnalyzer.js';
import { aoiAround, buildFakeGeoTiffImage, type FakeImageSpec, UTM_SRID } from './helpers/fakeGeoTiff.js';

// Leitura das imagens e acesso à rede são de mentira
const mocks = vi.hoisted(() => ({ fromCustomClient: vi.fn(), safeExternalFetch: vi.fn() }));
vi.mock('geotiff', async (importOriginal) => ({
	...(await importOriginal<typeof import('geotiff')>()),
	fromCustomClient: mocks.fromCustomClient,
}));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => ({ safeExternalFetch: mocks.safeExternalFetch }));

// Códigos da banda SCL
const CLEAN = 4;
const CLOUD = 9;
const NODATA = 0;

const FULL = { west: -8000, east: 8000, south: -8000, north: 8000 };

function sclSpec(valueAt: FakeImageSpec['valueAt'], overrides: Partial<FakeImageSpec> = {}): FakeImageSpec {
	return { crs: 'EPSG:32720', geoKeys: { ProjectedCSTypeGeoKey: 32720 }, extent: FULL, valueAt, ...overrides };
}

const tileOf = (name: string) => ({ href: `https://data.inpe.br/bdc/${name}_SCL.tif` });

describe('cliente que passa pela proteção contra acesso indevido', () => {
	it('repassa a resposta: status, cabeçalhos e corpo', async () => {
		mocks.safeExternalFetch.mockResolvedValue(
			new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: { 'content-range': 'bytes 0-2/10' } }),
		);

		const response = await new AntiSsrfGeoTiffClient('https://data.inpe.br/x.tif', { maxAttempts: 1 }).request({ method: 'GET' });

		expect([response.ok, response.status]).toEqual([true, 206]);
		expect(response.getHeader('content-range')).toBe('bytes 0-2/10');
		expect(response.getHeader('x-nao-existe')).toBeUndefined();
		expect([...new Uint8Array(await response.getData())]).toEqual([1, 2, 3]);
	});

	it('funciona sem opções e sem parâmetros da requisição', async () => {
		mocks.safeExternalFetch.mockResolvedValue(new Response('x'));

		await new AntiSsrfGeoTiffClient('https://data.inpe.br/x.tif').request();

		expect(mocks.safeExternalFetch).toHaveBeenLastCalledWith('https://data.inpe.br/x.tif', {}, {});
	});
});

describe('classificação dos códigos SCL', () => {
	it('sem dado, limpo e nuvem', () => {
		expect(classifySclPixel(0)).toBe('nodata');
		expect(classifySclPixel(Number.NaN)).toBe('nodata');
		expect(classifySclPixel(255, 255)).toBe('nodata');
		expect([2, 4, 5, 6, 7].map((code) => classifySclPixel(code))).toEqual(Array(5).fill('clean'));
		expect([1, 3, 8, 9, 10, 11].map((code) => classifySclPixel(code))).toEqual(Array(6).fill('cloud'));
	});
});

describe('rasterização do polígono na grade', () => {
	const grid = { e0: 0, n0: 0, e1: 100, n1: 100, width: 5, height: 5, cellSizeM: 20, utmSrid: UTM_SRID };

	it('anel com menos de 4 pontos não marca nada', () => {
		expect([...rasterizePolygonScanline([[0, 0], [10, 0], [0, 0]], grid)].every((v) => v === 0)).toBe(true);
	});

	it('marca só as células cujo centro está dentro do polígono', () => {
		const mask = rasterizePolygonScanline([[0, 0], [60, 0], [60, 60], [0, 60], [0, 0]], grid);

		// 3 colunas x 3 linhas de baixo para cima: linhas 2, 3 e 4 da grade (o norte está no topo)
		expect(mask.reduce((sum, value) => sum + value, 0)).toBe(9);
		expect(mask[4 * 5 + 0]).toBe(1);
		expect(mask[0]).toBe(0);
	});
});

describe('porcentagem de nuvem e cobertura na área', () => {
	beforeEach(() => {
		mocks.fromCustomClient.mockReset();
		mocks.fromCustomClient.mockImplementation(async (client: { url: string }) => ({
			getImage: async () => buildFakeGeoTiffImage(imagesByUrl.get(client.url)!),
		}));
		imagesByUrl.clear();
	});

	const imagesByUrl = new Map<string, FakeImageSpec>();
	function register(name: string, spec: FakeImageSpec) {
		const tile = tileOf(name);
		imagesByUrl.set(tile.href, spec);
		return tile;
	}
	const measure = (tiles: Array<{ href: string; projEpsg?: number | null; isInpeBdc?: boolean }>, aoi = aoiAround(0.002, 0.002)) =>
		computeAoiSclMetrics({ aoiGeoJson: aoi, utmSrid: UTM_SRID, sclTiles: tiles });

	it('sem tiles devolve tudo nublado e sem cobertura', async () => {
		expect(await measure([])).toEqual({ aoiCloudPct: 100, aoiCoveragePct: 0 });
	});

	it('imagem toda limpa: 0% de nuvem e 100% de cobertura', async () => {
		const tile = register('clean', sclSpec(() => CLEAN));

		expect(await measure([tile])).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100 });
	});

	it('metade com nuvem e metade limpa', async () => {
		// Nuvem na metade de cima da imagem inteira (o tamanho vem de uma imagem de mentira igual)
		const imageHeight = buildFakeGeoTiffImage(sclSpec(() => CLEAN)).getHeight();
		const tile = register('half', sclSpec((_col, row) => (row < imageHeight / 2 ? CLOUD : CLEAN)));

		const result = await measure([tile]);

		expect(result.aoiCoveragePct).toBe(100);
		expect(result.aoiCloudPct).toBeGreaterThan(10);
		expect(result.aoiCloudPct).toBeLessThan(90);
	});

	it('pixel sem dado não conta como coberto', async () => {
		const tile = register('nodata', sclSpec(() => NODATA));

		expect(await measure([tile])).toEqual({ aoiCloudPct: 100, aoiCoveragePct: 0 });
	});

	it('o valor "sem dado" do arquivo vale no lugar do zero', async () => {
		const tile = register('custom-nodata', sclSpec(() => 255, { noData: 255 }));

		expect(await measure([tile])).toMatchObject({ aoiCoveragePct: 0 });
	});

	it('pixel limpo de outro tile substitui o nublado, e o limpo não é mais trocado', async () => {
		const cloudy = register('cloudy', sclSpec(() => CLOUD));
		const clean = register('clean', sclSpec(() => CLEAN));
		const cloudyAgain = register('cloudy2', sclSpec(() => CLOUD));

		expect(await measure([cloudy, clean, cloudyAgain])).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100 });
		expect(await measure([cloudy, cloudyAgain])).toEqual({ aoiCloudPct: 100, aoiCoveragePct: 100 });
	});

	it('ignora o tile que não cobre a área ou que volta sem banda', async () => {
		const farAway = register('far', sclSpec(() => CLEAN, { extent: { west: 50_000, east: 60_000, south: 50_000, north: 60_000 } }));
		const emptyRead = register('empty', sclSpec(() => CLEAN, { emptyRead: true }));
		const good = register('good', sclSpec(() => CLEAN));

		expect(await measure([farAway, emptyRead])).toEqual({ aoiCloudPct: 100, aoiCoveragePct: 0 });
		expect(await measure([farAway, emptyRead, good])).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100 });
	});

	it('tile que cobre só uma parte da área deixa o resto sem cobertura', async () => {
		const partial = register('partial', sclSpec(() => CLEAN, { extent: { ...FULL, east: 0 } }));

		const result = await measure([partial]);

		expect(result.aoiCoveragePct).toBeGreaterThan(30);
		expect(result.aoiCoveragePct).toBeLessThan(70);
	});

	it('área menor que uma célula de 20 m ainda é avaliada pelo centro', async () => {
		const tile = register('tiny', sclSpec(() => CLEAN));

		expect(await measure([tile], aoiAround(0.000004, 0.000004))).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100 });
	});

	it('área enorme usa uma grade mais grossa', async () => {
		const tile = register('big', sclSpec(() => CLEAN, { extent: { west: -30_000, east: 30_000, south: -30_000, north: 30_000 } }));

		expect(await measure([tile], aoiAround(0.1, 0.1))).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100 });
	});

	describe('sistema de coordenadas do tile', () => {
		it('lê do cabeçalho: projetado, geográfico e ignora o código "definido pelo usuário"', async () => {
			const projected = register('projected', sclSpec(() => CLEAN));
			const geographic = register('geographic', sclSpec(() => CLEAN, { crs: 'EPSG:4326', geoKeys: { GeographicTypeGeoKey: 4326 } }));
			const userDefined = register('user-defined', sclSpec(() => CLEAN, { crs: 'EPSG:4326', geoKeys: { ProjectedCSTypeGeoKey: 32767, GeographicTypeGeoKey: 4326 } }));

			for (const tile of [projected, geographic, userDefined]) {
				expect(await measure([tile])).toMatchObject({ aoiCoveragePct: 100 });
			}
		});

		it('sem código no cabeçalho usa o EPSG informado, depois Albers do INPE, depois WGS 84', async () => {
			const withEpsg = register('epsg', sclSpec(() => CLEAN, { geoKeys: {} }));
			const albers = register('albers', sclSpec(() => CLEAN, { crs: INPE_BDC_ALBERS_CODE, geoKeys: {} }));
			const wgs84 = register('wgs84', sclSpec(() => CLEAN, { crs: 'EPSG:4326', geoKeys: { ProjectedCSTypeGeoKey: 32767, GeographicTypeGeoKey: 32767 } }));

			expect(await measure([{ ...withEpsg, projEpsg: 32720 }])).toMatchObject({ aoiCoveragePct: 100 });
			expect(await measure([{ ...albers, isInpeBdc: true }])).toMatchObject({ aoiCoveragePct: 100 });
			expect(await measure([{ ...wgs84, projEpsg: 500 }])).toMatchObject({ aoiCoveragePct: 100 });
		});
	});
});
