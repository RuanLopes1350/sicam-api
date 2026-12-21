// Imagem nítida de um ano (CBERS-4A de 2 m, pronta ou fundida pelo SICAM, ou Esri Wayback quando não há CBERS) usada no quadro temporal e nas pranchas.
// A imagem é baixada uma vez numa moldura que cobre o quadro temporal e a prancha; cada uso recorta a sua parte.
import { composePrintFramePngDataUri } from '../../utils/geo/cartography/rasterFrameComposer.js';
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
}

export interface CroppedImage {
	png: Buffer;
	widthPx: number;
	heightPx: number;
}

// Metros por pixel da imagem
function pixelSizeOf(image: SharpYearImage): number {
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
	});
	return { png: Buffer.from(dataUri.slice(dataUri.indexOf(',') + 1), 'base64'), widthPx, heightPx };
}

// Menor moldura que contém as duas
export function unionBbox(a: Bbox, b: Bbox): Bbox {
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}
