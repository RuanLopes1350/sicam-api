import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { readCanonicalSceneBands } from '../src/utils/geo/core/cogBandReader.js';
import type { StacItemRaw } from '../src/utils/geo/stacClient.js';
import { buildFakeGeoTiffImage, CENTER_E, CENTER_N, type FakeImageSpec, UTM_SRID } from './helpers/fakeGeoTiff.js';

// Leitura das imagens é de mentira: cada endereço devolve um GeoTIFF falso
const mocks = vi.hoisted(() => ({ fromCustomClient: vi.fn() }));
vi.mock('geotiff', async (importOriginal) => ({
	...(await importOriginal<typeof import('geotiff')>()),
	fromCustomClient: mocks.fromCustomClient,
}));

// Grade de 20 x 20 pixels de 10 m em volta do centro
const grid = {
	e0: CENTER_E - 100,
	e1: CENTER_E + 100,
	n0: CENTER_N - 100,
	n1: CENTER_N + 100,
	width: 20,
	height: 20,
	pixelCount: 400,
	pixelSizeM: 10,
	utmSrid: UTM_SRID,
} as CanonicalGrid;

const CLEAN = 4;
const CLOUD = 9;
const FULL = { west: -2000, east: 2000, south: -2000, north: 2000 };

type BandName = 'B02' | 'B03' | 'B04' | 'B08' | 'B11' | 'B12' | 'SCL';
interface ItemSetup {
	scl: number;
	// DN das bandas ópticas (2000 = reflectância 0,2 com a flag de offset já aplicado)
	dn?: number;
	// DN das duas bandas SWIR; sem isso elas usam o mesmo valor das demais
	swirDn?: number;
	overrides?: Partial<Record<BandName, Partial<FakeImageSpec>>>;
	sclNoData?: number;
}

const imagesByUrl = new Map<string, FakeImageSpec>();

function makeItem(id: string, setup: ItemSetup): StacItemRaw {
	const assets: StacItemRaw['assets'] = {};
	for (const band of ['B02', 'B03', 'B04', 'B08', 'B11', 'B12', 'SCL'] as BandName[]) {
		const href = `https://data.inpe.br/bdc/${id}_${band}.tif`;
		const isScl = band === 'SCL';
		imagesByUrl.set(href, {
			crs: 'EPSG:32720',
			geoKeys: { ProjectedCSTypeGeoKey: 32720 },
			extent: FULL,
			valueAt: () => (isScl ? setup.scl : band.startsWith('B1') ? (setup.swirDn ?? setup.dn ?? 2000) : (setup.dn ?? 2000)),
			noData: isScl ? (setup.sclNoData ?? null) : null,
			...setup.overrides?.[band],
		});
		assets[band] = { href };
	}
	return { id, properties: { datetime: '2026-11-22T14:18:01Z', 'earthsearch:boa_offset_applied': true }, assets } as StacItemRaw;
}

const read = (items: StacItemRaw[], opticalBands?: 'all' | 'red_nir', withSwir?: boolean) =>
	readCanonicalSceneBands({ grid, provider: 'inpe_bdc', items, opticalBands, withSwir });

describe('leitura das bandas na grade canônica', () => {
	beforeEach(() => {
		imagesByUrl.clear();
		mocks.fromCustomClient.mockReset();
		mocks.fromCustomClient.mockImplementation(async (client: { url: string }) => ({
			getImage: async () => buildFakeGeoTiffImage(imagesByUrl.get(client.url)!),
		}));
	});

	it('lê as cinco bandas, calibra a reflectância e registra a auditoria', async () => {
		const result = await read([makeItem('t1', { scl: CLEAN })]);

		expect(result.red[0]).toBeCloseTo(0.2, 4);
		expect(result.blue[399]).toBeCloseTo(0.2, 4);
		expect(result.scl[0]).toBe(CLEAN);
		expect(result.tileReports).toEqual([{ itemId: 't1', status: 'used' }]);
		expect(result.radiometryAudit).toHaveLength(1);
	});

	it('modo vermelho e infravermelho lê menos arquivos e deixa azul e verde sem valor', async () => {
		const result = await read([makeItem('t1', { scl: CLEAN })], 'red_nir');

		expect(result.red[0]).toBeCloseTo(0.2, 4);
		expect(Number.isNaN(result.blue[0])).toBe(true);
		expect(Number.isNaN(result.green[0])).toBe(true);
		expect(mocks.fromCustomClient).toHaveBeenCalledTimes(3);
	});

	it('sem pedir o SWIR, ele não é lido nem aparece no resultado', async () => {
		const result = await read([makeItem('t1', { scl: CLEAN })]);

		expect(result.swir1).toBeUndefined();
		expect(result.swir2).toBeUndefined();
		expect(mocks.fromCustomClient).toHaveBeenCalledTimes(5);
	});

	it('pedindo o SWIR, lê as duas bandas e calibra a reflectância como as demais', async () => {
		const result = await read([makeItem('t1', { scl: CLEAN, swirDn: 3000 })], 'all', true);

		expect(result.swir1![0]).toBeCloseTo(0.3, 4);
		expect(result.swir2![399]).toBeCloseTo(0.3, 4);
		expect(result.red[0]).toBeCloseTo(0.2, 4);
		expect(mocks.fromCustomClient).toHaveBeenCalledTimes(7);
	});

	it('o SWIR acompanha o pixel escolhido no mosaico: vem da cena limpa, não da nublada', async () => {
		const result = await read(
			[makeItem('cloudy', { scl: CLOUD, swirDn: 1000 }), makeItem('clean', { scl: CLEAN, swirDn: 3000 })],
			'all',
			true,
		);

		expect(result.swir1![0]).toBeCloseTo(0.3, 4);
	});

	it('SWIR ilegível descarta o tile, e sem SWIR no item o erro é anotado', async () => {
		const noRaster = { emptyRead: true } as const;

		const unreadable = await read([makeItem('swir-empty', { scl: CLEAN, overrides: { B12: noRaster } })], 'all', true);
		expect(unreadable.tileReports[0]!.status).toBe('optical_unreadable');

		const item = makeItem('swir-missing', { scl: CLEAN });
		delete item.assets!.B11;
		const missing = await read([item], 'all', true);
		expect(missing.tileReports[0]!.status).toBe('read_error');
	});

	it('mosaico: pixel limpo de outra cena vence a nuvem e, depois de limpo, não é mais trocado', async () => {
		const result = await read([
			makeItem('cloudy', { scl: CLOUD, dn: 1000 }),
			makeItem('clean', { scl: CLEAN, dn: 2000 }),
			makeItem('later', { scl: CLEAN, dn: 3000 }),
		]);

		expect(result.scl[0]).toBe(CLEAN);
		expect(result.red[0]).toBeCloseTo(0.2, 4);
	});

	it('pixel sem dado na banda SCL fica de fora (zero ou o valor sem dado do arquivo)', async () => {
		const zero = await read([makeItem('zero', { scl: 0 })]);
		const custom = await read([makeItem('custom', { scl: 255, sclNoData: 255 })]);

		expect(Number.isNaN(zero.red[0])).toBe(true);
		expect(Number.isNaN(custom.red[0])).toBe(true);
	});

	it('óptica sem dado válido (zero) marca o pixel como nuvem, e a área sem imagem não entra', async () => {
		const outOfSight = makeItem('half', { scl: CLEAN, overrides: { SCL: { extent: { ...FULL, east: 0 } } } });

		const noDn = await read([makeItem('nodn', { scl: CLEAN, dn: 0 })]);
		const half = await read([outOfSight]);

		expect(noDn.scl[0]).toBe(CLEAN);
		expect(Number.isNaN(noDn.red[0])).toBe(true);
		expect(half.scl[0]).toBe(CLEAN);
		expect(half.scl[19]).toBe(0);
	});

	it('tile fora da grade é anotado e as bandas ópticas nem são lidas', async () => {
		const far = { west: 50_000, east: 60_000, south: 50_000, north: 60_000 };

		const result = await read([makeItem('far', { scl: CLEAN, overrides: { SCL: { extent: far } } })]);

		expect(result.tileReports).toEqual([{ itemId: 'far', status: 'outside_window' }]);
		expect(mocks.fromCustomClient).toHaveBeenCalledTimes(1);
	});

	it('banda óptica ilegível (sem dados no recorte ou fora da grade) descarta o tile', async () => {
		const noRaster = { emptyRead: true } as const;
		const far = { extent: { west: 50_000, east: 60_000, south: 50_000, north: 60_000 } };

		const redEmpty = await read([makeItem('red-empty', { scl: CLEAN, overrides: { B04: noRaster } })]);
		const blueEmpty = await read([makeItem('blue-empty', { scl: CLEAN, overrides: { B02: noRaster } })]);
		const blueIgnoredInRedNir = await read([makeItem('blue-ok', { scl: CLEAN, overrides: { B02: far } })], 'red_nir');
		const nirFar = await read([makeItem('nir-far', { scl: CLEAN, overrides: { B08: far } })]);

		expect(redEmpty.tileReports[0]!.status).toBe('optical_unreadable');
		expect(blueEmpty.tileReports[0]!.status).toBe('optical_unreadable');
		expect(blueIgnoredInRedNir.tileReports[0]!.status).toBe('used');
		expect(nirFar.tileReports[0]!.status).toBe('optical_unreadable');
	});

	it('erro de leitura vira anotação do tile, com mensagem curta ou texto padrão', async () => {
		mocks.fromCustomClient.mockRejectedValueOnce(new Error('x'.repeat(500)));
		const first = await read([makeItem('boom', { scl: CLEAN })]);

		mocks.fromCustomClient.mockRejectedValueOnce('texto solto');
		const second = await read([makeItem('boom2', { scl: CLEAN })]);

		expect(first.tileReports[0]).toMatchObject({ status: 'read_error', detail: 'x'.repeat(300) });
		expect(second.tileReports[0]).toMatchObject({ status: 'read_error', detail: 'erro desconhecido' });
	});

	it('imagem em outro sistema de coordenadas (WGS 84) é reprojetada', async () => {
		const wgs84 = { crs: 'EPSG:4326', geoKeys: { GeographicTypeGeoKey: 4326 } };
		const overrides = { B02: wgs84, B03: wgs84, B04: wgs84, B08: wgs84, SCL: wgs84 };

		const result = await read([makeItem('geo', { scl: CLEAN, overrides })]);

		expect(result.tileReports[0]!.status).toBe('used');
		expect(result.red[210]).toBeCloseTo(0.2, 4);
	});
});
