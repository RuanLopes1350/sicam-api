import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { createFileCollector } from '../src/service/seriesPackage/packageFiles.js';
import { addComparisonMarkings } from '../src/service/seriesPackage/sceneImages.js';
import { buildSceneFrame, buildWorldFile } from '../src/utils/geo/cartography/seriesImages.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

const BBOX: [number, number, number, number] = [800000, 8590000, 801000, 8590800];
const solid = (width: number, height: number, r: number) => sharp({ create: { width, height, channels: 3, background: { r, g: 100, b: 100 } } });
const toLonLat = (e: number, n: number) => projectCoords('EPSG:31980', 'EPSG:4674', e, n) as [number, number];
const ring = [toLonLat(800300, 8590200), toLonLat(800700, 8590200), toLonLat(800700, 8590600), toLonLat(800300, 8590600), toLonLat(800300, 8590200)];

// Cena de 10 m vermelho 40; imagem de 2 m vermelho 200, para saber qual foi usada de fundo
async function markingsWith(sharpYear: 'igual' | 'maior' | 'sem') {
	const frame = await buildSceneFrame(await solid(100, 80, 40).png().toBuffer(), BBOX, 31980, 4);
	const size = sharpYear === 'maior' ? { widthPx: frame.widthPx * 2, heightPx: frame.heightPx * 2 } : frame;
	const png = await solid(size.widthPx, size.heightPx, 200).png().toBuffer();
	const image = { png, bboxUtm: frame.bboxUtm, widthPx: size.widthPx, heightPx: size.heightPx, sensor: 'CBERS', acquiredAt: '2023-07-12', sceneId: 'c', cloudPct: 0 };
	const files = createFileCollector();
	const data = {
		comparisons: [{ from: { year: 2022 }, to: { year: 2023 }, bundle: { activeFeatures: [{ featureClass: 'deforestation', geomGeoJson: { coordinates: [ring] } }] } }],
	};
	const images = {
		frame,
		worldFile: buildWorldFile(frame),
		aoiRings: [ring],
		cleanByYear: new Map([[2023, await solid(frame.widthPx, frame.heightPx, 40).png().toBuffer()]]),
		sharpByYear: new Map(sharpYear === 'sem' ? [] : [[2023, image]]),
	};

	await addComparisonMarkings(data as never, images as never, files);

	const get = (name: string) => files.files.find((file) => file.path === `comparacoes/2022-2023/2022-2023_marcacoes_ndvi${name}`)!.buffer;
	const png2023 = get('.png');
	const meta = await sharp(png2023).metadata();
	const [red] = await sharp(png2023).extract({ left: 2, top: 2, width: 1, height: 1 }).raw().toBuffer();
	return { frame, red, meta, worldFile: get('.pgw').toString() };
}

describe('marcações da comparação no pacote', () => {
	it('usa a imagem de 2 m do ano final como fundo, na mesma moldura', async () => {
		const result = await markingsWith('igual');

		expect(result.red).toBeGreaterThan(180);
		expect([result.meta.width, result.meta.height]).toEqual([result.frame.widthPx, result.frame.heightPx]);
		expect(result.worldFile).toBe(buildWorldFile(result.frame));
	});

	it('imagem de 2 m com mais pixels que a moldura mantém o tamanho e ganha um world file próprio', async () => {
		const result = await markingsWith('maior');

		expect([result.meta.width, result.meta.height]).toEqual([result.frame.widthPx * 2, result.frame.heightPx * 2]);
		expect(Number(result.worldFile.split('\n')[0])).toBeCloseTo(Number(buildWorldFile(result.frame).split('\n')[0]) / 2, 6);
	});

	it('sem imagem de 2 m o fundo é a cena de 10 m do cálculo', async () => {
		const result = await markingsWith('sem');

		expect(result.red).toBe(40);
		expect(result.worldFile).toBe(buildWorldFile(result.frame));
	});
});
