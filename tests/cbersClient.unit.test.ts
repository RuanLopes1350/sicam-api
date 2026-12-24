import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { readCbersFrame, searchCbersScenes } from '../src/utils/geo/cbersClient.js';
import { buildFakeGeoTiff, FAKE_TCI_HREF, fakeCbersFetch } from './helpers/fakeCbers.js';

// Cena fictícia: 200 x 200 pixels de 2 m, metade oeste vermelha e metade leste verde
const image = buildFakeGeoTiff({
	originX: 812_000,
	originY: 8_594_000,
	pixelSizeM: 2,
	width: 200,
	height: 200,
	epsg: 32720,
	color: (column) => (column < 100 ? [200, 10, 10] : [10, 200, 10]),
});

const scene = { imageHref: FAKE_TCI_HREF };
// UTM 20S em SIRGAS 2000, o mesmo plano da cena fictícia
const utmSrid = 31980;

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
	const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
	const offset = (y * info.width + x) * info.channels;
	return [...data.subarray(offset, offset + 3)];
}

describe('busca de cenas CBERS', () => {
	const features = [
		{ id: 'cena-a', properties: { datetime: '2024-08-01T00:00:00Z' }, assets: { tci: { href: FAKE_TCI_HREF } } },
		{ id: 'sem-imagem', properties: { datetime: '2024-08-02T00:00:00Z' }, assets: {} },
		{ id: 'sem-data', properties: {}, assets: { tci: { href: FAKE_TCI_HREF } } },
	];
	const bbox: [number, number, number, number] = [-60.15, -12.75, -60.14, -12.74];

	it('devolve só as cenas com imagem e data', async () => {
		const scenes = await searchCbersScenes({ bbox, fromDate: '2024-01-01', toDate: '2024-12-31', safeFetchOptions: fakeCbersFetch({ features }) });

		expect(scenes).toEqual([{ id: 'cena-a', acquiredAt: '2024-08-01', imageHref: FAKE_TCI_HREF }]);
	});

	it('avisa quando o catálogo responde com erro e tolera resposta vazia', async () => {
		const params = { bbox, fromDate: '2024-01-01', toDate: '2024-12-31' };

		await expect(searchCbersScenes({ ...params, safeFetchOptions: fakeCbersFetch({ searchStatus: 400 }) })).rejects.toThrow(/HTTP 400/);
		expect(await searchCbersScenes({ ...params, safeFetchOptions: fakeCbersFetch({}) })).toEqual([]);
	});
});

describe('recorte da imagem CBERS na moldura do mapa', () => {
	it('reproduz as cores na posição certa', async () => {
		const frame = await readCbersFrame(
			scene,
			{ utmSrid, bboxUtm: [812_000, 8_593_600, 812_400, 8_594_000], widthPx: 200, heightPx: 200 },
			fakeCbersFetch({ image }),
		);

		expect(frame.validPct).toBeGreaterThan(99);
		expect((await pixel(frame.png, 20, 100))[0]).toBeGreaterThan(150);
		expect((await pixel(frame.png, 180, 100))[1]).toBeGreaterThan(150);
	});

	it('dá contraste à imagem lavada; a medida de nuvem continua sobre os valores originais', async () => {
		const faded = buildFakeGeoTiff({
			originX: 812_000,
			originY: 8_594_000,
			pixelSizeM: 2,
			width: 200,
			height: 200,
			epsg: 32720,
			color: (column) => (column < 100 ? [130, 140, 185] : [160, 156, 200]),
		});

		const frame = await readCbersFrame(
			scene,
			{ utmSrid, bboxUtm: [812_000, 8_593_600, 812_400, 8_594_000], widthPx: 200, heightPx: 200 },
			fakeCbersFetch({ image: faded }),
		);

		expect(frame).toMatchObject({ lowContrast: false, cloudPct: 0 });
		expect(await pixel(frame.png, 20, 100)).toEqual([0, 0, 0]);
		expect(await pixel(frame.png, 180, 100)).toEqual([255, 255, 255]);
	});

	it('pinta de cinza o que a cena não cobre e informa o percentual coberto', async () => {
		const halfOutside = await readCbersFrame(
			scene,
			{ utmSrid, bboxUtm: [811_800, 8_593_600, 812_200, 8_594_000], widthPx: 100, heightPx: 100 },
			fakeCbersFetch({ image }),
		);
		expect(halfOutside.validPct).toBeCloseTo(50, 0);
		expect(await pixel(halfOutside.png, 5, 50)).toEqual([241, 245, 249]);

		const fullyOutside = await readCbersFrame(
			scene,
			{ utmSrid, bboxUtm: [700_000, 8_500_000, 700_400, 8_500_400], widthPx: 64, heightPx: 64 },
			fakeCbersFetch({ image }),
		);
		expect(fullyOutside.validPct).toBe(0);
	});

	it('recusa imagem sem referencial projetado', async () => {
		const geographic = buildFakeGeoTiff({ originX: 0, originY: 0, pixelSizeM: 1, width: 4, height: 4, epsg: undefined as never, color: () => [1, 1, 1] });

		await expect(
			readCbersFrame(scene, { utmSrid, bboxUtm: [0, 0, 10, 10], widthPx: 8, heightPx: 8 }, fakeCbersFetch({ image: geographic })),
		).rejects.toThrow(/referencial/);
	});
});
