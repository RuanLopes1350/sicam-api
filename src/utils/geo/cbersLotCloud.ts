// Mede a nuvem só dentro do lote. A medida do quadro inteiro engana: uma nuvem que cobre todo um lote pequeno
// é uma parte mínima do quadro baixado, que é bem maior que o lote.
import { estimateCloudPct } from './cbersFusion.js';
import { type Pt, pointInRing } from './core/ringGeometry.js';

// Mais sensível que a medida do quadro: pega também nuvem fina. Solo claro pode entrar na conta, e por isso o que passa
// do limite não é descartado: vai para o analista conferir.
const LOT_CLOUD_MIN_BRIGHTNESS = 130;

export interface LotCloudInput {
	// Imagem de 8 bits, três valores (vermelho, verde, azul) por pixel, linha por linha, a partir do norte
	rgb: Uint8Array;
	widthPx: number;
	heightPx: number;
	// Moldura que a imagem cobre, em UTM: [oeste, sul, leste, norte]
	bboxUtm: [number, number, number, number];
	// Anéis do lote em UTM: o primeiro é o contorno e os demais são buracos
	rings: ReadonlyArray<ReadonlyArray<Pt>>;
}

// Percentual do lote com cara de nuvem (0 a 100). Devolve 0 quando nenhum pixel com imagem cai dentro do lote.
export function estimateLotCloudPct(input: LotCloudInput): number {
	const { rgb, widthPx, heightPx, bboxUtm, rings } = input;
	const [west, south, east, north] = bboxUtm;
	const pixelWidthM = (east - west) / widthPx;
	const pixelHeightM = (north - south) / heightPx;
	const [outline = [], ...holes] = rings;

	// Só percorre o retângulo em volta do lote, não a imagem inteira
	const xs = outline.map(([x]) => x);
	const ys = outline.map(([, y]) => y);
	const firstColumn = Math.max(0, Math.floor((Math.min(...xs) - west) / pixelWidthM));
	const lastColumn = Math.min(widthPx - 1, Math.floor((Math.max(...xs) - west) / pixelWidthM));
	const firstRow = Math.max(0, Math.floor((north - Math.max(...ys)) / pixelHeightM));
	const lastRow = Math.min(heightPx - 1, Math.floor((north - Math.min(...ys)) / pixelHeightM));

	// Junta os pixels cujo centro está dentro do lote e mede a nuvem só neles
	const inside: number[] = [];
	for (let row = firstRow; row <= lastRow; row++) {
		for (let column = firstColumn; column <= lastColumn; column++) {
			const center: Pt = [west + (column + 0.5) * pixelWidthM, north - (row + 0.5) * pixelHeightM];
			if (pointInRing(center, outline) && !holes.some((hole) => pointInRing(center, hole))) {
				const start = (row * widthPx + column) * 3;
				inside.push(rgb[start]!, rgb[start + 1]!, rgb[start + 2]!);
			}
		}
	}
	return estimateCloudPct(Uint8Array.from(inside), LOT_CLOUD_MIN_BRIGHTNESS);
}
