import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { CBERS_L4_COLLECTION, searchCbersScenes } from '../src/utils/geo/cbersClient.js';
import { readCbersL4Frame } from '../src/utils/geo/cbersL4Client.js';
import { buildFakeBandTiff, fakeCbersFetch } from './helpers/fakeCbers.js';

const BASE = 'https://data.inpe.br/bdc/data/teste';
const href = (band: string) => `${BASE}/${band}.tif`;
const bands = { pan: href('pan'), red: href('red'), green: href('green'), blue: href('blue') };
const scene = { l4Bands: bands };

// UTM 20S em SIRGAS 2000, o mesmo plano das cenas fictícias
const utmSrid = 31980;
const origin = { originX: 812_000, originY: 8_594_000, epsg: 32720 };
const frame = { utmSrid, bboxUtm: [812_000, 8_593_600, 812_400, 8_594_000] as [number, number, number, number], widthPx: 200, heightPx: 200 };

// Pancromática de 2 m (200 x 200): colunas pares escuras e ímpares claras, ou seja, detalhe de um pixel
const panBand = (value: (column: number, row: number) => number = (column) => (column % 2 === 0 ? 150 : 450)) =>
	buildFakeBandTiff({ ...origin, pixelSizeM: 2, width: 200, height: 200, value });
// Cores de 8 m (50 x 50): vermelho forte a oeste, verde forte a leste, com variação para o contraste
const colorBand = (value: (column: number, row: number) => number) =>
	buildFakeBandTiff({ ...origin, pixelSizeM: 8, width: 50, height: 50, value });

const forestColors = {
	[bands.red]: colorBand((column, row) => (column < 25 ? 260 : 90) + (row % 5) * 8),
	[bands.green]: colorBand((column, row) => (column < 25 ? 100 : 240) + (row % 5) * 8),
	[bands.blue]: colorBand((_column, row) => 80 + (row % 5) * 8),
};

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
	const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
	const offset = (y * info.width + x) * info.channels;
	return [...data.subarray(offset, offset + 3)];
}

describe('busca de cenas CBERS da coleção L4', () => {
	const bbox: [number, number, number, number] = [-60.15, -12.75, -60.14, -12.74];
	const feature = (id: string, assets: Record<string, { href: string }>, datetime = '2021-07-29T14:00:00Z') => ({
		id,
		properties: { datetime },
		assets,
	});
	const all = { BAND0: { href: bands.pan }, BAND1: { href: bands.blue }, BAND2: { href: bands.green }, BAND3: { href: bands.red } };

	it('guarda as quatro bandas da fusão e descarta cena sem alguma delas ou sem data', async () => {
		const features = [
			feature('completa', all),
			feature('sem-azul', { BAND0: all.BAND0, BAND2: all.BAND2, BAND3: all.BAND3 }),
			{ id: 'sem-data', properties: {}, assets: all },
		];

		const scenes = await searchCbersScenes({
			bbox,
			fromDate: '2021-01-01',
			toDate: '2021-12-31',
			collection: CBERS_L4_COLLECTION,
			safeFetchOptions: fakeCbersFetch({ features }),
		});

		expect(scenes).toEqual([{ id: 'completa', acquiredAt: '2021-07-29', imageHref: bands.pan, l4Bands: bands }]);
	});
});

describe('leitura e fusão da cena L4', () => {
	it('junta o detalhe da pancromática com as cores e devolve a imagem colorida de 2 m', async () => {
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors } });

		const result = await readCbersL4Frame(scene, frame, { safeFetchOptions: fetch });

		expect(result.validPct).toBeGreaterThan(99);
		expect(result.cloudPct).toBe(0);
		// Detalhe de um pixel: colunas vizinhas têm brilhos diferentes
		const dark = await pixel(result.png, 40, 100);
		const light = await pixel(result.png, 41, 100);
		expect(light[0]! + light[1]! + light[2]!).toBeGreaterThan(dark[0]! + dark[1]! + dark[2]!);
		// Tom vindo das cores: avermelhado a oeste, esverdeado a leste
		const west = await pixel(result.png, 40, 100);
		const east = await pixel(result.png, 161, 100);
		expect(west[0]).toBeGreaterThan(west[1]!);
		expect(east[1]).toBeGreaterThan(east[0]!);
	});

	it('cena com nuvem devolve só as cores e nem baixa a pancromática', async () => {
		const white = colorBand(() => 900);
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), [bands.red]: white, [bands.green]: white, [bands.blue]: white } });

		const result = await readCbersL4Frame(scene, frame, { safeFetchOptions: fetch });

		expect(result.cloudPct).toBe(100);
		expect(result.validPct).toBeGreaterThan(99);
		// A pancromática só tem o cabeçalho lido (abertura do arquivo); os dados dela não são pedidos
		const panRequests = fetch.requests.filter((url) => url === bands.pan).length;
		const redRequests = fetch.requests.filter((url) => url === bands.red).length;
		expect(panRequests).toBeLessThan(redRequests);
	});

	it('limiar de nuvem pode ser mudado por quem chama', async () => {
		// 30% da cena é nuvem: passa com limiar de 40% (funde) e não passa com 10% (só cores)
		const partlyCloudy = (cloud: number, clear: number) =>
			colorBand((column, row) => (column < 15 ? cloud : clear + (column % 4) * 25 + (row % 6) * 10));
		const images = {
			[bands.pan]: panBand(),
			[bands.red]: partlyCloudy(900, 90),
			[bands.green]: partlyCloudy(900, 150),
			[bands.blue]: partlyCloudy(900, 60),
		};

		const strict = await readCbersL4Frame(scene, frame, { maxCloudPct: 10, safeFetchOptions: fakeCbersFetch({ imagesByUrl: images }) });
		const relaxed = await readCbersL4Frame(scene, frame, { maxCloudPct: 40, safeFetchOptions: fakeCbersFetch({ imagesByUrl: images }) });

		expect(strict.cloudPct).toBeGreaterThan(25);
		expect(strict.cloudPct).toBeLessThan(35);
		expect(relaxed.cloudPct).toBeCloseTo(strict.cloudPct, 5);
		// Com limiar baixo só as cores são usadas (sem detalhe de um pixel); com limiar alto há fusão
		const gap = async (png: Buffer) => {
			const [a, b] = [await pixel(png, 100, 100), await pixel(png, 101, 100)];
			return Math.abs(a[0]! + a[1]! + a[2]! - (b[0]! + b[1]! + b[2]!));
		};
		expect(await gap(strict.png)).toBeLessThan(15);
		expect(await gap(relaxed.png)).toBeGreaterThan(40);
	});

	it('moldura só em parte dentro da cena deixa o resto cinza e informa o percentual coberto', async () => {
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors } });
		const half = { ...frame, bboxUtm: [811_800, 8_593_600, 812_200, 8_594_000] as [number, number, number, number], widthPx: 100, heightPx: 100 };

		const result = await readCbersL4Frame(scene, half, { safeFetchOptions: fetch });

		expect(result.validPct).toBeGreaterThan(40);
		expect(result.validPct).toBeLessThan(55);
		expect(await pixel(result.png, 5, 50)).toEqual([241, 245, 249]);
	});

	it('cena que não cobre o mínimo pedido vem só com as cores; sem o mínimo, a fusão é feita', async () => {
		const images = { [bands.pan]: panBand(), ...forestColors };
		const half = { ...frame, bboxUtm: [811_800, 8_593_600, 812_200, 8_594_000] as [number, number, number, number], widthPx: 100, heightPx: 100 };

		const skipped = await readCbersL4Frame(scene, half, { minValidPct: 99, safeFetchOptions: fakeCbersFetch({ imagesByUrl: images }) });
		const full = await readCbersL4Frame(scene, half, { safeFetchOptions: fakeCbersFetch({ imagesByUrl: images }) });

		expect(skipped.colorOnly).toBe(true);
		expect(full.colorOnly).toBeUndefined();
		// Só as cores bastam para saber a cobertura: a pancromática nunca aumenta o número de pixels válidos
		expect(skipped.validPct).toBeCloseTo(full.validPct, 0);
		// Fora da cena fica cinza também quando só as cores foram lidas
		expect(await pixel(skipped.png, 5, 50)).toEqual([241, 245, 249]);
	});

	it('moldura fora da cena devolve tudo cinza e zero de cobertura', async () => {
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors } });
		const outside = { ...frame, bboxUtm: [700_000, 8_500_000, 700_400, 8_500_400] as [number, number, number, number], widthPx: 64, heightPx: 64 };

		const result = await readCbersL4Frame(scene, outside, { safeFetchOptions: fetch });

		expect(result.validPct).toBe(0);
		expect(result.cloudPct).toBe(0);
	});

	it('pixel vizinho sem dado zera o pixel todo, sem escurecer a borda', async () => {
		// Faixa de colunas sem dado nas cores (colunas 20 a 22 de 8 m = 160 a 184 m a leste da origem)
		const holey = (value: number) => colorBand((column) => (column >= 20 && column <= 22 ? 0 : value + (column % 3) * 30));
		const fetch = fakeCbersFetch({
			imagesByUrl: { [bands.pan]: panBand(), [bands.red]: holey(200), [bands.green]: holey(150), [bands.blue]: holey(100) },
		});

		const result = await readCbersL4Frame(scene, frame, { safeFetchOptions: fetch });

		expect(result.validPct).toBeLessThan(95);
		expect(await pixel(result.png, 90, 100)).toEqual([241, 245, 249]);
	});

	it('várias leituras ao mesmo tempo passam pelo limitador sem travar', async () => {
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors } });

		const results = await Promise.all(Array.from({ length: 4 }, () => readCbersL4Frame(scene, frame, { safeFetchOptions: fetch })));

		expect(results.every((result) => result.validPct > 99)).toBe(true);
	});

	it('recusa cena sem as bandas da fusão', async () => {
		await expect(readCbersL4Frame({ l4Bands: undefined }, frame)).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});

	it('recusa bandas que não estão na mesma grade', async () => {
		const shifted = buildFakeBandTiff({ ...origin, originX: 812_008, pixelSizeM: 8, width: 50, height: 50, value: () => 200 });
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors, [bands.red]: shifted } });

		await expect(readCbersL4Frame(scene, frame, { safeFetchOptions: fetch })).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});

	it('recusa bandas de resoluções diferentes entre as cores', async () => {
		const coarse = buildFakeBandTiff({ ...origin, pixelSizeM: 16, width: 25, height: 25, value: () => 200 });
		const fetch = fakeCbersFetch({ imagesByUrl: { [bands.pan]: panBand(), ...forestColors, [bands.blue]: coarse } });

		await expect(readCbersL4Frame(scene, frame, { safeFetchOptions: fetch })).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});
});
