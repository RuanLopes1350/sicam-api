import { describe, expect, it, vi } from 'vitest';
import type { CanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';

// Faz "ponto dentro do anel" sempre responder não, para forçar o caso em que nenhum pixel cai dentro do polígono
vi.mock('../src/utils/geo/core/ringGeometry.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/utils/geo/core/ringGeometry.js')>()),
	pointInRing: () => false,
}));

const { vectorizeComponentToPolygons } = await import('../src/utils/geo/core/vectorizer.js');

describe('ponto representativo sem pixel dentro do polígono', () => {
	it('usa um vértice do contorno', () => {
		const grid = {
			e0: 500000, n0: 8900000, e1: 500200, n1: 8900200, width: 20, height: 20, pixelCount: 400, pixelSizeM: 10, utmSrid: 31980,
		} as CanonicalGrid;
		const indices = [0, 1, 20, 21].map((offset) => 5 * 20 + 5 + offset);

		const [polygon] = vectorizeComponentToPolygons(
			{
				componentId: 1, featureClass: 'regrowth', pixelCount: 4, approxAreaHa: 0.04, meanNdviT0: 0.2, meanNdviT1: 0.6, meanDeltaNdvi: 0.4,
				bboxPx: [5, 5, 6, 6], pixelIndices: Uint32Array.from(indices),
			},
			grid,
			0,
		);

		expect(polygon!.ringsUtm[0]).toContainEqual(polygon!.representativePointUtm);
	});
});
