import { describe, expect, it } from 'vitest';
import type { CanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import type { ApprovedConnectedComponent } from '../src/utils/geo/core/connectedComponents.js';
import { vectorizeAllComponents, vectorizeComponentToPolygons } from '../src/utils/geo/core/vectorizer.js';

// Grade de 60x60 pixels de 10 m (sem AOI): só o que a vetorização usa
const WIDTH = 60;
const HEIGHT = 60;
const grid = {
	e0: 500000,
	n0: 8900000,
	e1: 500000 + WIDTH * 10,
	n1: 8900000 + HEIGHT * 10,
	width: WIDTH,
	height: HEIGHT,
	pixelCount: WIDTH * HEIGHT,
	pixelSizeM: 10,
	utmSrid: 31980,
} as CanonicalGrid;

// Monta um componente a partir de um texto desenhado: '#' é pixel do componente
function componentFromDrawing(drawing: string[], originCol = 5, originRow = 5): ApprovedConnectedComponent {
	const indices: number[] = [];
	drawing.forEach((line, rowOffset) => {
		[...line].forEach((char, colOffset) => {
			if (char === '#') indices.push((originRow + rowOffset) * WIDTH + originCol + colOffset);
		});
	});
	const cols = indices.map((index) => index % WIDTH);
	const rows = indices.map((index) => Math.trunc(index / WIDTH));
	return {
		componentId: 1,
		featureClass: 'regrowth',
		pixelCount: indices.length,
		approxAreaHa: indices.length * 0.01,
		meanNdviT0: 0.2,
		meanNdviT1: 0.6,
		meanDeltaNdvi: 0.4,
		bboxPx: [Math.min(...cols), Math.min(...rows), Math.max(...cols), Math.max(...rows)],
		pixelIndices: Uint32Array.from(indices),
	};
}

// Sorteio com semente fixa, para o teste dar sempre o mesmo resultado
function seededRandom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) % 4294967296;
		return state / 4294967296;
	};
}

function randomBlobDrawing(seed: number, size: number, density: number): string[] {
	const random = seededRandom(seed);
	return Array.from({ length: size }, () =>
		Array.from({ length: size }, () => (random() < density ? '#' : '.')).join(''),
	);
}

describe('vetorização de componentes', () => {
	it('um quadrado vira um polígono fechado com a área exata', () => {
		const square = componentFromDrawing(Array.from({ length: 6 }, () => '######'));

		const [polygon] = vectorizeComponentToPolygons(square, grid, 5);

		expect(polygon!.pixelCount).toBe(36);
		expect(polygon!.approxAreaHa).toBeCloseTo(0.36, 5);
		expect(polygon!.ringsUtm[0]).toHaveLength(5);
	});

	it('tolerância enorme não estraga a forma: cai para o contorno exato quando o simplificado deixa de ser simples', () => {
		const lShape = componentFromDrawing([
			'##########',
			'##########',
			'##########',
			'##########',
			'####......',
			'####......',
			'####......',
			'####......',
		]);

		for (const tolerance of [0, 5, 15, 40, 1000]) {
			const polygons = vectorizeComponentToPolygons(lShape, grid, tolerance);
			expect(polygons).toHaveLength(1);
			expect(polygons[0]!.pixelCount).toBe(lShape.pixelCount);
			const ring = polygons[0]!.ringsUtm[0]!;
			expect(ring[0]).toEqual(ring[ring.length - 1]);
		}
	});

	it('formas aleatórias com semente fixa sempre dão anéis fechados e conservam todos os pixels', () => {
		for (let seed = 1; seed <= 60; seed++) {
			const component = componentFromDrawing(randomBlobDrawing(seed, 28, 0.35 + (seed % 5) * 0.1));
			if (component.pixelCount === 0) continue;

			for (const tolerance of [0, 5, 30, 500]) {
				const polygons = vectorizeComponentToPolygons(component, grid, tolerance);

				expect(polygons.reduce((sum, polygon) => sum + polygon.pixelCount, 0)).toBe(component.pixelCount);
				for (const polygon of polygons) {
					for (const ring of polygon.ringsUtm) {
						expect(ring[0]).toEqual(ring[ring.length - 1]);
					}
				}
			}
		}
	});

	it('ordena todos os componentes pela maior área primeiro', () => {
		const small = componentFromDrawing(['##', '##']);
		const big = componentFromDrawing(Array.from({ length: 8 }, () => '########'), 20, 20);

		const all = vectorizeAllComponents([small, big], grid, 5);

		expect(all.map((polygon) => polygon.pixelCount)).toEqual([64, 4]);
	});
});

describe('sentido dos anéis (RFC 7946)', () => {
	function signedArea(ring: [number, number][]): number {
		let sum = 0;
		for (let i = 0; i < ring.length - 1; i++) {
			sum += ring[i]![0] * ring[i + 1]![1] - ring[i + 1]![0] * ring[i]![1];
		}
		return sum / 2;
	}

	it('exterior sai anti-horário e buraco sai horário', () => {
		const donut = componentFromDrawing([
			'########',
			'########',
			'###..###',
			'###..###',
			'########',
			'########',
		]);

		const [polygon] = vectorizeComponentToPolygons(donut, grid, 0);

		expect(polygon!.ringsUtm).toHaveLength(2);
		expect(signedArea(polygon!.ringsUtm[0]!)).toBeGreaterThan(0);
		expect(signedArea(polygon!.ringsUtm[1]!)).toBeLessThan(0);
	});
});
