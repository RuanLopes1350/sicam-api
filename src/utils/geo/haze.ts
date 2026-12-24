// Fumaça e névoa finas não aparecem na máscara de nuvem do Sentinel-2 (SCL) nem no percentual de nuvem do catálogo,
// mas derrubam o NDVI a ponto de a mata em pé parecer desmatada. Elas se denunciam no azul: água, mata e sombra
// quase não refletem essa cor no ar limpo, então, com fumaça, nem os pixels mais escuros da região ficam escuros.
import type { AoiPolygonGeoJson } from '../validation/caseValidation.js';
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { readBandWindow } from './core/cogBandReader.js';
import { dnToBoaReflectance, resolveBandAsset, resolveOpticalRadiometry } from './core/radiometry.js';
import { ensureProjDefinitions, projectCoords } from './projRegistry.js';
import type { NormalizedStacItem } from './stacClient.js';

// Reflectância do pixel escuro a partir da qual há fumaça. Medido em 9 janelas do tile 20LPN:
// ar limpo entre 0,012 e 0,045 e dias de fumaça entre 0,102 e 0,154
export const HAZE_MIN_DARK_BLUE = 0.08;
// Posição do pixel escuro: só 2% da janela são mais escuros que ele
const DARK_FRACTION = 0.02;
// Quanto a janela avança além da AOI: precisa ser grande o bastante para ter água, mata ou sombra
const WINDOW_MARGIN_M = 2400;

// Recebe a reflectância azul (0 a 1) dos pixels da região; NaN é pixel sem dado
export function isHazy(blue: ArrayLike<number>): boolean {
	const valid = Float32Array.from(blue)
		.filter((value) => !Number.isNaN(value))
		.sort();
	return valid.length > 0 && valid[Math.floor(valid.length * DARK_FRACTION)]! >= HAZE_MIN_DARK_BLUE;
}

// Cantos, em UTM, da janela em volta da AOI
function windowCorners(aoiGeoJson: AoiPolygonGeoJson, utmCrs: string): Array<[number, number]> {
	const points = aoiGeoJson.coordinates[0]!.map(([lon, lat]) => projectCoords('EPSG:4674', utmCrs, lon!, lat!));
	const xs = points.map((point) => point[0]!);
	const ys = points.map((point) => point[1]!);
	const west = Math.min(...xs) - WINDOW_MARGIN_M;
	const east = Math.max(...xs) + WINDOW_MARGIN_M;
	const south = Math.min(...ys) - WINDOW_MARGIN_M;
	const north = Math.max(...ys) + WINDOW_MARGIN_M;
	return [
		[west, south],
		[east, south],
		[east, north],
		[west, north],
	];
}

// Lê só a banda azul, em volta da AOI, dos tiles de uma passagem do satélite
export async function isAoiHazy(params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	items: ReadonlyArray<NormalizedStacItem>;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<boolean> {
	ensureProjDefinitions();
	const utmCrs = `EPSG:${params.utmSrid}`;
	const boundaryPointsUtm = windowCorners(params.aoiGeoJson, utmCrs);

	const blue: number[] = [];
	for (const item of params.items) {
		const read = await readBandWindow({
			href: resolveBandAsset(item.raw, item.provider, 'BLUE').href,
			utmCrs,
			sirgasUtmSrid: params.utmSrid,
			boundaryPointsUtm,
			item: item.raw,
			provider: item.provider,
			safeFetchOptions: { timeoutMs: 25_000, ...params.safeFetchOptions },
		});
		if (!read) {
			continue;
		}
		const calibration = resolveOpticalRadiometry(item.raw, item.provider, 'BLUE');
		for (const value of read.sampled.data) {
			blue.push(dnToBoaReflectance(Number(value), calibration));
		}
	}
	return isHazy(blue);
}
