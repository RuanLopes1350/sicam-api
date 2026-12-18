// Imagem GeoTIFF de mentira para testes unitários: nenhuma rede, nenhum arquivo.
// O teste troca o `fromCustomClient` do pacote geotiff para devolver o resultado de `buildFakeGeoTiffImage`.
import { ensureProjDefinitions, projectCoords } from '../../src/utils/geo/projRegistry.js';
import type { AoiPolygonGeoJson } from '../../src/utils/validation/caseValidation.js';

ensureProjDefinitions();

// Centro da área de teste (Rondônia, zona UTM 20 sul) e a mesma posição em UTM
export const CENTER_LON = -63;
export const CENTER_LAT = -12;
export const UTM_SRID = 31980;
export const [CENTER_E, CENTER_N] = projectCoords('EPSG:4674', `EPSG:${UTM_SRID}`, CENTER_LON, CENTER_LAT) as [number, number];

// Quadrado (ou retângulo) em volta do centro, em graus
export function aoiAround(halfLon: number, halfLat: number): AoiPolygonGeoJson {
	const [w, e] = [CENTER_LON - halfLon, CENTER_LON + halfLon];
	const [s, n] = [CENTER_LAT - halfLat, CENTER_LAT + halfLat];
	return { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] };
}

// Como pedir uma imagem de mentira: em que sistema de coordenadas está e que pedaço da área cobre
export interface FakeImageSpec {
	crs: string;
	geoKeys: Record<string, number>;
	// Limites em metros UTM, relativos ao centro da área
	extent: { west: number; east: number; south: number; north: number };
	// Valor do pixel; recebe a coluna e a linha da imagem inteira
	valueAt: (col: number, row: number) => number;
	// Valor "sem dado" informado pelo arquivo (null = o arquivo não informa)
	noData?: number | null;
	// Se verdadeiro, a leitura do recorte volta sem nenhuma banda
	emptyRead?: boolean;
}

export function buildFakeGeoTiffImage(spec: FakeImageSpec) {
	const { west, east, south, north } = spec.extent;
	const corners = [
		[CENTER_E + west, CENTER_N + south],
		[CENTER_E + east, CENTER_N + south],
		[CENTER_E + east, CENTER_N + north],
		[CENTER_E + west, CENTER_N + north],
	].map(([e, n]) => projectCoords(`EPSG:${UTM_SRID}`, spec.crs, e!, n!));
	const xs = corners.map((corner) => corner[0]!);
	const ys = corners.map((corner) => corner[1]!);
	const xMin = Math.min(...xs);
	const yMax = Math.max(...ys);
	const resolution = spec.crs === 'EPSG:4326' ? 0.0001 : 10;
	const width = Math.ceil((Math.max(...xs) - xMin) / resolution);
	const height = Math.ceil((yMax - Math.min(...ys)) / resolution);

	return {
		getGeoKeys: () => spec.geoKeys,
		getWidth: () => width,
		getHeight: () => height,
		getOrigin: () => [xMin, yMax],
		getResolution: () => [resolution, -resolution],
		getGDALNoData: () => spec.noData ?? null,
		readRasters: async ({ window }: { window: [number, number, number, number] }) => {
			if (spec.emptyRead) return [];
			const [x0, y0, x1, y1] = window;
			const data = new Uint16Array((x1 - x0) * (y1 - y0));
			for (let row = y0; row < y1; row++) {
				for (let col = x0; col < x1; col++) {
					data[(row - y0) * (x1 - x0) + (col - x0)] = spec.valueAt(col, row);
				}
			}
			return [data];
		},
	};
}
