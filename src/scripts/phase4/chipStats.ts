// Verificações simples sobre as bandas guardadas de um recorte.
import type { CanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { projectCoords } from '../../utils/geo/projRegistry.js';
import { rasterizePolygonScanline } from '../../utils/geo/sclAnalyzer.js';
import type { SceneBandsLite } from './chipCache.js';
import type { GeoJsonGeometry } from './labelTypes.js';

// Classes SCL sem informação útil de vegetação: sem dado (0), saturado (1), sombra de nuvem (3), nuvem (8, 9), cirro (10) e neve (11)
const UNUSABLE_SCL = new Set([0, 1, 3, 8, 9, 10, 11]);

// NDVI médio dos pixels úteis dentro da AOI; null se não houver nenhum
export function meanNdviInAoi(bands: SceneBandsLite, aoiMask: Uint8Array): number | null {
	let sum = 0;
	let count = 0;
	for (let i = 0; i < aoiMask.length; i++) {
		if (aoiMask[i] !== 1 || UNUSABLE_SCL.has(bands.scl[i]!)) continue;
		const red = bands.red[i]!;
		const nir = bands.nir[i]!;
		const total = nir + red;
		if (!Number.isFinite(total) || total <= 0) continue;
		sum += (nir - red) / total;
		count++;
	}
	return count === 0 ? null : sum / count;
}

// Mata estável: NDVI médio alto nas duas datas (serve para confirmar um controle negativo)
export function isStableForest(t0: number | null, t1: number | null, minNdvi: number): boolean {
	return t0 !== null && t1 !== null && t0 >= minNdvi && t1 >= minNdvi;
}

// Máscara (1 dentro, 0 fora) de um polígono ou multipolígono em SIRGAS 2000 sobre a grade de 10 m
export function geometryMask(geometry: GeoJsonGeometry, grid: CanonicalGrid): Uint8Array {
	const crs = `EPSG:${grid.utmSrid}`;
	const polygons = (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates) as number[][][][];
	const mask = new Uint8Array(grid.pixelCount);
	for (const polygon of polygons) {
		// Só o anel externo: os buracos dos polígonos de desmatamento são irrelevantes na escala de 10 m
		const ring = polygon[0]!.map(([lon, lat]) => projectCoords('EPSG:4674', crs, lon!, lat!) as [number, number]);
		const part = rasterizePolygonScanline(ring, {
			e0: grid.e0,
			n0: grid.n0,
			e1: grid.e1,
			n1: grid.n1,
			width: grid.width,
			height: grid.height,
			cellSizeM: 10,
			utmSrid: grid.utmSrid,
		});
		for (let i = 0; i < part.length; i++) {
			if (part[i] === 1) mask[i] = 1;
		}
	}
	return mask;
}
