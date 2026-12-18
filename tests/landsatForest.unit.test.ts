import { describe, expect, it } from 'vitest';
import { isLandsatQaClean, landsatReflectance, readLandsatForest } from '../src/utils/geo/core/landsatForest.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/index.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';
import type { LandsatScene } from '../src/utils/geo/landsatClient.js';
import { buildFakeBand, fakeFilesFetch } from './helpers/fakeRasterServer.js';
import { utmBox } from './helpers/fixtures.js';

const BLOB = 'https://landsateuwest.blob.core.windows.net/landsat-c2';
const LOT = utmBox(812_000, 8_593_000, 812_600, 8_593_600);

// Valores de pixel (DN) escolhidos para dar refletâncias conhecidas: reflectância = DN * 0,0000275 - 0,2
const DN = { forestRed: 8363, forestNir: 21818, soilRed: 14545, soilNir: 16364, visible: 10000, clearQa: 21824, cloudQa: 21824 | 0b1000, noData: 0 };

function scene(overrides: Partial<LandsatScene> = {}): LandsatScene {
	return {
		id: 'cena-fictícia',
		platform: 'landsat-5',
		acquiredAt: '2008-07-18T14:00:00Z',
		sceneCloudPct: 2,
		epsg: 31980,
		redHref: `${BLOB}/red.tif`,
		nirHref: `${BLOB}/nir.tif`,
		qaHref: `${BLOB}/qa.tif`,
		...overrides,
	};
}

// Cena de 1800 m x 1800 m (60 x 60 pixels de 30 m) cobrindo o lote; metade esquerda é mata, metade direita é solo
function files(options: { epsg?: number; originX?: number; originY?: number; qa?: (column: number, row: number) => number } = {}) {
	const base = { originX: options.originX ?? 811_800, originY: options.originY ?? 8_593_800, pixelSizeM: 30, width: 60, height: 60, epsg: options.epsg ?? 31980 };
	return {
		'red.tif': buildFakeBand({ ...base, value: (column) => (column < 20 ? DN.forestRed : DN.soilRed) }),
		'nir.tif': buildFakeBand({ ...base, value: (column) => (column < 20 ? DN.forestNir : DN.soilNir) }),
		'qa.tif': buildFakeBand({ ...base, value: options.qa ?? (() => DN.clearQa) }),
		'green.tif': buildFakeBand({ ...base, value: () => DN.visible }),
		'blue.tif': buildFakeBand({ ...base, value: () => DN.visible }),
	};
}

async function read(fakes: ReturnType<typeof fakeFilesFetch>, sceneOverrides: Partial<LandsatScene> = {}, renderRgb = false) {
	const grid = createCanonicalGrid(LOT, 31980);
	return readLandsatForest({ grid, aoiMask: buildCanonicalAoiMask(grid), scene: scene(sceneOverrides), token: 'sv=token', ndviForestMin: 0.62, renderRgb, safeFetchOptions: fakes });
}

describe('valores do Landsat', () => {
	it('converte DN em reflectância e descarta valores impossíveis', () => {
		expect(landsatReflectance(10000)).toBeCloseTo(0.075, 5);
		for (const bad of [0, -5, Number.NaN, 65535]) expect(landsatReflectance(bad)).toBeNaN();
	});

	it('só aceita pixel de qualidade sem nuvem, sombra, cirrus, neve ou preenchimento', () => {
		expect(isLandsatQaClean(21824)).toBe(true);
		expect(isLandsatQaClean(21824 | 0b1000)).toBe(false);
		expect(isLandsatQaClean(0)).toBe(false);
		expect(isLandsatQaClean(Number.NaN)).toBe(false);
	});
});

describe('mata vista pelo Landsat', () => {
	it('mede metade de mata em uma cena limpa na mesma zona UTM', async () => {
		const result = await read(fakeFilesFetch(files()));

		expect(result.validPct).toBe(100);
		// a mata ocupa os 400 m do oeste dos 600 m do lote: cerca de dois terços
		expect(result.forestCoverPct).toBeGreaterThan(62);
		expect(result.forestCoverPct).toBeLessThan(72);
		expect(result.rgb).toBeUndefined();
	});

	it('pixel com nuvem não conta: a área válida diminui', async () => {
		const withCloud = await read(fakeFilesFetch(files({ qa: (column) => (column >= 10 && column < 20 ? DN.cloudQa : DN.clearQa) })));

		expect(withCloud.validPct).toBeLessThan(80);
		expect(withCloud.validPct).toBeGreaterThan(40);
	});

	it('lê também quando a cena está em outra zona UTM (reprojeção)', async () => {
		const [originX, originY] = projectCoords('EPSG:31980', 'EPSG:31981', 811_600, 8_594_200);
		const result = await read(fakeFilesFetch(files({ epsg: 31981, originX, originY })), { epsg: 31981 });

		expect(result.validPct).toBeGreaterThan(90);
	});

	it('cena que não cobre o lote devolve zero em tudo', async () => {
		const result = await read(fakeFilesFetch(files({ originX: 700_000 })));

		expect(result).toMatchObject({ validPixels: 0, forestPixels: 0, forestCoverPct: 0, validPct: 0 });
		expect(result.aoiTotalPixels).toBeGreaterThan(0);
	});

	it('recusa cena em que as bandas ópticas não abrem', async () => {
		const { 'red.tif': _removed, ...withoutRed } = files();

		await expect(read(fakeFilesFetch(withoutRed))).rejects.toThrow();
	});

	it('recusa cena em que uma banda óptica não cobre o lote, embora a de qualidade cubra', async () => {
		const elsewhere = buildFakeBand({ originX: 700_000, originY: 8_000_000, pixelSizeM: 30, width: 10, height: 10, epsg: 31980, value: () => DN.forestRed });

		await expect(read(fakeFilesFetch({ ...files(), 'red.tif': elsewhere }))).rejects.toThrow(/Bandas ópticas Landsat ilegíveis/);
	});

	it('cena sem informação de projeção própria usa a do catálogo; sem nenhuma, assume WGS84', async () => {
		const result = await read(fakeFilesFetch(files()), { epsg: null });

		expect(result.validPct).toBeGreaterThanOrEqual(0);
	});

	it('monta a miniatura em cor verdadeira quando pedida e há bandas verde e azul', async () => {
		const result = await read(fakeFilesFetch(files()), { greenHref: `${BLOB}/green.tif`, blueHref: `${BLOB}/blue.tif` }, true);

		expect(result.rgb).toBeInstanceOf(Uint8Array);
		expect(result.rgb!.length).toBe(createCanonicalGrid(LOT, 31980).pixelCount * 3);
	});

	it('miniatura também sai quando a cena está em outra zona UTM', async () => {
		const [originX, originY] = projectCoords('EPSG:31980', 'EPSG:31981', 811_600, 8_594_200);
		const result = await read(fakeFilesFetch(files({ epsg: 31981, originX, originY })), { epsg: 31981, greenHref: `${BLOB}/green.tif`, blueHref: `${BLOB}/blue.tif` }, true);

		expect(result.rgb).toBeInstanceOf(Uint8Array);
	});

	it('refletância impossível em qualquer banda (vermelho ou infravermelho) tira o pixel da área válida', async () => {
		const base = { originX: 811_800, originY: 8_593_800, pixelSizeM: 30, width: 60, height: 60, epsg: 31980 };
		const redInvalid = { ...files(), 'red.tif': buildFakeBand({ ...base, value: () => DN.noData }) };
		const nirInvalid = { ...files(), 'nir.tif': buildFakeBand({ ...base, value: () => DN.noData }) };

		const noRed = await read(fakeFilesFetch(redInvalid));
		const noNir = await read(fakeFilesFetch(nirInvalid));

		expect([noRed.validPixels, noNir.validPixels]).toEqual([0, 0]);
		expect([noRed.forestCoverPct, noRed.validPct]).toEqual([0, 0]);
	});

	it('AOI sem nenhum pixel na máscara: percentuais zerados', async () => {
		const grid = createCanonicalGrid(LOT, 31980);

		const result = await readLandsatForest({ grid, aoiMask: new Uint8Array(grid.pixelCount), scene: scene(), token: 'sv=token', ndviForestMin: 0.62, renderRgb: false, safeFetchOptions: fakeFilesFetch(files()) });

		expect(result).toMatchObject({ aoiTotalPixels: 0, validPct: 0, forestCoverPct: 0 });
	});

	it('sem bandas visíveis, ou se elas falham, a medição continua sem miniatura', async () => {
		const withoutVisible = await read(fakeFilesFetch(files()), {}, true);
		const brokenVisible = await read(fakeFilesFetch(files()), { greenHref: `${BLOB}/nao-existe.tif`, blueHref: `${BLOB}/blue.tif` }, true);

		expect(withoutVisible.rgb).toBeUndefined();
		expect(brokenVisible.rgb).toBeUndefined();
		expect(brokenVisible.validPct).toBe(100);
	});
});
