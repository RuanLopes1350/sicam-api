import { describe, expect, it } from 'vitest';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { isEquivalentUtmZone, projectCoords } from '../src/utils/geo/projRegistry.js';

describe('conversão de coordenadas', () => {
	it('mesmo sistema nos dois lados devolve o ponto sem mexer', () => {
		expect(projectCoords('EPSG:31980', 'EPSG:31980', 500000, 8600000)).toEqual([500000, 8600000]);
	});

	it('de graus para UTM e de volta mantém a posição', () => {
		const [east, north] = projectCoords('EPSG:4674', 'EPSG:31980', -60.1, -12.7);
		const [lon, lat] = projectCoords('EPSG:31980', 'EPSG:4674', east, north);

		expect(lon).toBeCloseTo(-60.1, 6);
		expect(lat).toBeCloseTo(-12.7, 6);
	});
});

describe('fusos UTM equivalentes entre SIRGAS 2000 e WGS 84', () => {
	it('mesmo código é equivalente', () => {
		expect(isEquivalentUtmZone(31980, 'EPSG:31980')).toBe(true);
	});

	it('hemisfério sul: SIRGAS 31977 a 31985 corresponde a WGS 84 327xx (fuso = código menos 31960)', () => {
		expect(isEquivalentUtmZone(31980, 'EPSG:32720')).toBe(true);
		expect(isEquivalentUtmZone(31980, 'EPSG:32721')).toBe(false);
		expect(isEquivalentUtmZone(31980, 'EPSG:32620')).toBe(false);
	});

	it('hemisfério norte: SIRGAS 31965 a 31976 corresponde a WGS 84 326xx (fuso = código menos 31954)', () => {
		expect(isEquivalentUtmZone(31970, 'EPSG:32616')).toBe(true);
		expect(isEquivalentUtmZone(31970, 'EPSG:32617')).toBe(false);
		expect(isEquivalentUtmZone(31970, 'EPSG:32716')).toBe(false);
	});

	it('sistema que não é UTM do WGS 84, ou código SIRGAS fora das faixas, não é equivalente', () => {
		expect(isEquivalentUtmZone(31980, 'EPSG:4326')).toBe(false);
		expect(isEquivalentUtmZone(4674, 'EPSG:32720')).toBe(false);
	});
});

describe('grade canônica', () => {
	it('recusa polígono sem anel ou com anel curto demais', () => {
		const tooShort = { type: 'Polygon', coordinates: [[[-60, -12], [-59.9, -12], [-60, -12]]] } as never;
		const noRing = { type: 'Polygon', coordinates: [] } as never;

		expect(() => createCanonicalGrid(tooShort, 31980)).toThrow('Polígono da AOI inválido');
		expect(() => createCanonicalGrid(noRing, 31980)).toThrow('Polígono da AOI inválido');
	});
});
