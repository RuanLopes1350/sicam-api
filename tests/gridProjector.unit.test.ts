import { describe, expect, it } from 'vitest';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { createLatticeRowProjector } from '../src/utils/geo/core/gridProjector.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

describe('gridProjector - reprojeção por malha interpolada', () => {
	// AOI de ~8 km sobre a divisa dos fusos 19/20 (66°W); grade em SIRGAS UTM 20S, tile em UTM 19S
	const aoi = {
		type: 'Polygon' as const,
		coordinates: [
			[
				[-66.04, -9.9],
				[-65.96, -9.9],
				[-65.96, -9.84],
				[-66.04, -9.84],
				[-66.04, -9.9],
			],
		] as [number, number][][],
	};

	it('mantém erro máximo < 0,5 m contra proj4 exato (UTM 20S -> WGS84 UTM 19S)', () => {
		const grid = createCanonicalGrid(aoi, 31980);
		const proj = createLatticeRowProjector(grid, 'EPSG:31980', 'EPSG:32719');
		const x = new Float64Array(grid.width);
		const y = new Float64Array(grid.width);
		let maxErr = 0;
		for (const r of [0, 1, 31, 32, 33, 500, grid.height - 2, grid.height - 1]) {
			proj.fillRow(r, x, y);
			for (const c of [0, 1, 31, 32, 33, 700, grid.width - 2, grid.width - 1]) {
				const e = grid.e0 + (c + 0.5) * 10;
				const n = grid.n1 - (r + 0.5) * 10;
				const [ex, ey] = projectCoords('EPSG:31980', 'EPSG:32719', e, n);
				maxErr = Math.max(maxErr, Math.hypot(x[c]! - ex, y[c]! - ey));
			}
		}
		expect(maxErr).toBeLessThan(0.5);
	});

	it('funciona em grades menores que o passo da malha', () => {
		const grid = createCanonicalGrid(aoi, 31980, 8_000_000);
		const proj = createLatticeRowProjector(grid, 'EPSG:31980', 'EPSG:32719', 100000);
		const x = new Float64Array(grid.width);
		const y = new Float64Array(grid.width);
		proj.fillRow(10, x, y);
		expect(Number.isFinite(x[5]!) && Number.isFinite(y[5]!)).toBe(true);
	});

	it('grade de uma coluna ou de uma linha só (sem o que interpolar) devolve o próprio ponto', () => {
		const tiny = { ...createCanonicalGrid(aoi, 31980, 8_000_000), width: 1, height: 1, pixelCount: 1 };
		const proj = createLatticeRowProjector(tiny, 'EPSG:31980', 'EPSG:32719');
		const x = new Float64Array(1);
		const y = new Float64Array(1);

		proj.fillRow(0, x, y);

		const [ex, ey] = projectCoords('EPSG:31980', 'EPSG:32719', tiny.e0 + 5, tiny.n1 - 5);
		expect(Math.hypot(x[0]! - ex, y[0]! - ey)).toBeLessThan(0.5);
	});

	it('malha com passo maior que a grade e uma só linha', () => {
		const flat = { ...createCanonicalGrid(aoi, 31980, 8_000_000), height: 1, pixelCount: 0 };
		flat.pixelCount = flat.width;
		const proj = createLatticeRowProjector(flat, 'EPSG:31980', 'EPSG:32719', 16);
		const x = new Float64Array(flat.width);
		const y = new Float64Array(flat.width);

		proj.fillRow(0, x, y);

		expect(Number.isFinite(x[flat.width - 1]!)).toBe(true);
	});
});
