import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
	composeCloudHatchOverlayDataUri,
	composePrintFramePngDataUri,
} from '../src/utils/geo/cartography/rasterFrameComposer.js';

// Grade de 0 a 100 m nos dois eixos; o mapa pode ter outra moldura
type Bbox = [number, number, number, number];
const GRID: Bbox = [0, 0, 100, 100];

async function solidPng(width: number, height: number, rgba: [number, number, number, number]): Promise<Buffer> {
	return sharp({ create: { width, height, channels: 4, background: { r: rgba[0], g: rgba[1], b: rgba[2], alpha: rgba[3] / 255 } } })
		.png()
		.toBuffer();
}

async function decode(dataUri: string) {
	const base64 = dataUri.replace('data:image/png;base64,', '');
	const { data, info } = await sharp(Buffer.from(base64, 'base64')).raw().toBuffer({ resolveWithObject: true });
	return { data, info };
}

// Cor do pixel (x, y) de uma imagem decodificada
const pixel = (image: Awaited<ReturnType<typeof decode>>, x: number, y: number) => {
	const offset = (y * image.info.width + x) * image.info.channels;
	return [...image.data.slice(offset, offset + 3)];
};

describe('quadro de impressão do raster', () => {
	const compose = async (mapBbox: Bbox, gridBbox: Bbox = GRID) =>
		decode(
			await composePrintFramePngDataUri({
				sourcePngBuffer: await solidPng(10, 10, [200, 20, 20, 255]),
				gridBboxUtm: gridBbox,
				mapBboxUtm: mapBbox,
				targetWidthPx: 40,
				targetHeightPx: 40,
			}),
		);

	it('mapa igual à grade: a imagem ocupa o quadro inteiro', async () => {
		const image = await compose(GRID);

		expect([image.info.width, image.info.height]).toEqual([40, 40]);
		expect(pixel(image, 20, 20)).toEqual([200, 20, 20]);
	});

	it('mapa maior que a grade: a imagem fica no meio e a borda tem a cor de fundo', async () => {
		const image = await compose([-100, -100, 200, 200]);

		expect(pixel(image, 20, 20)).toEqual([200, 20, 20]);
		expect(pixel(image, 1, 1)).toEqual([241, 245, 249]);
	});

	it('mapa que mostra só parte da grade recorta a imagem', async () => {
		const image = await compose([50, 50, 150, 150]);

		expect(pixel(image, 5, 35)).toEqual([200, 20, 20]);
		expect(pixel(image, 35, 5)).toEqual([241, 245, 249]);
	});

	it('mapa que começa antes da grade e a corta nas bordas também funciona', async () => {
		const image = await compose([-50, -50, 50, 50]);

		expect(pixel(image, 35, 5)).toEqual([200, 20, 20]);
	});

	it('moldura sem área ou mapa fora da grade devolvem o quadro só com o fundo', async () => {
		const noArea = await compose(GRID, [0, 0, 0, 100]);
		const away = await compose([500, 500, 600, 600]);
		// Só uma fatia mínima da grade aparece, e ela cai para fora do quadro depois do arredondamento
		const sliver = await compose(GRID, [99.99, 0, 199.99, 100]);

		expect(pixel(noArea, 20, 20)).toEqual([241, 245, 249]);
		expect(pixel(away, 20, 20)).toEqual([241, 245, 249]);
		expect(pixel(sliver, 39, 20)).toEqual([241, 245, 249]);
	});
});

describe('hachura de nuvem sobre o mapa', () => {
	// Máscara 10x10: metade esquerda cinza de nuvem (158), metade direita vermelha de desmatamento
	async function maskPng(cloudColumns: number): Promise<Buffer> {
		const rgba = Buffer.alloc(10 * 10 * 4);
		for (let r = 0; r < 10; r++) {
			for (let c = 0; c < 10; c++) {
				const offset = (r * 10 + c) * 4;
				const isCloud = c < cloudColumns;
				rgba.set(isCloud ? [158, 158, 158, 95] : [229, 57, 53, 165], offset);
			}
		}
		return sharp(rgba, { raw: { width: 10, height: 10, channels: 4 } }).png().toBuffer();
	}

	const hatch = async (mask: Buffer, mapBbox: Bbox = GRID, opacityScale?: number) =>
		composeCloudHatchOverlayDataUri({ deltaMaskPngBuffer: mask, gridBboxUtm: GRID, mapBboxUtm: mapBbox, targetWidthPx: 40, targetHeightPx: 40, opacityScale });

	it('sem pixel de nuvem não há camada', async () => {
		expect(await hatch(await maskPng(0))).toBeNull();
	});

	it('desenha só onde há nuvem e a opacidade pode ser reduzida', async () => {
		const normal = await decode((await hatch(await maskPng(5)))!);
		const faint = await decode((await hatch(await maskPng(5), GRID, 0.1))!);
		const alphaAt = (image: typeof normal, x: number) => image.data[(20 * image.info.width + x) * 4 + 3]!;

		expect(alphaAt(normal, 5)).toBeGreaterThan(0);
		expect(alphaAt(normal, 35)).toBe(0);
		expect(alphaAt(faint, 5)).toBeLessThanOrEqual(alphaAt(normal, 5));
		expect(alphaAt(faint, 5)).toBeGreaterThanOrEqual(10);
	});

	it('mapa fora da grade não gera camada', async () => {
		expect(await hatch(await maskPng(5), [500, 500, 600, 600])).toBeNull();
	});
});

describe('compressão do PNG intermediário', () => {
	const compose = async (compressionLevel?: number) =>
		composePrintFramePngDataUri({
			sourcePngBuffer: await solidPng(10, 10, [200, 20, 20, 255]),
			gridBboxUtm: GRID,
			mapBboxUtm: GRID,
			targetWidthPx: 40,
			targetHeightPx: 40,
			...(compressionLevel === undefined ? {} : { compressionLevel }),
		});

	it('comprimir menos não muda um pixel: só o tamanho do arquivo', async () => {
		const padrao = await decode(await compose());
		const rapido = await decode(await compose(1));

		expect(rapido.data.equals(padrao.data)).toBe(true);
	});

	it('o nível pedido também vale quando o quadro fica fora da imagem (só o fundo)', async () => {
		const empty = await composePrintFramePngDataUri({
			sourcePngBuffer: await solidPng(10, 10, [200, 20, 20, 255]),
			gridBboxUtm: GRID,
			mapBboxUtm: [500, 500, 600, 600],
			targetWidthPx: 16,
			targetHeightPx: 16,
			compressionLevel: 1,
		});
		const image = await decode(empty);

		expect(pixel(image, 8, 8)).toEqual([241, 245, 249]);
	});
});
