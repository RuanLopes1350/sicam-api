import type { FeatureClass } from '../../../config/db/schema/enums.js';
import { DomainError } from '../../helpers/domainError.js';

export interface ApprovedConnectedComponent {
	componentId: number;
	featureClass: FeatureClass;
	pixelCount: number;
	approxAreaHa: number;
	meanNdviT0: number;
	meanNdviT1: number;
	meanDeltaNdvi: number;
	bboxPx: [number, number, number, number];
	pixelIndices: Uint32Array;
}

export interface ConnectedComponentsResult {
	components: ApprovedConnectedComponent[];
	approvedMask: Uint8Array;
	discardedMmuComponents: number;
	discardedMmuPixels: number;
	minPixelsRequired: number;
}

interface ComponentAccumulator {
	rootLabel: number;
	pixelCount: number;
	pixelIndices: Uint32Array;
	writeCursor: number;
	sumNdviT0: number;
	sumNdviT1: number;
	sumDeltaNdvi: number;
	spectralCount: number;
	minCol: number;
	minRow: number;
	maxCol: number;
	maxRow: number;
}

// Primeira passada: dá um rótulo a cada pixel marcado e anota quais rótulos são vizinhos (mesmo componente).
// Union-Find com compressão de caminho guarda as equivalências.
function labelPixels(binaryMask: Uint8Array, width: number, height: number) {
	const labels = new Int32Array(width * height);
	const parent: number[] = [0];

	function find(x: number): number {
		let root = x;
		while (parent[root]! !== root) {
			root = parent[root]!;
		}
		let curr = x;
		while (curr !== root) {
			const next = parent[curr]!;
			parent[curr] = root;
			curr = next;
		}
		return root;
	}

	let nextLabel = 1;
	for (let r = 0; r < height; r++) {
		for (let c = 0; c < width; c++) {
			const idx = r * width + c;
			if (binaryMask[idx] !== 1) {
				continue;
			}

			// Vizinhos já visitados (8-conectividade): noroeste, norte, nordeste e oeste. Zero = sem rótulo.
			const neighborLabels = [
				r > 0 && c > 0 ? labels[idx - width - 1]! : 0,
				r > 0 ? labels[idx - width]! : 0,
				r > 0 && c + 1 < width ? labels[idx - width + 1]! : 0,
				c > 0 ? labels[idx - 1]! : 0,
			].filter((label) => label > 0);

			if (neighborLabels.length === 0) {
				parent.push(nextLabel);
				labels[idx] = nextLabel;
				nextLabel++;
				continue;
			}
			// O pixel fica com a menor raiz entre os vizinhos, e as outras raízes passam a apontar para ela
			const neighborRoots = neighborLabels.map(find);
			const smallestRoot = Math.min(...neighborRoots);
			labels[idx] = smallestRoot;
			for (const root of neighborRoots) {
				if (root !== smallestRoot) parent[root] = smallestRoot;
			}
		}
	}
	return { labels, labelCount: nextLabel, find };
}

// Spec Parte I - Seção 5.2: Two-Pass CCL 8-Vizinhos (Union-Find + Path Compression) + MMU + Agregação Espectral
function assertConsistentDimensions(width: number, height: number, ...arrays: ArrayLike<number>[]): void {
	const length = width * height;
	if (width <= 0 || height <= 0 || arrays.some((array) => array.length !== length)) {
		throw new DomainError(
			'ERR_INTERNAL_SERVER_ERROR',
			'Dimensões inconsistentes ao executar rotulagem de componentes conectados (CCL).',
		);
	}
}

// Passo 3: achata as equivalências (cada rótulo aponta direto para a raiz) e conta os pixels de cada raiz
function flattenRootsAndCountPixels(labels: Int32Array, labelCount: number, find: (label: number) => number) {
	const rootOf = new Int32Array(labelCount);
	const rootCounts = new Int32Array(labelCount);
	for (let label = 1; label < labelCount; label++) {
		rootOf[label] = find(label);
	}
	for (let i = 0; i < labels.length; i++) {
		const label = labels[i]!;
		if (label > 0) {
			rootCounts[rootOf[label]!] = rootCounts[rootOf[label]!]! + 1;
		}
	}
	return { rootOf, rootCounts };
}

// Passo 4: filtro da unidade mínima de mapeamento (MMU). Componente pequeno demais é descartado;
// os demais ganham um acumulador e um "slot" (posição na lista de acumuladores).
function allocateAccumulators(
	rootOf: Int32Array,
	rootCounts: Int32Array,
	labelCount: number,
	minPixelsRequired: number,
	width: number,
	height: number,
) {
	const rootToSlot = new Int32Array(labelCount).fill(-1);
	const accumulators: ComponentAccumulator[] = [];
	let discardedMmuComponents = 0;
	let discardedMmuPixels = 0;

	for (let label = 1; label < labelCount; label++) {
		if (rootOf[label] !== label) {
			continue;
		}
		// Todo rótulo raiz nasceu de um pixel, então a contagem é sempre maior que zero
		const count = rootCounts[label]!;
		if (count < minPixelsRequired) {
			discardedMmuComponents++;
			discardedMmuPixels += count;
			continue;
		}
		rootToSlot[label] = accumulators.length;
		accumulators.push({
			rootLabel: label,
			pixelCount: count,
			pixelIndices: new Uint32Array(count),
			writeCursor: 0,
			sumNdviT0: 0,
			sumNdviT1: 0,
			sumDeltaNdvi: 0,
			spectralCount: 0,
			minCol: width,
			minRow: height,
			maxCol: -1,
			maxRow: -1,
		});
	}
	return { rootToSlot, accumulators, discardedMmuComponents, discardedMmuPixels };
}

// Passo 5: segunda passada. Marca os pixels aprovados e acumula posição, caixa e médias de NDVI de cada componente.
function fillAccumulators(args: {
	labels: Int32Array;
	rootOf: Int32Array;
	rootToSlot: Int32Array;
	accumulators: ComponentAccumulator[];
	width: number;
	height: number;
	ndviT0: Float32Array;
	ndviT1: Float32Array;
	deltaNdvi: Float32Array;
}): Uint8Array {
	const { labels, rootOf, rootToSlot, accumulators, width, height, ndviT0, ndviT1, deltaNdvi } = args;
	const approvedMask = new Uint8Array(width * height);

	for (let r = 0; r < height; r++) {
		for (let c = 0; c < width; c++) {
			const i = r * width + c;
			const label = labels[i]!;
			if (label === 0) {
				continue;
			}
			const slot = rootToSlot[rootOf[label]!]!;
			if (slot < 0) {
				continue;
			}

			approvedMask[i] = 1;
			const acc = accumulators[slot]!;
			acc.pixelIndices[acc.writeCursor++] = i;
			acc.minCol = Math.min(acc.minCol, c);
			acc.maxCol = Math.max(acc.maxCol, c);
			acc.minRow = Math.min(acc.minRow, r);
			acc.maxRow = Math.max(acc.maxRow, r);

			// Pixel sem NDVI válido entra no componente, mas não na média
			const v0 = ndviT0[i]!;
			const v1 = ndviT1[i]!;
			const vd = deltaNdvi[i]!;
			if (Number.isFinite(v0) && Number.isFinite(v1) && Number.isFinite(vd)) {
				acc.sumNdviT0 += v0;
				acc.sumNdviT1 += v1;
				acc.sumDeltaNdvi += vd;
				acc.spectralCount++;
			}
		}
	}
	return approvedMask;
}

// Passo 6: ordena (maiores primeiro; empate pela posição, de cima para baixo e da esquerda para a direita) e calcula as médias
function summarizeComponents(
	accumulators: ComponentAccumulator[],
	featureClass: FeatureClass,
): ApprovedConnectedComponent[] {
	accumulators.sort((a, b) => b.pixelCount - a.pixelCount || a.minRow - b.minRow || a.minCol - b.minCol);

	return accumulators.map((acc, index) => {
		const divisor = acc.spectralCount > 0 ? acc.spectralCount : 1;
		return {
			componentId: index + 1,
			featureClass,
			pixelCount: acc.pixelCount,
			approxAreaHa: Number((acc.pixelCount * 0.01).toFixed(4)),
			meanNdviT0: Number((acc.sumNdviT0 / divisor).toFixed(4)),
			meanNdviT1: Number((acc.sumNdviT1 / divisor).toFixed(4)),
			meanDeltaNdvi: Number((acc.sumDeltaNdvi / divisor).toFixed(4)),
			bboxPx: [acc.minCol, acc.minRow, acc.maxCol, acc.maxRow],
			pixelIndices: acc.pixelIndices,
		};
	});
}

// Receita: 1. conferir tamanhos, 2. rotular os pixels vizinhos (8 direções), 3. achatar as raízes e contar,
// 4. descartar o que é menor que a unidade mínima de mapeamento, 5. acumular dados de cada componente, 6. resumir.
export function extractApprovedComponents8Conn(params: {
	binaryMask: Uint8Array;
	width: number;
	height: number;
	featureClass: FeatureClass;
	minMappingUnitHa: number;
	ndviT0: Float32Array;
	ndviT1: Float32Array;
	deltaNdvi: Float32Array;
}): ConnectedComponentsResult {
	const { binaryMask, width, height, featureClass, minMappingUnitHa, ndviT0, ndviT1, deltaNdvi } = params;
	assertConsistentDimensions(width, height, binaryMask, ndviT0, ndviT1, deltaNdvi);
	const length = width * height;

	// Evita erro IEEE-754 (ex: 0.14 / 0.01 = 14.000000000000002) mantendo arredondamento de 6 casas antes do ceil
	const minPixelsRequired = Math.max(1, Math.ceil(Number((minMappingUnitHa * 100).toFixed(6))));
	const emptyResult = (discardedMmuComponents: number, discardedMmuPixels: number): ConnectedComponentsResult => ({
		components: [],
		approvedMask: new Uint8Array(length),
		discardedMmuComponents,
		discardedMmuPixels,
		minPixelsRequired,
	});

	const { labels, labelCount, find } = labelPixels(binaryMask, width, height);
	if (labelCount === 1) {
		return emptyResult(0, 0);
	}

	const { rootOf, rootCounts } = flattenRootsAndCountPixels(labels, labelCount, find);
	const { rootToSlot, accumulators, discardedMmuComponents, discardedMmuPixels } = allocateAccumulators(
		rootOf,
		rootCounts,
		labelCount,
		minPixelsRequired,
		width,
		height,
	);
	if (accumulators.length === 0) {
		return emptyResult(discardedMmuComponents, discardedMmuPixels);
	}

	const approvedMask = fillAccumulators({
		labels,
		rootOf,
		rootToSlot,
		accumulators,
		width,
		height,
		ndviT0,
		ndviT1,
		deltaNdvi,
	});
	const components = summarizeComponents(accumulators, featureClass);

	return { components, approvedMask, discardedMmuComponents, discardedMmuPixels, minPixelsRequired };
}
