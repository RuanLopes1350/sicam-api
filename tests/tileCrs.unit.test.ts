import type { GeoTIFFImage } from 'geotiff';
import { describe, expect, it } from 'vitest';
import { INPE_BDC_ALBERS_CODE } from '../src/utils/geo/projRegistry.js';
import { resolveGeoTiffCrs } from '../src/utils/geo/tileCrs.js';

const imageWithKeys = (keys: Record<string, unknown> | null) => ({ getGeoKeys: () => keys }) as unknown as GeoTIFFImage;

describe('sistema de coordenadas da imagem', () => {
	it('prefere o código projetado do cabeçalho, depois o geográfico', () => {
		expect(resolveGeoTiffCrs(imageWithKeys({ ProjectedCSTypeGeoKey: 32720, GeographicTypeGeoKey: 4326 }), 4674, true)).toBe('EPSG:32720');
		expect(resolveGeoTiffCrs(imageWithKeys({ GeographicTypeGeoKey: 4326 }), 4674, true)).toBe('EPSG:4326');
	});

	it('ignora código "definido pelo usuário", pequeno demais, decimal ou que não é número', () => {
		const keys = { ProjectedCSTypeGeoKey: 32767, GeographicTypeGeoKey: 999 };

		expect(resolveGeoTiffCrs(imageWithKeys(keys), 32721, false)).toBe('EPSG:32721');
		expect(resolveGeoTiffCrs(imageWithKeys({ ProjectedCSTypeGeoKey: 32720.5 }), '32721', false)).toBe('EPSG:4326');
	});

	it('sem código no cabeçalho usa o do catálogo, depois Albers do INPE, depois WGS 84', () => {
		expect(resolveGeoTiffCrs(imageWithKeys(null), 32720, false)).toBe('EPSG:32720');
		expect(resolveGeoTiffCrs(imageWithKeys({}), null, true)).toBe(INPE_BDC_ALBERS_CODE);
		expect(resolveGeoTiffCrs(imageWithKeys({}), undefined, false)).toBe('EPSG:4326');
	});
});
