import { describe, expect, it } from 'vitest';
import { buildPlateAnnexPages } from '../src/utils/geo/cartography/plateAnnex.js';

// Só os campos que o anexo lê, com valores fictícios
function circle(vertices: number): [number, number][] {
	const ring: [number, number][] = Array.from({ length: vertices }, (_, i) => {
		const angle = (2 * Math.PI * i) / vertices;
		return [-60.1 + 0.01 * Math.cos(angle), -12.7 + 0.01 * Math.sin(angle)];
	});
	return [...ring, ring[0]!];
}

function bundle(overrides: Record<string, unknown> = {}) {
	return {
		protocolCode: 'CI-2026-000001', version: 1, utmSrid: 31980, aoiAreaHa: 12.3456,
		aoiGeoJson: { type: 'Polygon', coordinates: [circle(8)] },
		aoiCentroidLonLat: [-60.1, -12.7], aoiCentroidUtm: [812000, 8593000],
		damage: null, referencePoint: null, activeFeatures: [],
		responsible: { name: null, document: null, municipality: null },
		...overrides,
	} as never;
}

const params = { paperFormat: 'A4' as const, fingerprint: 'f'.repeat(64) };

describe('anexo de identificação e vértices', () => {
	it('uma folha só quando poucos vértices; mostra a identificação apenas na primeira', () => {
		const pages = buildPlateAnnexPages({ bundle: bundle(), ...params });

		expect(pages).toHaveLength(1);
		expect(pages[0]).toContain('Identificação do responsável');
		expect(pages[0]).toContain('ÁREA ANALISADA');
		expect(pages[0]).not.toContain('Polígonos com vértices ajustados');
	});

	it('muitos vértices viram várias folhas, e só a primeira traz a identificação', () => {
		const pages = buildPlateAnnexPages({ bundle: bundle({ aoiGeoJson: { type: 'Polygon', coordinates: [circle(400)] } }), ...params });

		expect(pages.length).toBeGreaterThan(1);
		expect(pages[1]).not.toContain('Identificação do responsável');
		expect(pages[1]).toContain(`Anexo 2/${pages.length}`);
	});

	it('responsável preenchido aparece escapado; anel sem vértices gera tabelas vazias', () => {
		const pages = buildPlateAnnexPages({
			bundle: bundle({ responsible: { name: 'Fulano <Teste>', document: '000.000.071-02', municipality: 'Município Fictício' }, aoiGeoJson: { type: 'Polygon', coordinates: [[[-60.1, -12.7]]] } }),
			...params,
		});

		expect(pages[0]).toContain('Fulano &lt;Teste&gt;');
		expect(pages[0]).toContain('<table></table>');
	});

	it('com dano, ponto de referência e polígonos ajustados, informa os três', () => {
		const pages = buildPlateAnnexPages({
			bundle: bundle({
				damage: { geoJson: { type: 'MultiPolygon', coordinates: [[circle(6)]] }, areaHa: 2.5, centroidLonLat: [-60.1, -12.7], centroidUtm: [812000, 8593000] },
				referencePoint: { lonLat: [-60.1, -12.7], utm: [812000, 8593000] },
				activeFeatures: [{ isAdjusted: true }, { isAdjusted: false }],
			}),
			...params,
			issueLabel: 'Série #1',
		});

		expect(pages[0]).toContain('DANO AMBIENTAL');
		expect(pages[0]).toContain('Polígonos com vértices ajustados</td><td>1<');
		expect(pages[0]).toContain('Ponto de referência');
		expect(pages[0]).toContain('Série #1');
	});
});
