import { beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateSceneOverAoi } from '../src/service/sceneService.js';
import { isAoiHazy, isHazy } from '../src/utils/geo/haze.js';
import type { NormalizedStacItem, StacItemRaw } from '../src/utils/geo/stacClient.js';
import { aoiAround, buildFakeGeoTiffImage, type FakeImageSpec, UTM_SRID } from './helpers/fakeGeoTiff.js';

// Leitura das imagens é de mentira: cada endereço devolve um GeoTIFF falso
const mocks = vi.hoisted(() => ({ fromCustomClient: vi.fn() }));
vi.mock('geotiff', async (importOriginal) => ({
	...(await importOriginal<typeof import('geotiff')>()),
	fromCustomClient: mocks.fromCustomClient,
}));

const imagesByUrl = new Map<string, FakeImageSpec>();
const AOI = aoiAround(0.001, 0.001);
const WIDE = { west: -5000, east: 5000, south: -5000, north: 5000 };
// DN com o deslocamento de 1000 ainda incluído, como o INPE entrega: 1300 = 0,03 e 2300 = 0,13
const CLEAR = 1300;
const SMOKE = 2300;

function item(id: string, valueAt: FakeImageSpec['valueAt'], extent = WIDE): NormalizedStacItem {
	const assets: StacItemRaw['assets'] = {};
	for (const band of ['B02', 'SCL']) {
		const href = `https://data.inpe.br/bdc/${id}_${band}.tif`;
		imagesByUrl.set(href, { crs: 'EPSG:32720', geoKeys: { ProjectedCSTypeGeoKey: 32720 }, extent, valueAt: band === 'SCL' ? () => 4 : valueAt });
		assets[band] = { href };
	}
	const raw = { id: `S2A_MSIL2A_20240824T141711_N0511_R010_${id}`, properties: { datetime: '2024-08-24T14:17:11Z' }, assets } as StacItemRaw;
	return { id: raw.id, provider: 'inpe_bdc', raw, sclHref: assets.SCL!.href } as NormalizedStacItem;
}

const params = (items: NormalizedStacItem[]) => ({ aoiGeoJson: AOI, utmSrid: UTM_SRID, items });

beforeEach(() => {
	imagesByUrl.clear();
	mocks.fromCustomClient.mockImplementation(async (client: { url: string }) => ({
		getImage: async () => buildFakeGeoTiffImage(imagesByUrl.get(client.url)!),
	}));
});

describe('fumaça pelo pixel escuro do azul', () => {
	it('decide pelos 2% mais escuros, ignorando pixel sem dado', () => {
		expect(isHazy([0.03, 0.2, 0.3])).toBe(false);
		expect(isHazy([0.1, 0.2, 0.3])).toBe(true);
		// Só 1 em 100 é escuro: não basta para dizer que o ar está limpo
		expect(isHazy([0.01, ...Array<number>(99).fill(0.12)])).toBe(true);
		expect(isHazy([0.01, 0.01, 0.01, ...Array<number>(97).fill(0.12)])).toBe(false);
		expect(isHazy([Number.NaN, 0.12])).toBe(true);
		expect(isHazy([Number.NaN])).toBe(false);
		expect(isHazy([])).toBe(false);
	});

	it('lê o azul em volta da AOI já descontando o deslocamento do satélite', async () => {
		expect(await isAoiHazy(params([item('T20LPN', () => CLEAR)]))).toBe(false);
		expect(await isAoiHazy(params([item('T20LPN', () => SMOKE)]))).toBe(true);
	});

	it('junta os tiles da passagem e ignora o que não cobre a região', async () => {
		const far = item('T20LQN', () => CLEAR, { west: 30_000, east: 31_000, south: 30_000, north: 31_000 });

		expect(await isAoiHazy(params([item('T20LPN', () => SMOKE), far]))).toBe(true);
		expect(await isAoiHazy(params([far]))).toBe(false);
		// Um pedaço limpo na região já basta para haver pixel escuro
		expect(await isAoiHazy(params([item('T20LPN', () => SMOKE), item('T20LMN', () => CLEAR)]))).toBe(false);
	});

	it('a avaliação da cena candidata junta a nuvem da SCL e a fumaça do azul', async () => {
		const smoky = item('T20LPN', () => SMOKE);

		const result = await evaluateSceneOverAoi({ aoiGeoJson: AOI, utmSrid: UTM_SRID, sclTiles: [{ href: smoky.sclHref, isInpeBdc: true }], items: [smoky] });

		expect(result).toEqual({ aoiCloudPct: 0, aoiCoveragePct: 100, hazy: true });
	});
});
