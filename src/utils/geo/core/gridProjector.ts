import { projectCoords } from '../projRegistry.js';
import { type CanonicalGrid, colToCenterE, rowToCenterN } from './canonicalGrid.js';

// Espaçamento (em pixels de 10 m) entre nós da malha de controle: 32 px = 320 m.
// Em AOIs de dezenas de km o erro de interpolação bilinear da projeção é de ordem milimétrica,
// muito abaixo do pixel de 10 m, e o custo cai de 1 chamada proj4/pixel para ~1/1000.
export const PROJECTION_LATTICE_STEP_PX = 32;

export interface RowProjector {
	// Preenche, para a linha `row`, as coordenadas (x, y) no CRS do tile de cada centro de pixel.
	fillRow(row: number, xOut: Float64Array, yOut: Float64Array): void;
}

function buildNodeIndices(count: number, step: number): number[] {
	const nodes: number[] = [];
	for (let i = 0; i < count; i += step) {
		nodes.push(i);
	}
	if (nodes[nodes.length - 1] !== count - 1) {
		nodes.push(count - 1);
	}
	return nodes;
}

// Projeção UTM da grade canônica -> CRS do tile por interpolação bilinear sobre malha esparsa.
export function createLatticeRowProjector(
	grid: CanonicalGrid,
	fromCrs: string,
	toCrs: string,
	step: number = PROJECTION_LATTICE_STEP_PX,
): RowProjector {
	const colNodes = buildNodeIndices(grid.width, step);
	const rowNodes = buildNodeIndices(grid.height, step);
	const nCols = colNodes.length;
	const nRows = rowNodes.length;

	const nodeX = new Float64Array(nCols * nRows);
	const nodeY = new Float64Array(nCols * nRows);
	for (let rn = 0; rn < nRows; rn++) {
		const n = rowToCenterN(grid, rowNodes[rn]!);
		for (let cn = 0; cn < nCols; cn++) {
			const e = colToCenterE(grid, colNodes[cn]!);
			const [x, y] = projectCoords(fromCrs, toCrs, e, n);
			nodeX[rn * nCols + cn] = x;
			nodeY[rn * nCols + cn] = y;
		}
	}

	// Índice do nó de coluna à esquerda e fração de interpolação, pré-computados por coluna
	const colLeft = new Int32Array(grid.width);
	const colFrac = new Float64Array(grid.width);
	for (let c = 0, k = 0; c < grid.width; c++) {
		while (k < nCols - 2 && c >= colNodes[k + 1]!) k++;
		const span = nCols > 1 ? colNodes[k + 1]! - colNodes[k]! : 1;
		colLeft[c] = k;
		colFrac[c] = nCols > 1 && span > 0 ? (c - colNodes[k]!) / span : 0;
	}

	const rowXNodes = new Float64Array(nCols);
	const rowYNodes = new Float64Array(nCols);

	return {
		fillRow(row, xOut, yOut) {
			let rk = 0;
			while (rk < nRows - 2 && row >= rowNodes[rk + 1]!) rk++;
			const rSpan = nRows > 1 ? rowNodes[rk + 1]! - rowNodes[rk]! : 1;
			const rf = nRows > 1 && rSpan > 0 ? (row - rowNodes[rk]!) / rSpan : 0;
			const base0 = rk * nCols;
			const base1 = (nRows > 1 ? rk + 1 : rk) * nCols;

			for (let cn = 0; cn < nCols; cn++) {
				rowXNodes[cn] = nodeX[base0 + cn]! * (1 - rf) + nodeX[base1 + cn]! * rf;
				rowYNodes[cn] = nodeY[base0 + cn]! * (1 - rf) + nodeY[base1 + cn]! * rf;
			}

			for (let c = 0; c < grid.width; c++) {
				const k = colLeft[c]!;
				const f = colFrac[c]!;
				const k1 = nCols > 1 ? k + 1 : k;
				xOut[c] = rowXNodes[k]! * (1 - f) + rowXNodes[k1]! * f;
				yOut[c] = rowYNodes[k]! * (1 - f) + rowYNodes[k1]! * f;
			}
		},
	};
}
