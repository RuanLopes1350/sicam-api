import { describe, expect, it } from 'vitest';
import { estimateCloudPct, NO_DATA_RGB } from '../src/utils/geo/cbersFusion.js';
import { estimateLotCloudPct, type LotCloudInput } from '../src/utils/geo/cbersLotCloud.js';
import type { Pt } from '../src/utils/geo/core/ringGeometry.js';

const FOREST = [40, 90, 50] as const;
const CLOUD = [235, 235, 238] as const;
// Imagem de 100 x 100 pixels de 2 m, com o canto sudoeste em (1000, 2000)
const SIDE = 100;
const BBOX: [number, number, number, number] = [1000, 2000, 1200, 2200];

// Retângulo em UTM
function square(west: number, south: number, east: number, north: number): Pt[] {
	return [
		[west, south],
		[east, south],
		[east, north],
		[west, north],
		[west, south],
	];
}

// Mata em toda a imagem, menos onde a regra pede outra cor (coluna 0 a oeste, linha 0 ao norte)
function image(colorAt: (column: number, row: number) => readonly number[] | null): Uint8Array {
	const rgb = new Uint8Array(SIDE * SIDE * 3);
	for (let row = 0; row < SIDE; row++) {
		for (let column = 0; column < SIDE; column++) {
			rgb.set(colorAt(column, row) ?? FOREST, (row * SIDE + column) * 3);
		}
	}
	return rgb;
}

function measure(rgb: Uint8Array, rings: LotCloudInput['rings']): number {
	return estimateLotCloudPct({ rgb, widthPx: SIDE, heightPx: SIDE, bboxUtm: BBOX, rings });
}

describe('nuvem dentro do lote', () => {
	// Lote de 20 x 20 m no canto noroeste: colunas 0 a 9 e linhas 0 a 9
	const northWestLot = [square(1000, 2180, 1020, 2200)];
	const cloudOnCorner = image((column, row) => (column < 10 && row < 10 ? CLOUD : null));

	it('acusa o lote todo coberto mesmo com o quadro quase limpo', () => {
		expect(estimateCloudPct(cloudOnCorner)).toBe(1);
		expect(measure(cloudOnCorner, northWestLot)).toBe(100);
	});

	it('ignora a nuvem fora do lote', () => {
		expect(measure(cloudOnCorner, [square(1100, 2000, 1200, 2100)])).toBe(0);
	});

	it('mede a parte coberta e desconta o buraco', () => {
		const halfCloud = image((column) => (column < 5 ? CLOUD : null));
		expect(measure(halfCloud, northWestLot)).toBe(50);
		// O buraco tira a metade nublada: sobra só mata
		expect(measure(halfCloud, [...northWestLot, square(1000, 2180, 1010, 2200)])).toBe(0);
	});

	it('não conta pixel sem imagem e aceita lote que passa da borda', () => {
		const noData = image((column, row) => (column < 5 && row < 10 ? NO_DATA_RGB : column < 10 && row < 10 ? CLOUD : null));
		expect(measure(noData, [square(900, 2180, 1020, 2300)])).toBe(100);
	});

	it('devolve zero quando o lote não toca a imagem ou não tem anel', () => {
		expect(measure(cloudOnCorner, [square(5000, 5000, 5100, 5100)])).toBe(0);
		expect(measure(cloudOnCorner, [])).toBe(0);
	});
});
