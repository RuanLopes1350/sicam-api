import { describe, expect, it } from 'vitest';
import { renderAccessSketchSvg } from '../src/utils/geo/cartography/accessSketch.js';
import { type IbgeInsetInput, renderIbgeInsetMapSvg } from '../src/utils/geo/cartography/insetMapSvg.js';
import type { OsmRoad } from '../src/utils/geo/osmRoadsClient.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

// Quadrado de ~4 km de lado em graus, perto de Vilhena (RO)
const square = (lon: number, lat: number, size: number): [number, number][] => [
	[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat],
];

describe('encarte do município', () => {
	const base: IbgeInsetInput = {
		widthMm: 60, heightMm: 40, stateUf: 'RO', stateName: 'Rondônia',
		stateGeom: { type: 'Polygon', coordinates: [square(-61, -13, 2)] },
		municipalities: [{ ibgeCode: '1100304', name: 'Vilhena', geom: { type: 'Polygon', coordinates: [square(-60.5, -12.8, 0.5)] } }],
		primaryMunicipalityIbge: '1100304', primaryMunicipalityName: 'Vilhena', aoiCenterLonLat: [-60.3, -12.6],
	};

	it('destaca o município principal, desenha os outros e escreve o título e o subtítulo', () => {
		const svg = renderIbgeInsetMapSvg({
			...base,
			municipalities: [...base.municipalities, { ibgeCode: '1100999', name: 'Outro', geom: { type: 'MultiPolygon', coordinates: [[square(-60, -12.5, 0.3)]] } }],
		});

		expect(svg).toContain('fill="#CBD5E1"');
		expect(svg).toContain('fill="#E2E8F0"');
		expect(svg).toContain('Rondônia (RO)');
		expect(svg).toContain('Município: Vilhena');
	});

	it('ignora município sem anel desenhável e anel curto demais', () => {
		const svg = renderIbgeInsetMapSvg({
			...base,
			municipalities: [{ ibgeCode: '1', name: 'Sem anel', geom: { type: 'Polygon', coordinates: [[[-60, -12], [-60.1, -12]]] } }],
		});

		expect(svg).not.toContain('fill="#CBD5E1"');
	});

	it('sem municípios, o contorno do estado ganha preenchimento; sem contorno, nada é desenhado', () => {
		const filled = renderIbgeInsetMapSvg({ ...base, municipalities: [] });
		const empty = renderIbgeInsetMapSvg({ ...base, municipalities: [], stateGeom: null });

		expect(filled).toContain('fill="#E2E8F0" fill-rule="evenodd" stroke="#475569"');
		expect(empty).not.toContain('stroke="#475569"');
	});

	it('título muda conforme o que se conhece: só a sigla, ou nada', () => {
		const onlyUf = renderIbgeInsetMapSvg({ ...base, stateName: null, primaryMunicipalityName: null });
		const nameWithoutUf = renderIbgeInsetMapSvg({ ...base, stateUf: null });
		const nothing = renderIbgeInsetMapSvg({ ...base, stateName: null, stateUf: null });

		expect(onlyUf).toContain('UF: RO');
		expect(onlyUf).toContain('Localização da AOI');
		expect(nameWithoutUf).toContain('>Rondônia<');
		expect(nothing).toContain('Brasil / SIRGAS 2000');
	});

	it('sem município principal informado, todos saem como "outros"', () => {
		const svg = renderIbgeInsetMapSvg({ ...base, primaryMunicipalityIbge: null });

		expect(svg).not.toContain('fill="#CBD5E1"');
	});
});

describe('croqui de acesso', () => {
	const CENTER: [number, number] = [-60.1, -12.7];
	const [e, n] = projectCoords('EPSG:4674', 'EPSG:31980', CENTER[0], CENTER[1]);
	const sketch = (roads: readonly OsmRoad[] | null, halfSizeM = 2000) =>
		renderAccessSketchSvg({
			roads,
			bboxUtm: [e - halfSizeM, n - halfSizeM, e + halfSizeM, n + halfSizeM],
			utmSrid: 31980,
			aoiRings4674: [square(CENTER[0] - 0.0005, CENTER[1] - 0.0005, 0.001)],
			widthMm: 80,
			heightMm: 60,
		});
	const road = (ref: string | null, cls: OsmRoad['cls'] = 'major', lonOffset = 0): OsmRoad => ({
		cls, ref, name: null, coords: [[CENTER[0] - 0.005 + lonOffset, CENTER[1]], [CENTER[0] + lonOffset, CENTER[1] + 0.0001], [CENTER[0] + 0.005 + lonOffset, CENTER[1]]],
	});

	it('avisa quando a base viária está indisponível ou vazia', () => {
		expect(sketch(null)).toContain('indisponível no momento');
		expect(sketch([])).toContain('Sem vias mapeadas');
	});

	it('rotula no máximo 8 rodovias, sem repetir a mesma referência e sem rotular trilhas', () => {
		const roads = [
			road(null, 'local'),
			road('TRILHA', 'track'),
			road('RO-100', 'secondary'),
			...Array.from({ length: 12 }, (_, i) => road(`RO-${100 + i}`, 'major', (i - 6) * 0.0001)),
		];

		const svg = sketch(roads);

		expect((svg.match(/font-weight="700">RO-/g) ?? []).length).toBe(8);
		expect(svg).not.toContain('>TRILHA<');
	});

	it('não rotula via cujo meio está perto demais da borda', () => {
		const farAway = { cls: 'major', ref: 'RO-999', name: null, coords: [[CENTER[0] + 0.0185, CENTER[1]], [CENTER[0] + 0.0186, CENTER[1]]] } as OsmRoad;

		expect(sketch([farAway])).not.toContain('>RO-999<');
	});

	it('área pequena demais para as barras de escala usa a menor delas (500 m)', () => {
		expect(sketch([road('RO-1')], 500)).toContain('500 m');
	});
});
