import type { GeoTIFFImage } from 'geotiff';
import { INPE_BDC_ALBERS_CODE } from './projRegistry.js';

// Código usado pelo GeoTIFF para dizer "sistema definido pelo usuário" (não é um EPSG de verdade)
const USER_DEFINED_CODE = 32767;

function isUsableEpsg(code: unknown): code is number {
	return typeof code === 'number' && Number.isInteger(code) && code > 1000 && code !== USER_DEFINED_CODE;
}

// Descobre em que sistema de coordenadas a imagem está, tentando nesta ordem:
// 1. o código projetado do cabeçalho, 2. o código geográfico do cabeçalho,
// 3. o EPSG que o catálogo STAC informou, 4. Albers do INPE (se for do INPE), 5. WGS 84.
export function resolveGeoTiffCrs(
	image: GeoTIFFImage,
	catalogEpsg: unknown,
	isInpeBdc: boolean,
): string {
	const geoKeys = image.getGeoKeys();
	if (isUsableEpsg(geoKeys?.ProjectedCSTypeGeoKey)) {
		return `EPSG:${geoKeys.ProjectedCSTypeGeoKey}`;
	}
	if (isUsableEpsg(geoKeys?.GeographicTypeGeoKey)) {
		return `EPSG:${geoKeys.GeographicTypeGeoKey}`;
	}
	if (isUsableEpsg(catalogEpsg)) {
		return `EPSG:${catalogEpsg}`;
	}
	return isInpeBdc ? INPE_BDC_ALBERS_CODE : 'EPSG:4326';
}
