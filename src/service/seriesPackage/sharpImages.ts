// Imagem nítida de um ano (CBERS-4A de 2 m, pronta ou fundida pelo SICAM, ou Esri Wayback quando não há CBERS) usada no quadro temporal e nas pranchas.
// A imagem é baixada uma vez numa moldura que cobre o quadro temporal e a prancha; cada uso recorta a sua parte.
import { composePrintFramePngDataUri } from '../../utils/geo/cartography/rasterFrameComposer.js';
import { toJpegBuffer } from '../seriesPackageFormat.js';
import type { Bbox } from './packageTypes.js';

// Rótulo de fonte das imagens do Esri Wayback (a primeira palavra vai para a legenda dos quadros)
export const WAYBACK_SOURCE_LABEL = 'Wayback (Esri World Imagery)';

export interface SharpYearImage {
	png: Buffer;
	// Moldura que a imagem cobre, em UTM
	bboxUtm: Bbox;
	widthPx: number;
	heightPx: number;
	sensor: string;
	// aaaa-mm-dd
	acquiredAt: string;
	sceneId: string;
	cloudPct: number;
	// JPEG do arquivo avulso do ano, já na moldura das imagens avulsas: o quadro temporal e o mapa principal reaproveitam
	yearJpeg?: JpegImage;
}

export interface JpegImage {
	jpeg: Buffer;
	widthPx: number;
	heightPx: number;
}

export interface CroppedImage {
	png: Buffer;
	widthPx: number;
	heightPx: number;
}

// Metros por pixel da imagem
export function pixelSizeOf(image: SharpYearImage): number {
	return (image.bboxUtm[2] - image.bboxUtm[0]) / image.widthPx;
}

// Parte da imagem que cobre a moldura pedida, no mesmo tamanho de pixel (ou no tamanho dado)
export async function cropSharpImage(image: SharpYearImage, bboxUtm: Bbox, size?: { widthPx: number; heightPx: number }): Promise<CroppedImage> {
	const pixelSizeM = pixelSizeOf(image);
	const widthPx = size?.widthPx ?? Math.max(1, Math.round((bboxUtm[2] - bboxUtm[0]) / pixelSizeM));
	const heightPx = size?.heightPx ?? Math.max(1, Math.round((bboxUtm[3] - bboxUtm[1]) / pixelSizeM));
	const dataUri = await composePrintFramePngDataUri({
		sourcePngBuffer: image.png,
		gridBboxUtm: image.bboxUtm,
		mapBboxUtm: bboxUtm,
		targetWidthPx: widthPx,
		targetHeightPx: heightPx,
		// Quem usa este recorte converte em JPEG logo depois: o PNG fica só de passagem
		compressionLevel: 1,
		// Tamanho próprio só é pedido para ampliar (ver cropSharpImageToFrame)
		singleStep: size !== undefined,
	});
	return { png: Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64'), widthPx, heightPx };
}

// A imagem nítida é entregue no tamanho da moldura em que entra (o mesmo das cenas limpas do ano), nunca menor que o
// nativo. Num lote pequeno o nativo tem poucas centenas de pixels: sem ampliar, o arquivo abre como miniatura e serrilha
// na impressão. É só ampliação (Lanczos com leve nitidez): não cria detalhe.
export function cropSharpImageToFrame(image: SharpYearImage, frame: { bboxUtm: Bbox; widthPx: number; heightPx: number }): Promise<CroppedImage> {
	const nativeWidthPx = (frame.bboxUtm[2] - frame.bboxUtm[0]) / pixelSizeOf(image);
	return cropSharpImage(image, frame.bboxUtm, nativeWidthPx < frame.widthPx ? frame : undefined);
}

// O mesmo recorte em JPEG. Quando o arquivo do ano já tem esse tamanho, ele é usado, sem ampliar a imagem de novo.
export async function sharpImageJpeg(image: SharpYearImage, frame: { bboxUtm: Bbox; widthPx: number; heightPx: number }): Promise<JpegImage> {
	if (image.yearJpeg?.widthPx === frame.widthPx && image.yearJpeg.heightPx === frame.heightPx) {
		return image.yearJpeg;
	}
	const cropped = await cropSharpImageToFrame(image, frame);
	return { jpeg: await toJpegBuffer(cropped.png), widthPx: cropped.widthPx, heightPx: cropped.heightPx };
}

// Menor moldura que contém as duas
export function unionBbox(a: Bbox, b: Bbox): Bbox {
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
