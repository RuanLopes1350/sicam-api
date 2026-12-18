import { describe, expect, it } from 'vitest';
import { brandHeaderHtml } from '../src/utils/geo/cartography/brand.js';
import { listPerimeterVertices, listPlateVertices } from '../src/utils/geo/cartography/plateAnnex.js';
import { formatDmsCoordinate, formatDmsPrecise } from '../src/utils/geo/cartography/scaleAndLayout.js';
import { formatScaleDistanceLabel } from '../src/utils/geo/cartography/scaleBarSvg.js';
import { computeForestCover } from '../src/utils/geo/core/forestCover.js';
import { applyTemporalRule } from '../src/utils/geo/core/temporalRule.js';
import { escapeHtml } from '../src/utils/helpers/sanitizer.js';
import { normalizeCpfCnpj } from '../src/utils/validation/documentValidation.js';

describe('texto e formatação', () => {
	it('escapa os cinco caracteres perigosos do HTML', () => {
		expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
	});

	it('rótulos da barra de escala: inteiros ficam sem casas, quebrados usam vírgula', () => {
		expect(formatScaleDistanceLabel(500)).toBe('500 m');
		expect(formatScaleDistanceLabel(2.5)).toBe('2,5 m');
		expect(formatScaleDistanceLabel(2000)).toBe('2 km');
		expect(formatScaleDistanceLabel(1500)).toBe('1,5 km');
	});

	it('coordenadas em graus: hemisférios norte e leste usam N e E', () => {
		expect(formatDmsCoordinate(12.5, 'lat')).toBe(`12°30'00"N`);
		expect(formatDmsCoordinate(60.25, 'lon')).toBe(`60°15'00"E`);
		expect(formatDmsPrecise(12.5, 'lat')).toContain('N');
		expect(formatDmsPrecise(60.25, 'lon')).toContain('E');
	});

	it('cabeçalho da marca: sem marca ou marca padrão não desenha nada; com logo e subtítulo desenha os dois', () => {
		expect(brandHeaderHtml(null, 8)).toBe('');
		expect(brandHeaderHtml({ name: 'SICAM', subtitle: null, logoDataUri: null }, 8)).toBe('');

		const full = brandHeaderHtml({ name: 'Batalhão', subtitle: 'Subtítulo', logoDataUri: 'data:image/png;base64,AA==' }, 8);
		expect(full).toContain('<img');
		expect(full).toContain('Subtítulo');

		const nameOnly = brandHeaderHtml({ name: 'Batalhão', subtitle: null, logoDataUri: null }, 8);
		expect(nameOnly).not.toContain('<img');
		expect(nameOnly).toContain('Batalhão');
	});
});

describe('CPF: dígitos verificadores com resto menor que 2 valem zero', () => {
	it('aceita os dois casos (primeiro e segundo dígito)', () => {
		// Números fictícios gerados só pela conta dos dígitos verificadores
		expect(normalizeCpfCnpj('00000007102')).toBe('000.000.071-02');
		expect(normalizeCpfCnpj('00000004340')).toBe('000.000.043-40');
	});
});

describe('regra temporal', () => {
	it('intervalos com o mesmo ano de perda saem ordenados pelo último ano com mata', () => {
		const result = applyTemporalRule([
			{ year: 2020, mask: Uint8Array.from([2, 0]) },
			{ year: 2021, mask: Uint8Array.from([0, 2]) },
			{ year: 2022, mask: Uint8Array.from([1, 1]) },
		]);

		expect(result.intervals.map((interval) => [interval.lastForestYear, interval.firstClearedYear])).toEqual([[2020, 2022], [2021, 2022]]);
	});
});

describe('cobertura de mata', () => {
	const scene = (red: number[], nir: number[], scl: number[]) => ({ red: Float32Array.from(red), nir: Float32Array.from(nir), scl: Uint8Array.from(scl) });

	it('pixel com vermelho ou infravermelho inválido (NaN) não conta como observado', () => {
		const result = computeForestCover({ scene: scene([Number.NaN, 0.05], [0.5, Number.NaN], [4, 4]), aoiMask: Uint8Array.from([1, 1]), ndviForestMin: 0.5 });

		expect(result).toMatchObject({ aoiTotalPixels: 2, validPixels: 0, forestCoverPct: 0, validPct: 0 });
	});

	it('AOI vazia não gera divisão por zero', () => {
		const result = computeForestCover({ scene: scene([0.1], [0.5], [4]), aoiMask: Uint8Array.from([0]), ndviForestMin: 0.5 });

		expect(result).toMatchObject({ aoiTotalPixels: 0, validPct: 0, forestCoverPct: 0 });
	});
});

describe('vértices do perímetro', () => {
	const point = (lon: number, lat: number): [number, number] => [lon, lat];
	const square = [point(-60, -12), point(-59.9, -12), point(-59.9, -11.9), point(-60, -11.9)];

	it('anel fechado perde o ponto repetido; anel aberto é usado como veio', () => {
		const closed = listPerimeterVertices({ type: 'Polygon', coordinates: [[...square, square[0]!]] } as never, 31980);
		const open = listPerimeterVertices({ type: 'Polygon', coordinates: [square] } as never, 31980);

		expect(closed).toHaveLength(4);
		expect(open).toHaveLength(4);
	});

	it('dano com várias partes numera as partes (D1-V1, D2-V1); com uma parte só usa D-V1', () => {
		const ring = [...square, square[0]!];
		const bundle = (parts: number) => ({ aoiGeoJson: { type: 'Polygon', coordinates: [ring] }, utmSrid: 31980, damage: { geoJson: { type: 'MultiPolygon', coordinates: Array.from({ length: parts }, () => [ring]) } } }) as never;

		expect(listPlateVertices(bundle(2)).map((vertex) => vertex.label).filter((label) => label.endsWith('-V1')).slice(0, 3)).toEqual(['D1-V1', 'D2-V1', 'L-V1']);
		expect(listPlateVertices(bundle(1))[0]!.label).toBe('D-V1');
	});
});
