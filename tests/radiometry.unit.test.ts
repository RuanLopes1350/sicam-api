import { describe, expect, it } from 'vitest';
import { dnToBoaReflectance, resolveBandAsset, resolveOpticalRadiometry } from '../src/utils/geo/core/radiometry.js';

// Item STAC fictício com uma banda vermelha; cada teste ajusta só o que quer provar
function item(overrides: { id?: string; properties?: Record<string, unknown>; band?: Record<string, unknown> | null } = {}) {
	return {
		id: overrides.id ?? 'cena-ficticia',
		properties: { datetime: '2024-07-01T00:00:00Z', ...overrides.properties },
		assets: {
			red: { href: 'https://earth-search.aws.element84.com/v1/red.tif', ...(overrides.band === null ? {} : { 'raster:bands': [overrides.band ?? {}] }) },
		},
	} as never;
}
const resolve = (stacItem: never, provider: 'aws_earth_search' | 'inpe_bdc' = 'aws_earth_search') => resolveOpticalRadiometry(stacItem, provider, 'RED');

describe('escolha do arquivo de cada banda', () => {
	it('acha o endereço de cada banda óptica e da máscara de nuvem, e recusa banda ausente', () => {
		const full = {
			id: 'x', properties: {},
			assets: Object.fromEntries(['blue', 'green', 'red', 'nir', 'scl'].map((key) => [key, { href: `https://earth-search.aws.element84.com/v1/${key}.tif` }])),
		} as never;

		for (const band of ['BLUE', 'GREEN', 'RED', 'NIR', 'SCL'] as const) {
			expect(resolveBandAsset(full, 'aws_earth_search', band).href).toContain('.tif');
		}
		expect(() => resolveBandAsset({ id: 'x', properties: {}, assets: {} } as never, 'aws_earth_search', 'RED')).toThrow('ausente');
		expect(() => resolveBandAsset({ id: 'x', properties: {} } as never, 'aws_earth_search', 'RED')).toThrow('ausente');
	});
});

describe('calibração radiométrica', () => {
	it('a flag do Earth Search manda: aplicada não subtrai de novo', () => {
		const result = resolve(item({ properties: { 'earthsearch:boa_offset_applied': true } }));

		expect(result).toMatchObject({ offsetFinal: 0, boaOffsetApplied: true, source: 'earthsearch_flag' });
	});

	it('flag falsa em baseline 4.00 ou mais aplica o offset (o do arquivo, se negativo, ou o padrão)', () => {
		const flag = { 'earthsearch:boa_offset_applied': false, 's2:processing_baseline': '05.00' };

		expect(resolve(item({ properties: flag, band: { scale: 0.0001, offset: -0.2 } }))).toMatchObject({ offsetFinal: -0.2, boaOffsetApplied: true });
		expect(resolve(item({ properties: flag, band: { scale: 0.0001, offset: 0.1 } }))).toMatchObject({ offsetFinal: -1000 * 0.0001 });
		expect(resolve(item({ properties: flag }))).toMatchObject({ offsetFinal: -1000 * 0.0001 });
	});

	it('flag falsa em baseline antiga ou desconhecida não aplica offset', () => {
		expect(resolve(item({ properties: { 'earthsearch:boa_offset_applied': false, 's2:processing_baseline': '03.00' } }))).toMatchObject({ offsetFinal: 0, boaOffsetApplied: false });
		expect(resolve(item({ properties: { 'earthsearch:boa_offset_applied': false } }))).toMatchObject({ boaOffsetApplied: false, source: 'earthsearch_flag' });
	});

	it('sem flag, usa a escala e o offset declarados no arquivo, com NoData do arquivo', () => {
		const result = resolve(item({ band: { scale: 0.0002, offset: -0.1, nodata: 65535 } }));

		expect(result).toMatchObject({ scale: 0.0002, offsetFinal: -0.1, boaOffsetApplied: true, source: 'stac_raster_bands' });
		expect(result.nodataValues).toEqual([0, 65535]);
		expect(resolve(item({ band: { scale: 0.0001, offset: 0 } })).boaOffsetApplied).toBe(false);
	});

	it('sem metadados do arquivo, decide pela baseline de processamento (propriedade, número ou identificador)', () => {
		expect(resolve(item({ properties: { 's2:processing_baseline': '05.09' } }))).toMatchObject({ boaOffsetApplied: true, source: 'processing_baseline' });
		expect(resolve(item({ properties: { 's2:processing_baseline': '02.14' } }))).toMatchObject({ offsetFinal: 0, boaOffsetApplied: false });
		expect(resolve(item({ properties: { 's2:processing_baseline': 4 } })).boaOffsetApplied).toBe(true);
		expect(resolve(item({ id: 'S2A_MSIL2A_20240701_N0510_R010' })).boaOffsetApplied).toBe(true);
	});

	it('no INPE BDC sem baseline, decide pela data do Sentinel-2 (a partir de 25/01/2022 há offset)', () => {
		const recent = item({ id: 'S2A_MSIL2A_20240701T000000', band: null });
		const old = item({ id: 'S2A_MSIL2A_20200701T000000', band: null, properties: { datetime: '2020-07-01T00:00:00Z' } });

		expect(resolve(recent, 'inpe_bdc')).toMatchObject({ boaOffsetApplied: true, source: 'processing_baseline' });
		expect(resolve(old, 'inpe_bdc')).toMatchObject({ offsetFinal: 0, boaOffsetApplied: false, source: 'inpe_bdc_default' });
	});

	it('sem nenhuma pista, usa a escala padrão sem offset, mesmo com escala inválida no arquivo', () => {
		expect(resolve(item())).toMatchObject({ scale: 0.0001, offsetFinal: 0, source: 'default_scale' });
		expect(resolve(item({ band: { scale: Number.NaN, nodata: Number.NaN } }))).toMatchObject({ scale: 0.0001, source: 'default_scale' });
	});
});

describe('conversão de DN para reflectância', () => {
	const calibration = { scale: 0.0001, offsetFinal: -0.1, nodataValues: [0, 65535], boaOffsetApplied: true, source: 'stac_raster_bands' } as const;

	it('converte, limita entre 0 e 1 e devolve NaN para NoData e valores inválidos', () => {
		expect(dnToBoaReflectance(3000, calibration)).toBeCloseTo(0.2, 6);
		expect(dnToBoaReflectance(500, calibration)).toBe(0);
		expect(dnToBoaReflectance(20000, calibration)).toBe(1);
		expect(dnToBoaReflectance(65535, calibration)).toBeNaN();
		expect(dnToBoaReflectance(Number.NaN, calibration)).toBeNaN();
	});
});
