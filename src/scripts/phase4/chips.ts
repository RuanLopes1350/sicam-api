// Recorte (chip) de cada amostra: tamanho, fuso UTM, polígono da AOI e janelas das cenas T0 e T1.
import { projectCoords } from '../../utils/geo/projRegistry.js';

const DAY_MS = 86_400_000;

// Fuso UTM Sul SIRGAS 2000 (EPSG 31977 a 31985 = zonas 17S a 25S) pelo meridiano
export function utmSridForLon(lon: number): number {
	const zone = Math.floor((lon + 180) / 6) + 1;
	return 31960 + zone;
}

// Quadrado de `sideM` metros centrado no ponto, como polígono GeoJSON em SIRGAS 2000 (fecha no primeiro ponto)
export function chipPolygon4674(center: [number, number], sideM: number, utmSrid: number): { type: 'Polygon'; coordinates: [number, number][][] } {
	const crs = `EPSG:${utmSrid}`;
	const [easting, northing] = projectCoords('EPSG:4674', crs, center[0], center[1]);
	const half = sideM / 2;
	const corners: Array<[number, number]> = [
		[easting - half, northing - half],
		[easting + half, northing - half],
		[easting + half, northing + half],
		[easting - half, northing + half],
	];
	const ring = corners.map(([e, n]) => projectCoords(crs, 'EPSG:4674', e, n));
	return { type: 'Polygon', coordinates: [[...ring, ring[0]!]] };
}

export interface SceneWindow {
	from: string;
	to: string;
}

function shifted(date: string, days: number): string {
	return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

// O polígono PRODES foi visto na imagem de `imageDate` e não na imagem de um ano antes. Então:
// - T1 (depois do desmate) fica de 20 dias antes a 60 dias depois dessa data;
// - T0 (antes do desmate) fica na mesma época do ano anterior, sempre antes de `imageDate` menos um ano.
export function sceneWindowsFor(imageDate: string): { t0: SceneWindow; t1: SceneWindow } {
	return {
		t1: { from: shifted(imageDate, -20), to: shifted(imageDate, 60) },
		t0: { from: shifted(imageDate, -425), to: shifted(imageDate, -365) },
	};
}
