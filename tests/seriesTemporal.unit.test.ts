import { describe, expect, it } from 'vitest';
import { formatDmsPrecise, utmZoneLabelFromSrid } from '../src/utils/geo/cartography/scaleAndLayout.js';
import { buildTemporalSheets, type SheetCommon } from '../src/utils/geo/cartography/seriesPlates.js';
import { renderAccessSketchSvg } from '../src/utils/geo/cartography/accessSketch.js';
import { parseOverpassRoads } from '../src/utils/geo/osmRoadsClient.js';
import { buildMainSheet } from '../src/utils/geo/cartography/seriesPlates.js';
import { renderTemporalPanelSvg } from '../src/utils/geo/cartography/seriesTemporalPanel.js';

describe('quadro temporal e coordenadas da carta-imagem', () => {
	it('formata graus/min/seg com decimais como nas cartas de campo', () => {
		expect(formatDmsPrecise(-9.821019, 'lat', 4)).toBe(`9° 49' 15,6684" S`);
		expect(formatDmsPrecise(-65.006568, 'lon', 2)).toBe(`65° 00' 23,64" W`);
		expect(formatDmsPrecise(-12.9999999, 'lat', 2)).toBe(`13° 00' 0,00" S`);
	});

	it('rotula o fuso SIRGAS 2000 UTM pelo EPSG', () => {
		expect(utmZoneLabelFromSrid(31980)).toBe('Zona 20S');
		expect(utmZoneLabelFromSrid(31982)).toBe('Zona 22S');
		expect(utmZoneLabelFromSrid(31970)).toBe('Zona 16N');
		expect(utmZoneLabelFromSrid(4326)).toBe('EPSG:4326');
	});

	it('painel traz etiqueta, escala, norte e coordenadas geográficas', () => {
		const svg = renderTemporalPanelSvg({
			jpegDataUri: 'data:image/jpeg;base64,AAAA',
			widthPx: 500,
			heightPx: 600,
			bboxUtm: [812000, 8592000, 814500, 8595000],
			utmSrid: 31980,
			aoiRings4674: [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]],
			label: 'Sentinel-2 · 14/08/2025',
			subLabel: 'Mata na AOI 92%',
			nameForClip: 't2025',
		});
		expect(svg).toContain('Sentinel-2 · 14/08/2025');
		expect(svg).toMatch(/500 m|1 km/);
		expect(svg).toMatch(/°\d{2}'\d{2}&quot;W/);
		expect(svg).toContain('>N</text>');
	});

	it('estradas e limites são recortados na área da imagem (não aparecem fora do mapa)', () => {
		const svg = renderTemporalPanelSvg({
			jpegDataUri: 'data:image/jpeg;base64,AAAA',
			widthPx: 500,
			heightPx: 600,
			bboxUtm: [812000, 8592000, 814500, 8595000],
			utmSrid: 31980,
			aoiRings4674: [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]],
			label: 'x',
			nameForClip: 'main',
			roads: [{ cls: 'major', name: null, ref: null, coords: [[-60.2, -12.715], [-60.0, -12.715]] }],
		});

		expect(svg).toContain('<clipPath id="clip-main"><rect x="0" y="0" width="500" height="600"/></clipPath>');
		expect(svg).toContain('<g clip-path="url(#clip-main)">');
	});

	it('o contorno do desmatamento detectado vem cinza tracejado, com fio branco por baixo, recortado na imagem', () => {
		const base = {
			jpegDataUri: 'data:image/jpeg;base64,AAAA', widthPx: 500, heightPx: 600, bboxUtm: [812000, 8592000, 814500, 8595000] as [number, number, number, number], utmSrid: 31980,
			aoiRings4674: [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]] as Array<Array<[number, number]>>,
			label: 'x', nameForClip: 'main',
		};

		const withOutline = renderTemporalPanelSvg({ ...base, detectedRings4674: base.aoiRings4674 });
		expect(withOutline).toContain('data-role="detected"');
		expect(withOutline).toContain('data-role="detected-halo"');
		expect(withOutline).toContain('stroke="#475569"');
		expect(withOutline).toContain('stroke-dasharray=');
		expect(withOutline).toContain('<g clip-path="url(#clip-main)"><path data-role="detected-halo"');

		expect(renderTemporalPanelSvg(base)).not.toContain('data-role="detected"');
		expect(renderTemporalPanelSvg({ ...base, detectedRings4674: [] })).not.toContain('data-role="detected"');
	});

	it('quadro enorme usa o maior espaçamento de coordenadas; quadro minúsculo usa a menor barra de escala', () => {
		const panel = (halfSizeM: number) =>
			renderTemporalPanelSvg({
				jpegDataUri: 'data:image/jpeg;base64,AAAA',
				widthPx: 500,
				heightPx: 500,
				bboxUtm: [813000 - halfSizeM, 8593000 - halfSizeM, 813000 + halfSizeM, 8593000 + halfSizeM],
				utmSrid: 31980,
				aoiRings4674: [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]],
				label: 'x',
				nameForClip: 't',
			});

		expect(panel(300_000)).toContain('5 km');
		expect(panel(10)).toContain('50 m');
	});

	it('distribui os quadros numa folha quando cabem e pagina quando passam de 8', () => {
		const common = {
			protocolCode: 'P', seriesNumber: 1, title: 'T', municipality: 'M', uf: 'RO', utmSrid: 31980, aoiAreaHa: 1,
			aoiCenterLonLat: [0, 0], frame: {}, insetSvg: '', aoiVertices: [], imageryLine: '', issuerLine: '', emittedAtLabel: '', fingerprintShort: '',
		} as unknown as SheetCommon;
		const mk = (n: number) => Array.from({ length: n }, () => ({ svg: '<svg/>' }));
		expect(buildTemporalSheets(common, mk(5), 0.79)).toHaveLength(1);
		expect(buildTemporalSheets(common, mk(8), 0.79)).toHaveLength(1);
		expect(buildTemporalSheets(common, mk(9), 0.79).length).toBeGreaterThanOrEqual(2);
	});

	it('interpreta o Overpass, classifica as vias e ignora o que não é estrada', () => {
		const roads = parseOverpassRoads({
			elements: [
				{ type: 'way', tags: { highway: 'primary', ref: 'BR-364' }, geometry: [{ lon: -60.1, lat: -12.7 }, { lon: -60.09, lat: -12.71 }] },
				{ type: 'way', tags: { highway: 'track' }, geometry: [{ lon: -60.1, lat: -12.7 }, { lon: -60.09, lat: -12.71 }] },
				{ type: 'way', tags: { highway: 'footway' }, geometry: [{ lon: -60.1, lat: -12.7 }, { lon: -60.09, lat: -12.71 }] },
				{ type: 'node', id: 1 },
			],
		});
		expect(roads.map((r) => r.cls)).toEqual(['major', 'track']);
		expect(roads[0]!.ref).toBe('BR-364');
	});

	it('croqui: com vias traz atribuição ODbL e rótulo da rodovia; sem rede avisa indisponível', () => {
		const base = { bboxUtm: [812000, 8590000, 820000, 8598000] as [number, number, number, number], utmSrid: 31980, aoiRings4674: [[[-60.12, -12.71], [-60.119, -12.71], [-60.119, -12.709], [-60.12, -12.71]]] as [number, number][][], widthMm: 76, heightMm: 76 };
		const ok = renderAccessSketchSvg({ ...base, roads: [{ cls: 'major', ref: 'BR-364', name: null, coords: [[-60.125, -12.705], [-60.115, -12.715]] }] });
		expect(ok).toContain('OpenStreetMap');
		expect(ok).toContain('BR-364');
		expect(renderAccessSketchSvg({ ...base, roads: null })).toContain('indisponível');
	});

	it('carta principal reúne mapa, croqui, legenda, vértices, elaboração e responsável numa folha', () => {
		const common = {
			protocolCode: 'CI-1', seriesNumber: 2, title: 'Caso', municipality: 'Vilhena', uf: 'RO', utmSrid: 31980, aoiAreaHa: 90.648,
			aoiCenterLonLat: [-60.1, -12.7], frame: { scaleDenominator: 25000 }, insetSvg: '<svg/>',
			aoiVertices: [{ lon: -60.1, lat: -12.7, e: 812796, n: 8593799 }], imageryLine: 'Sentinel-2', responsible: { name: null, document: null, municipality: null },
			issuerLine: 'x', emittedAtLabel: 'y', fingerprintShort: '#z',
		} as unknown as SheetCommon;
		const html = buildMainSheet(common, { mapSvg: '<svg id="mapa"/>', sketchSvg: '<svg id="croqui"/>', roadsAvailable: true, referenceLabel: 'ref', outcomeLabel: 'ok', automaticAreas: { referenceDate: '15/09/2026', clearedNow: null, suppression: null, anchor: null } });
		for (const t of ['id="mapa"', 'id="croqui"', 'Legenda', 'Vértices da AOI', 'Carta elaborada através de', 'Identificação do responsável', 'Município de Vilhena', '90,6480']) {
			expect(html).toContain(t);
		}
		expect((html.match(/class="sheet"/g) ?? []).length).toBe(1);
	});
});
