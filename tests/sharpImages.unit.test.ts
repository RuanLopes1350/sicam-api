import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { cropSharpImage, cropSharpImageToFrame, sharpImageJpeg, type SharpYearImage, unionBbox } from '../src/service/seriesPackage/sharpImages.js';

// Imagem de 200 x 200 pixels de 2 m (400 m de lado): metade oeste vermelha e metade leste azul
async function image(): Promise<SharpYearImage> {
	const raw = Buffer.alloc(200 * 200 * 3);
	for (let row = 0; row < 200; row++) {
		for (let column = 0; column < 200; column++) {
			raw.set(column < 100 ? [220, 10, 10] : [10, 10, 220], (row * 200 + column) * 3);
		}
	}
	const png = await sharp(raw, { raw: { width: 200, height: 200, channels: 3 } }).png().toBuffer();
	return { png, bboxUtm: [812_000, 8_593_600, 812_400, 8_594_000], widthPx: 200, heightPx: 200, sensor: 'CBERS-4A/WPM 2 m (INPE)', acquiredAt: '2024-07-10', sceneId: 'cena', cloudPct: 0 };
}

async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
	const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
	const offset = (y * info.width + x) * info.channels;
	return [...data.subarray(offset, offset + 3)];
}

describe('recorte da imagem de 2 m', () => {
	it('recorta a parte pedida mantendo o tamanho do pixel', async () => {
		// Metade leste da imagem: 200 m de largura a 2 m por pixel = 100 pixels
		const cropped = await cropSharpImage(await image(), [812_200, 8_593_600, 812_400, 8_594_000]);

		expect(cropped).toMatchObject({ widthPx: 100, heightPx: 200 });
		const [red, , blue] = await pixel(cropped.png, 50, 100);
		expect(blue).toBeGreaterThan(red!);
	});

	it('aceita um tamanho de saída próprio', async () => {
		const cropped = await cropSharpImage(await image(), [812_000, 8_593_600, 812_200, 8_593_800], { widthPx: 40, heightPx: 30 });

		expect(cropped).toMatchObject({ widthPx: 40, heightPx: 30 });
		expect((await pixel(cropped.png, 20, 15))[0]).toBeGreaterThan(150);
	});

	it('o que fica fora da imagem sai cinza claro', async () => {
		const cropped = await cropSharpImage(await image(), [811_800, 8_593_600, 812_200, 8_594_000]);

		expect(await pixel(cropped.png, 5, 100)).toEqual([241, 245, 249]);
	});

	it('moldura minúscula ainda gera pelo menos um pixel', async () => {
		const cropped = await cropSharpImage(await image(), [812_100, 8_593_700, 812_100.5, 8_593_700.5]);

		expect(cropped.widthPx).toBe(1);
		expect(cropped.heightPx).toBe(1);
	});
});

describe('imagem de 2 m na moldura das demais imagens do ano', () => {
	const east: [number, number, number, number] = [812_200, 8_593_600, 812_400, 8_594_000];

	it('lote pequeno: é ampliada até o tamanho da moldura, sem sair como miniatura', async () => {
		const cropped = await cropSharpImageToFrame(await image(), { bboxUtm: east, widthPx: 800, heightPx: 1600 });

		expect(cropped).toMatchObject({ widthPx: 800, heightPx: 1600 });
		expect(await sharp(cropped.png).metadata()).toMatchObject({ width: 800, height: 1600 });
		const [red, , blue] = await pixel(cropped.png, 400, 800);
		expect(blue).toBeGreaterThan(red!);
	});

	it('moldura com menos pixels que a foto: a imagem não é reduzida', async () => {
		const cropped = await cropSharpImageToFrame(await image(), { bboxUtm: east, widthPx: 20, heightPx: 40 });

		expect(cropped).toMatchObject({ widthPx: 100, heightPx: 200 });
	});
});

describe('JPEG do recorte na moldura', () => {
	const frame = { bboxUtm: [812_000, 8_593_600, 812_400, 8_594_000] as [number, number, number, number], widthPx: 800, heightPx: 800 };

	it('reaproveita o arquivo do ano quando ele já tem o tamanho da moldura', async () => {
		const yearJpeg = { jpeg: Buffer.from('arquivo do ano'), widthPx: 800, heightPx: 800 };

		expect(await sharpImageJpeg({ ...(await image()), yearJpeg }, frame)).toBe(yearJpeg);
	});

	it('com outro tamanho, ou sem arquivo do ano, faz o recorte', async () => {
		const yearJpeg = { jpeg: Buffer.from('arquivo do ano'), widthPx: 800, heightPx: 400 };

		for (const source of [await image(), { ...(await image()), yearJpeg }]) {
			const result = await sharpImageJpeg(source, frame);
			expect(result).toMatchObject({ widthPx: 800, heightPx: 800 });
			expect(await sharp(result.jpeg).metadata()).toMatchObject({ format: 'jpeg', width: 800, height: 800 });
		}
	});
});

describe('moldura que cobre duas', () => {
	it('é a menor caixa que contém as duas', () => {
		expect(unionBbox([0, 0, 10, 10], [5, -5, 20, 8])).toEqual([0, -5, 20, 10]);
	});
});
