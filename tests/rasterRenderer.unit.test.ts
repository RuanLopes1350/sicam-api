import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { CanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { PIXEL_CLASS } from '../src/utils/geo/core/ndviClassifier.js';
import {
	applyNativeLuminanceMtfSharpen,
	computePairedCleanStretchBounds,
	progressiveResizeToPng,
	renderCanonicalEvidenceRasters,
	upscaleEvidencePngProgressively,
} from '../src/utils/geo/core/rasterRenderer.js';

// Códigos da banda SCL usados nos testes
const SCL_CLEAN = 4;
const SCL_CLOUD = 9;
const SCL_NODATA = 0;

const FALLBACK: [number, number] = [0.01, 0.22];

function filled<T extends Float32Array | Uint8Array>(array: T, value: number): T {
	array.fill(value);
	return array;
}

describe('esticamento de contraste (P2-P98) só com pixels limpos', () => {
	it('poucos pixels limpos usam o limite padrão', () => {
		const band = filled(new Float32Array(10), 0.1);
		const scl = filled(new Uint8Array(10), SCL_CLEAN);

		const result = computePairedCleanStretchBounds(band, scl, band, scl, FALLBACK);

		expect(result).toEqual({ p2: 0.01, p98: 0.22, cleanSampleCount: 20, usedFallback: true });
	});

	it('ignora nuvem, sem dado e valores que não são número', () => {
		const band = Float32Array.from([0.1, 0.1, Number.NaN, Number.POSITIVE_INFINITY]);
		const scl = Uint8Array.from([SCL_CLOUD, SCL_NODATA, SCL_CLEAN, SCL_CLEAN]);

		const result = computePairedCleanStretchBounds(band, scl, new Float32Array(0), new Uint8Array(0), FALLBACK);

		expect(result.cleanSampleCount).toBe(0);
		expect(result.usedFallback).toBe(true);
	});

	it('valores todos iguais não dão faixa útil e voltam ao limite padrão', () => {
		const band = filled(new Float32Array(100), 0.12);
		const scl = filled(new Uint8Array(100), SCL_CLEAN);

		expect(computePairedCleanStretchBounds(band, scl, band, scl, FALLBACK)).toMatchObject({ usedFallback: true });
	});

	it('acha os percentis 2 e 98, limitando valores fora de 0 a 1', () => {
		const band = new Float32Array(200);
		for (let i = 0; i < band.length; i++) band[i] = i / 199;
		band[0] = -0.5;
		band[199] = 2;
		const scl = filled(new Uint8Array(200), SCL_CLEAN);

		const result = computePairedCleanStretchBounds(band, scl, band, scl, FALLBACK);

		expect(result.usedFallback).toBe(false);
		expect(result.p2).toBeGreaterThanOrEqual(0);
		expect(result.p98).toBeLessThanOrEqual(1);
		expect(result.p98).toBeGreaterThan(0.9);
	});
});

describe('realce de nitidez na luminância', () => {
	// Imagem RGBA de largura x altura, toda com a mesma cor e alfa
	function solid(width: number, height: number, rgb: [number, number, number], alpha = 255): Uint8Array {
		const rgba = new Uint8Array(width * height * 4);
		for (let i = 0; i < width * height; i++) rgba.set([...rgb, alpha], i * 4);
		return rgba;
	}

	it('devolve a mesma imagem quando é pequena demais, tem tamanho errado ou força zero', () => {
		const tiny = solid(2, 2, [100, 100, 100]);
		expect(applyNativeLuminanceMtfSharpen(tiny, 2, 2)).toBe(tiny);

		const wrongLength = solid(3, 3, [100, 100, 100]);
		expect(applyNativeLuminanceMtfSharpen(wrongLength, 4, 3)).toBe(wrongLength);

		const noStrength = solid(3, 3, [100, 100, 100]);
		expect(applyNativeLuminanceMtfSharpen(noStrength, 3, 3, 0)).toBe(noStrength);
	});

	it('aumenta o contraste de um ponto claro e preserva pixels sem dado', () => {
		const rgba = solid(5, 5, [100, 100, 100]);
		rgba.set([200, 200, 200, 255], (2 * 5 + 2) * 4);
		rgba.set([0, 0, 0, 0], 0);

		const out = applyNativeLuminanceMtfSharpen(rgba, 5, 5);

		expect(out[(2 * 5 + 2) * 4]).toBeGreaterThan(200);
		expect([...out.slice(0, 4)]).toEqual([0, 0, 0, 0]);
		expect(rgba[(2 * 5 + 2) * 4]).toBe(200);
	});

	it('pixel preto usa soma em vez de proporção e pixel isolado fica como está', () => {
		const dark = solid(3, 3, [60, 60, 60]);
		dark.set([0, 0, 0, 255], (1 * 3 + 1) * 4);
		expect(applyNativeLuminanceMtfSharpen(dark, 3, 3)[(1 * 3 + 1) * 4]).toBe(0);

		const isolated = solid(3, 3, [0, 0, 0], 0);
		isolated.set([90, 90, 90, 255], (1 * 3 + 1) * 4);
		expect([...applyNativeLuminanceMtfSharpen(isolated, 3, 3).slice(16, 20)]).toEqual([90, 90, 90, 255]);
	});
});

describe('ampliação de PNG', () => {
	async function png(width: number, height: number): Promise<Buffer> {
		return sharp({ create: { width, height, channels: 4, background: { r: 10, g: 120, b: 30, alpha: 1 } } })
			.png()
			.toBuffer();
	}

	async function sizeOf(buffer: Buffer): Promise<[number | undefined, number | undefined]> {
		const meta = await sharp(buffer).metadata();
		return [meta.width, meta.height];
	}

	it('fator 1 devolve o mesmo arquivo', async () => {
		const original = await png(4, 4);

		expect(await upscaleEvidencePngProgressively(original, 1)).toBe(original);
		expect(await upscaleEvidencePngProgressively(original, 0.2)).toBe(original);
	});

	it('amplia imagem normal por etapas (limita o fator em 4) e máscara com vizinho mais próximo', async () => {
		const original = await png(4, 3);

		expect(await sizeOf(await upscaleEvidencePngProgressively(original, 3))).toEqual([12, 9]);
		expect(await sizeOf(await upscaleEvidencePngProgressively(original, 9))).toEqual([16, 12]);
		expect(await sizeOf(await upscaleEvidencePngProgressively(original, 2, true))).toEqual([8, 6]);
	});

	it('ajuste pequeno (até 15%) é feito de uma vez só', async () => {
		const original = await png(20, 20);

		const resized = await progressiveResizeToPng({
			pipeline: sharp(original),
			srcWidthPx: 20,
			srcHeightPx: 20,
			dstWidthPx: 22,
			dstHeightPx: 22,
		});

		expect(await sizeOf(resized)).toEqual([22, 22]);
	});

	it('mudar só uma das medidas e reduzir a outra também chega ao tamanho pedido', async () => {
		const original = await png(8, 8);

		const resized = await progressiveResizeToPng({
			pipeline: sharp(original),
			srcWidthPx: 8,
			srcHeightPx: 8,
			dstWidthPx: 8,
			dstHeightPx: 40,
			compressionLevel: 3,
		});
		const shrunkWidth = await progressiveResizeToPng({
			pipeline: sharp(original),
			srcWidthPx: 8,
			srcHeightPx: 8,
			dstWidthPx: 4,
			dstHeightPx: 30,
		});

		const widerOnly = await progressiveResizeToPng({
			pipeline: sharp(original),
			srcWidthPx: 8,
			srcHeightPx: 8,
			dstWidthPx: 40,
			dstHeightPx: 8,
		});

		expect(await sizeOf(widerOnly)).toEqual([40, 8]);
		expect(await sizeOf(resized)).toEqual([8, 40]);
		expect(await sizeOf(shrunkWidth)).toEqual([4, 30]);
	});
});

describe('rasters de evidência', () => {
	const grid = { width: 6, height: 5, pixelCount: 30, bounds4674: [-63, -12, -62.99, -11.99] } as unknown as CanonicalGrid;

	function scene(reflectance: number) {
		const band = () => filled(new Float32Array(30), reflectance);
		return { blue: band(), green: band(), red: band(), nir: band(), scl: filled(new Uint8Array(30), SCL_CLEAN) };
	}

	it('recusa buffers com tamanho diferente da grade', async () => {
		const wrong = { ...scene(0.1), nir: new Float32Array(3) };

		await expect(
			renderCanonicalEvidenceRasters({ grid, t0: wrong, t1: scene(0.1), filteredClassMap: new Uint8Array(30) }),
		).rejects.toMatchObject({ errorCode: 'ERR_INTERNAL_SERVER_ERROR' });
	});

	it('gera os 5 PNGs, com pixel sem dado transparente e a máscara com as cores das classes', async () => {
		const t0 = scene(0.1);
		t0.scl[0] = SCL_NODATA;
		t0.red[1] = Number.NaN;
		const classMap = new Uint8Array(30);
		classMap[0] = PIXEL_CLASS.DEFORESTATION;
		classMap[1] = PIXEL_CLASS.DEGRADATION;
		classMap[2] = PIXEL_CLASS.REGROWTH;
		classMap[3] = PIXEL_CLASS.CLOUD_OBSTRUCTED;

		const { rasters, stretchAudit } = await renderCanonicalEvidenceRasters({ grid, t0, t1: scene(0.1), filteredClassMap: classMap });

		expect(Object.keys(rasters).sort()).toEqual(['delta_ndvi_mask', 't0_false_color', 't0_rgb', 't1_false_color', 't1_rgb']);
		expect(rasters.t0_rgb).toMatchObject({ mimeType: 'image/png', widthPx: 6, heightPx: 5 });
		expect(rasters.t0_rgb.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(stretchAudit.nir.usedFallback).toBe(true);

		const { data } = await sharp(rasters.t0_rgb.buffer).raw().toBuffer({ resolveWithObject: true });
		expect(data[3]).toBe(0);
		expect(data[7]).toBe(0);

		const mask = await sharp(rasters.delta_ndvi_mask.buffer).ensureAlpha().raw().toBuffer();
		expect([...mask.slice(0, 4)]).toEqual([229, 57, 53, 165]);
		expect([...mask.slice(4, 8)]).toEqual([251, 140, 0, 150]);
		expect([...mask.slice(8, 12)]).toEqual([0, 230, 118, 150]);
		expect([...mask.slice(12, 16)]).toEqual([158, 158, 158, 95]);
		expect([...mask.slice(16, 20)]).toEqual([0, 0, 0, 0]);
	});

	it('com variação real de reflectância usa os percentis medidos', async () => {
		const varied = scene(0.1);
		for (let i = 0; i < 30; i++) {
			varied.blue[i] = 0.02 + i * 0.004;
			varied.green[i] = 0.04 + i * 0.006;
			varied.red[i] = 0.03 + i * 0.005;
			varied.nir[i] = 0.2 + i * 0.01;
		}

		const { stretchAudit } = await renderCanonicalEvidenceRasters({
			grid,
			t0: varied,
			t1: varied,
			filteredClassMap: new Uint8Array(30),
		});

		expect(stretchAudit.nir.usedFallback).toBe(false);
		expect(stretchAudit.red.p98).toBeGreaterThan(stretchAudit.red.p2);
	});
});
