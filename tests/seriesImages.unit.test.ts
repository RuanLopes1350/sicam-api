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
