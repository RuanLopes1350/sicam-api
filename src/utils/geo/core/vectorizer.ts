import type { FeatureClass } from '../../../config/db/schema/enums.js';
import { ensureProjDefinitions, projectCoords } from '../projRegistry.js';
import type { CanonicalGrid } from './canonicalGrid.js';
import type { ApprovedConnectedComponent } from './connectedComponents.js';
import {
	isSimpleRing,
	type Pt,
	pointInRing,
	removeCollinearClosed,
	ringsIntersect,
	shoelaceSignedArea,
	simplifyClosedRingUtm,
} from './ringGeometry.js';

export interface GeoJsonPolygon4674 {
	type: 'Polygon';
	coordinates: [number, number][][];
}

export interface VectorizedFeaturePolygon {
	featureClass: FeatureClass;
	sourceComponentId: number;
	geomGeoJson: GeoJsonPolygon4674;
	ringsUtm: [number, number][][];
	pixelCount: number;
	approxAreaHa: number;
	meanNdviT0: number;
	meanNdviT1: number;
	meanDeltaNdvi: number;
	representativePointUtm: [number, number];
	representativePoint4674: [number, number];
}

interface DirectedGridEdge {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	dx: number;
	dy: number;
	used: boolean;
}

// Anel de buraco com um ponto garantidamente dentro dele (usado para achar o exterior que o contém)
interface HoleRing {
	gridRing: Pt[];
	probeGrid: Pt;
}

interface ExteriorRing {
	gridRing: Pt[];
	areaPx: number;
	holes: HoleRing[];
}

// Inverte o sentido do anel e o fecha repetindo o primeiro ponto.
// A grade conta as linhas de cima para baixo e a UTM de baixo para cima, então todo anel
// sai da grade com o sentido contrário ao exigido (RFC 7946: exterior anti-horário, buraco horário).
function reverseAndCloseRing(ring: ReadonlyArray<Pt>): Pt[] {
	const reversed = [...ring].reverse();
	return [...reversed, [reversed[0]![0], reversed[0]![1]]];
}

// Passo 1: máscara só do retângulo do componente (1 = pixel do componente), para não varrer a grade inteira
function buildLocalMask(component: ApprovedConnectedComponent, gridWidth: number) {
	const [minCol, minRow, maxCol, maxRow] = component.bboxPx;
	const width = maxCol - minCol + 1;
	const height = maxRow - minRow + 1;
	const mask = new Uint8Array(width * height);

	for (let k = 0; k < component.pixelIndices.length; k++) {
		const idx = component.pixelIndices[k]!;
		const col = idx % gridWidth;
		const row = Math.trunc(idx / gridWidth);
		mask[(row - minRow) * width + (col - minCol)] = 1;
	}
	return { mask, width, height, minCol, minRow };
}

// Passo 2: uma aresta orientada em cada lado do pixel que encosta num pixel vazio.
// Também indexa as arestas pelo ponto onde começam, para encadear os anéis no passo 3.
function collectBoundaryEdges(local: ReturnType<typeof buildLocalMask>, gridWidth: number) {
	const { mask, width, height, minCol, minRow } = local;
	const edges: DirectedGridEdge[] = [];
	const stride = gridWidth + 1;
	const edgesByStart = new Map<number, DirectedGridEdge[]>();

	const pushEdge = (x1: number, y1: number, x2: number, y2: number): void => {
		const edge: DirectedGridEdge = { x1, y1, x2, y2, dx: x2 - x1, dy: y2 - y1, used: false };
		edges.push(edge);
		const key = y1 * stride + x1;
		const list = edgesByStart.get(key);
		if (list) {
			list.push(edge);
		} else {
			edgesByStart.set(key, [edge]);
		}
	};

	for (let localRow = 0; localRow < height; localRow++) {
		const row = minRow + localRow;
		const rowOffset = localRow * width;
		for (let localCol = 0; localCol < width; localCol++) {
			if (mask[rowOffset + localCol] !== 1) continue;
			const col = minCol + localCol;

			const emptyAbove = localRow === 0 || mask[(localRow - 1) * width + localCol] === 0;
			const emptyRight = localCol + 1 === width || mask[rowOffset + localCol + 1] === 0;
			const emptyBelow = localRow + 1 === height || mask[(localRow + 1) * width + localCol] === 0;
			const emptyLeft = localCol === 0 || mask[rowOffset + localCol - 1] === 0;

			if (emptyAbove) pushEdge(col, row, col + 1, row);
			if (emptyRight) pushEdge(col + 1, row, col + 1, row + 1);
			if (emptyBelow) pushEdge(col + 1, row + 1, col, row + 1);
			if (emptyLeft) pushEdge(col, row + 1, col, row);
		}
	}
	return { edges, edgesByStart, stride };
}

// Passo 3: liga as arestas em anéis fechados. Em vértice de sela (duas saídas possíveis) escolhe a curva mais à direita.
// Anéis de sentido negativo são buracos: guarda um ponto de teste dentro de cada um.
function chainEdgesIntoRings(boundary: ReturnType<typeof collectBoundaryEdges>) {
	const { edges, edgesByStart, stride } = boundary;
	const rings: Pt[][] = [];
	const holeProbes = new Map<number, Pt>();

	for (const seedEdge of edges) {
		if (seedEdge.used) continue;

		const ring: Pt[] = [[seedEdge.x1, seedEdge.y1]];
		seedEdge.used = true;
		let current = seedEdge;

		while (current.x2 !== seedEdge.x1 || current.y2 !== seedEdge.y1) {
			ring.push([current.x2, current.y2]);
			const nextKey = current.y2 * stride + current.x2;
			const candidates = edgesByStart.get(nextKey)!.filter((edge) => !edge.used);
			// Todo vértice do contorno tem uma aresta de saída livre, então a lista nunca vem vazia
			let chosen = candidates[0]!;
			if (candidates.length > 1) {
				// Na grade (x para a direita, y para baixo), a curva à direita de (dx, dy) é (-dy, dx)
				const rightDx = -current.dy;
				const rightDy = current.dx;
				chosen = candidates.find((edge) => edge.dx === rightDx && edge.dy === rightDy)!;
			}
			chosen.used = true;
			current = chosen;
		}

		if (ring.length >= 4) {
			const ringIndex = rings.length;
			rings.push(ring);
			if (shoelaceSignedArea(ring) < 0) {
				// Centro do pixel vazio à esquerda da aresta inicial (garantidamente dentro do buraco)
				const probeX = (seedEdge.x1 + seedEdge.x2) / 2 + 0.5 * seedEdge.dy;
				const probeY = (seedEdge.y1 + seedEdge.y2) / 2 - 0.5 * seedEdge.dx;
				holeProbes.set(ringIndex, [probeX, probeY]);
			}
		}
	}
	return { rings, holeProbes };
}

// Passo 4: separa anéis exteriores (área positiva) de buracos (negativa) e põe cada buraco no menor exterior que o contém
function groupHolesIntoExteriors(chained: ReturnType<typeof chainEdgesIntoRings>): ExteriorRing[] {
	const exteriors: ExteriorRing[] = [];
	const holes: HoleRing[] = [];

	chained.rings.forEach((gridRing, index) => {
		const areaPx = shoelaceSignedArea(gridRing);
		if (areaPx > 0) {
			exteriors.push({ gridRing, areaPx, holes: [] });
		} else if (areaPx < 0) {
			// Todo anel de buraco guardou seu ponto de teste ao ser montado
			holes.push({ gridRing, probeGrid: chained.holeProbes.get(index)! });
		}
	});

	const smallestFirst = [...exteriors].sort((a, b) => a.areaPx - b.areaPx);
	for (const hole of holes) {
		const container = smallestFirst.find((exterior) => pointInRing(hole.probeGrid, exterior.gridRing));
		if (container) {
			container.holes.push(hole);
		}
	}
	return exteriors;
}

// Soma das áreas dos buracos de um exterior, em pixels
function holesAreaPx(exterior: ExteriorRing): number {
	return exterior.holes.reduce((sum, hole) => sum + Math.abs(shoelaceSignedArea(hole.gridRing)), 0);
}

// Passo 5a: converte o anel da grade para UTM, tira vértices alinhados e simplifica (Douglas-Peucker).
// Se a simplificação gerar um anel inválido (cruzado ou que deixa um buraco para fora), mantém o anel exato.
function simplifyPartRings(
	exterior: ExteriorRing,
	toUtm: (point: Pt) => Pt,
	toleranceM: number,
): { exteriorUtm: Pt[]; holesUtm: Pt[][] } {
	const exactExterior = removeCollinearClosed(exterior.gridRing.map(toUtm));
	const simplifiedExterior = simplifyClosedRingUtm(exactExterior, toleranceM);
	const simplifiedExteriorIsValid =
		isSimpleRing(simplifiedExterior) &&
		exterior.holes.every((hole) => pointInRing(toUtm(hole.probeGrid), simplifiedExterior));
	const exteriorUtm = simplifiedExteriorIsValid ? simplifiedExterior : exactExterior;

	const holesUtm: Pt[][] = [];
	for (const hole of exterior.holes) {
		const exactHole = removeCollinearClosed(hole.gridRing.map(toUtm));
		const simplifiedHole = simplifyClosedRingUtm(exactHole, toleranceM);
		const simplifiedHoleIsValid =
			isSimpleRing(simplifiedHole) &&
			pointInRing(toUtm(hole.probeGrid), exteriorUtm) &&
			!ringsIntersect(simplifiedHole, exteriorUtm) &&
			holesUtm.every((other) => !ringsIntersect(simplifiedHole, other));
		holesUtm.push(simplifiedHoleIsValid ? simplifiedHole : exactHole);
	}
	return { exteriorUtm, holesUtm };
}

// Passo 5b: ponto dentro da parte (fora dos buracos): o centro de pixel do componente mais próximo da média.
// Se nenhum pixel cair dentro, usa o primeiro vértice do exterior.
function findRepresentativePoint(
	component: ApprovedConnectedComponent,
	grid: CanonicalGrid,
	exteriorUtm: Pt[],
	holesUtm: Pt[][],
): Pt {
	const inside: Pt[] = [];
	for (const idx of component.pixelIndices) {
		const col = idx % grid.width;
		const row = Math.trunc(idx / grid.width);
		const center: Pt = [grid.e0 + (col + 0.5) * grid.pixelSizeM, grid.n1 - (row + 0.5) * grid.pixelSizeM];
		if (pointInRing(center, exteriorUtm) && holesUtm.every((hole) => !pointInRing(center, hole))) {
			inside.push(center);
		}
	}
	if (inside.length === 0) {
		return exteriorUtm[0]!;
	}

	const meanE = inside.reduce((sum, pt) => sum + pt[0], 0) / inside.length;
	const meanN = inside.reduce((sum, pt) => sum + pt[1], 0) / inside.length;
	let best = inside[0]!;
	let bestDistSq = Number.POSITIVE_INFINITY;
	for (const pt of inside) {
		const distSq = (pt[0] - meanE) ** 2 + (pt[1] - meanN) ** 2;
		if (distSq < bestDistSq) {
			bestDistSq = distSq;
			best = pt;
		}
	}
	return best;
}

// Passo 5c: projeta os anéis de UTM para SIRGAS 2000 geográfico (7 casas) e garante o fechamento exato
function projectRingsTo4674(ringsUtm: Pt[][], utmCrs: string): Pt[][] {
	return ringsUtm.map((ring) => {
		const projected = ring.map(([e, n]): Pt => {
			const [lon, lat] = projectCoords(utmCrs, 'EPSG:4674', e, n);
			return [Number(lon.toFixed(7)), Number(lat.toFixed(7))];
		});
		projected[projected.length - 1] = [projected[0]![0], projected[0]![1]];
		return projected;
	});
}

// Spec Parte I - Seção 5.3: Vetorização por Contorno de Arestas Orientadas na Grade de Pixels (suporte a buracos + sela + DP 5m).
// Um componente pode virar mais de um polígono (um por anel exterior). Receita:
// 1. máscara local, 2. arestas de borda, 3. anéis fechados, 4. buracos dentro de exteriores, 5. cada parte vira um polígono.
export function vectorizeComponentToPolygons(
	component: ApprovedConnectedComponent,
	grid: CanonicalGrid,
	simplifyToleranceM = 5.0,
): VectorizedFeaturePolygon[] {
	ensureProjDefinitions();

	const local = buildLocalMask(component, grid.width);
	const boundary = collectBoundaryEdges(local, grid.width);
	const exteriors = groupHolesIntoExteriors(chainEdgesIntoRings(boundary));

	const toUtm = ([gx, gy]: Pt): Pt => [grid.e0 + gx * grid.pixelSizeM, grid.n1 - gy * grid.pixelSizeM];
	const utmCrs = `EPSG:${grid.utmSrid}`;
	const totalExactGridAreaPx = exteriors.reduce(
		(sum, exterior) => sum + exterior.areaPx - holesAreaPx(exterior),
		0,
	);

	// Maiores exteriores primeiro, para combinar com a ordem de feature_sequence
	const sortedExteriors = [...exteriors].sort((a, b) => b.areaPx - a.areaPx);
	const results: VectorizedFeaturePolygon[] = [];
	let allocatedPixelsSum = 0;

	sortedExteriors.forEach((exterior, exteriorIndex) => {
		const { exteriorUtm, holesUtm } = simplifyPartRings(exterior, toUtm, simplifyToleranceM);

		// Impõe orientação RFC 7946: exterior anti-horário, buracos horários, e fecha cada anel
		const closedRingsUtm: Pt[][] = [reverseAndCloseRing(exteriorUtm), ...holesUtm.map(reverseAndCloseRing)];

		const holesAreaM2 = holesUtm.reduce((sum, hole) => sum + Math.abs(shoelaceSignedArea(hole)), 0);
		const netAreaM2 = Math.max(0, Math.abs(shoelaceSignedArea(exteriorUtm)) - holesAreaM2);

		// Reparte a contagem de pixels do componente entre as partes, proporcional à área da grade;
		// a última parte fica com o que sobrou, para a soma bater com o componente
		const exactPartGridPx = exterior.areaPx - holesAreaPx(exterior);
		let partPixelCount: number;
		if (sortedExteriors.length === 1) {
			partPixelCount = component.pixelCount;
		} else if (exteriorIndex === sortedExteriors.length - 1) {
			partPixelCount = Math.max(1, component.pixelCount - allocatedPixelsSum);
		} else {
			partPixelCount = Math.max(
				1,
				Math.round((exactPartGridPx / Math.max(1, totalExactGridAreaPx)) * component.pixelCount),
			);
			allocatedPixelsSum += partPixelCount;
		}

		const representativeUtm = findRepresentativePoint(component, grid, exteriorUtm, holesUtm);
		const [repLon, repLat] = projectCoords(utmCrs, 'EPSG:4674', representativeUtm[0], representativeUtm[1]);

		results.push({
			featureClass: component.featureClass,
			sourceComponentId: component.componentId,
			geomGeoJson: { type: 'Polygon', coordinates: projectRingsTo4674(closedRingsUtm, utmCrs) },
			ringsUtm: closedRingsUtm,
			pixelCount: partPixelCount,
			approxAreaHa: Number((netAreaM2 / 10_000).toFixed(4)),
			meanNdviT0: component.meanNdviT0,
			meanNdviT1: component.meanNdviT1,
			meanDeltaNdvi: component.meanDeltaNdvi,
			representativePointUtm: [Number(representativeUtm[0].toFixed(2)), Number(representativeUtm[1].toFixed(2))],
			representativePoint4674: [Number(repLon.toFixed(7)), Number(repLat.toFixed(7))],
		});
	});

	return results;
}

// Vetoriza e ordena todos os componentes por área líquida decrescente (P1, P2, P3...)
export function vectorizeAllComponents(
	components: ReadonlyArray<ApprovedConnectedComponent>,
	grid: CanonicalGrid,
	simplifyToleranceM = 5.0,
): VectorizedFeaturePolygon[] {
	const all: VectorizedFeaturePolygon[] = [];
	for (const comp of components) {
		all.push(...vectorizeComponentToPolygons(comp, grid, simplifyToleranceM));
	}
	all.sort((a, b) => b.approxAreaHa - a.approxAreaHa);
	return all;
}
