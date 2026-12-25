import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
	buildSceneFrame,
	buildWorldFile,
	renderAoiMaskScenePng,
	renderCleanScenePng,
	renderNdviMarkingsScenePng,
	renderNdviMarkingsTransparentPng,
} from '../src/utils/geo/cartography/seriesImages.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

// Raster sintético 100x80 px (10 m) cobrindo E 800000..801000, N 8590000..8590800 (UTM 31980)
async function rgb(): Promise<Buffer> {
	return sharp({ create: { width: 100, height: 80, channels: 3, background: { r: 40, g: 120, b: 40 } } })
		.png()
		.toBuffer();
}
const BBOX: [number, number, number, number] = [800000, 8590000, 801000, 8590800];

describe('imagens avulsas da série', () => {
	it('recorta na AOI + margem alinhado ao pixel de 10 m e amplia', async () => {
		// AOI de 200x200 m no centro: margem = max(150 m, 25% de 200 m) = 150 m → 500x500 m = 50x50 px
		const frame = await buildSceneFrame(await rgb(), BBOX, 31980, 2, [800400, 8590300, 800600, 8590500]);
		expect(frame.crop).toEqual({ left: 25, top: 15, width: 50, height: 50 });
		expect(frame.widthPx).toBe(100);
		expect(frame.heightPx).toBe(100);
		expect(frame.bboxUtm).toEqual([800250, 8590150, 800750, 8590650]);
	});

	it('sem foco usa o raster inteiro e limita o maior lado', async () => {
		const frame = await buildSceneFrame(await rgb(), BBOX, 31980, 1000);
		expect(frame.crop).toEqual({ left: 0, top: 0, width: 100, height: 80 });
		expect(Math.max(frame.widthPx, frame.heightPx)).toBeLessThanOrEqual(4096);
		expect(frame.upscale).toBe(40);
	});

	it('gera cena limpa, máscara da AOI e marcações com o mesmo tamanho; a camada transparente tem alfa', async () => {
		const src = await rgb();
		const frame = await buildSceneFrame(src, BBOX, 31980, 2, [800400, 8590300, 800600, 8590500]);
		const clean = await renderCleanScenePng(src, frame);
		const aoi: [number, number][][] = [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]];
		const mask = await renderAoiMaskScenePng(clean, aoi, frame);
		const marks = await renderNdviMarkingsScenePng(clean, aoi, [{ featureClass: 'deforestation', geomRings4674: aoi }], frame);
		const overlay = await renderNdviMarkingsTransparentPng([{ featureClass: 'deforestation', geomRings4674: aoi }], frame);
		for (const buf of [clean, mask, marks, overlay]) {
			const m = await sharp(buf).metadata();
			expect([m.width, m.height]).toEqual([frame.widthPx, frame.heightPx]);
		}
		expect((await sharp(overlay).metadata()).hasAlpha).toBe(true);
		const { data } = await sharp(overlay).raw().toBuffer({ resolveWithObject: true });
		expect(data[3]).toBe(0); // canto sem feição = totalmente transparente
	});

	it('a marcação é só o contorno: o chão dentro do polígono continua visível', async () => {
		const src = await rgb();
		const frame = await buildSceneFrame(src, BBOX, 31980, 4);
		const toLonLat = (e: number, n: number) => projectCoords('EPSG:31980', 'EPSG:4674', e, n) as [number, number];
		const square = [[toLonLat(800300, 8590200), toLonLat(800700, 8590200), toLonLat(800700, 8590600), toLonLat(800300, 8590600), toLonLat(800300, 8590200)]];
		const features = [{ featureClass: 'deforestation' as const, geomRings4674: square }];

		const marks = await renderNdviMarkingsScenePng(await renderCleanScenePng(src, frame), square, features, frame);
		const layer = await renderNdviMarkingsTransparentPng(features, frame);

		const pixel = async (png: Buffer, x: number, y: number) =>
			[...(await sharp(png).ensureAlpha().extract({ left: x, top: y, width: 1, height: 1 }).raw().toBuffer())];
		const center = [Math.round(frame.widthPx / 2), Math.round(frame.heightPx / 2)] as const;
		expect(await pixel(marks, ...center)).toEqual([40, 120, 40, 255]);
		expect((await pixel(layer, ...center))[3]).toBe(0);
	});

	it('anel com menos de 3 pontos (na AOI ou na feição) não gera desenho', async () => {
		const src = await rgb();
		const frame = await buildSceneFrame(src, BBOX, 31980, 2);
		const clean = await renderCleanScenePng(src, frame);
		const line: [number, number][][] = [[[-60.12, -12.71], [-60.119, -12.71]]];

		const mask = await renderAoiMaskScenePng(clean, line, frame);
		const marks = await renderNdviMarkingsScenePng(clean, line, [{ featureClass: 'deforestation', geomRings4674: line }], frame);

		for (const buf of [mask, marks]) {
			expect((await sharp(buf).metadata()).width).toBe(frame.widthPx);
		}
	});

	it('a borda do lote fica fina mesmo numa imagem pequena de grade muito ampliada', async () => {
		const src = await rgb();
		const frame = { ...(await buildSceneFrame(src, BBOX, 31980, 2)), upscale: 40 };
		const clean = await renderCleanScenePng(src, frame);
		const toLonLat = (e: number, n: number) => projectCoords('EPSG:31980', 'EPSG:4674', e, n) as [number, number];
		const square = [[toLonLat(800400, 8590300), toLonLat(800600, 8590300), toLonLat(800600, 8590500), toLonLat(800400, 8590500), toLonLat(800400, 8590300)]];

		const { data, info } = await sharp(await renderAoiMaskScenePng(clean, square, frame)).removeAlpha().raw().toBuffer({ resolveWithObject: true });

		let yellow = 0;
		for (let i = 0; i < data.length; i += info.channels) {
			if (data[i]! > 200 && data[i + 1]! > 150 && data[i + 2]! < 90) yellow++;
		}
		// O perímetro de 40 x 40 px tem 160 px: uma borda fina pinta pouco mais que isso
		expect(yellow).toBeGreaterThan(50);
		expect(yellow).toBeLessThan(500);
	});

	it('largura mínima pedida amplia mais que o fator básico', async () => {
		const frame = await buildSceneFrame(await rgb(), BBOX, 31980, 2, [800400, 8590300, 800600, 8590500], 0.25, 150, 400);

		expect(Math.max(frame.widthPx, frame.heightPx)).toBeGreaterThanOrEqual(400);
		expect(frame.upscale).toBeGreaterThan(2);
	});

	it('world file georreferencia o canto superior esquerdo (centro do pixel)', async () => {
		const frame = await buildSceneFrame(await rgb(), BBOX, 31980, 2);
		const lines = buildWorldFile(frame).trim().split('\n').map(Number);
		expect(lines).toEqual([5, 0, 0, -5, 800002.5, 8590797.5]);
	});
});
