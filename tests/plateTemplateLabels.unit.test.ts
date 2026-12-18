import { describe, expect, it } from 'vitest';
import type { CartographyRunBundle } from '../src/repository/cartographyRepository.js';
import { LOT_LEGEND_LABEL, REFERENCE_LEGEND_LABEL } from '../src/utils/geo/cartography/annotationStyle.js';
import { buildCartographicPlateHtml } from '../src/utils/geo/cartography/plateTemplateHtml.js';
import { computeLockedCartographicFrame } from '../src/utils/geo/cartography/scaleAndLayout.js';

// Só os campos que o modelo da prancha lê, com valores fictícios; cada teste troca o que quer observar
const ring: [number, number][] = [[-60.13, -12.71], [-60.12, -12.71], [-60.12, -12.7], [-60.13, -12.71]];
const baseBundle = {
	protocolCode: 'CI-2026-000000', version: 1, title: 'Caso fictício', externalRef: null, utmSrid: 31980,
	aoiGeoJson: { type: 'Polygon', coordinates: [ring] }, aoiAreaHa: 100,
	aoiCentroidLonLat: [-60.125, -12.705], aoiCentroidUtm: [812000, 8593000],
	damage: null, referencePoint: null, responsible: { name: null, document: null, municipality: null },
	intersectedMunicipalities: [], primaryMunicipalityName: null, stateUf: null,
	validAnalyzedHa: 100, cloudMaskedHa: 0, deforestationHa: 10, degradationHa: 0, regrowthHa: 0, stableHa: 90,
	seasonalityWarning: false, presetName: 'Padrão', isCustomParams: false, engineVersion: '1.0.0',
	t0ItemIds: ['A'], t1ItemIds: ['B'], t0Provider: 'aws_earth_search', t1Provider: 'inpe_bdc',
	t0AcquiredAt: new Date('2022-07-01T14:00:00Z'), t1AcquiredAt: new Date('2024-07-03T14:00:00Z'),
	t0CloudPctAoi: 10, t1CloudPctAoi: 20, activeFeatures: [],
} as unknown as CartographyRunBundle;

function buildHtml(overrides: Record<string, unknown> = {}, visualBasemapSource?: { t0Label: string; t1Label: string; isHiRes: boolean } | null) {
	return buildCartographicPlateHtml({
		bundle: { ...baseBundle, ...overrides } as CartographyRunBundle,
		frame: computeLockedCartographicFrame([811000, 8592000, 813000, 8594000], 'A4'),
		paperFormat: 'A4',
		t0PanelSvg: '<svg></svg>', t1PanelSvg: '<svg></svg>', ibgeInsetSvg: '<svg></svg>',
		issuer: { fullName: 'Emissor Fictício', registrationCode: 'ANA-1' },
		observations: null,
		visualBasemapSource,
		datasetFingerprintSha256: 'f'.repeat(64),
		emittedAt: new Date('2026-12-17T12:00:00Z'),
	});
}

describe('textos da prancha conforme os dados disponíveis', () => {
	it('município: lista os cruzados; senão usa o principal com a UF; senão avisa que não há malha local', async () => {
		const listed = await buildHtml({ intersectedMunicipalities: [{ name: 'Vilhena', ufCode: 'RO' }, { name: 'Pimenteiras', ufCode: 'RO' }] });
		const primary = await buildHtml({ primaryMunicipalityName: 'Vilhena', stateUf: 'RO' });
		const none = await buildHtml();
		const noUf = await buildHtml({ primaryMunicipalityName: 'Vilhena' });

		expect(listed).toContain('Vilhena/RO, Pimenteiras/RO');
		expect(primary).toContain('Vilhena/RO');
		expect(none).toContain('Território SIRGAS 2000 (sem malha IBGE local)');
		expect(noUf).toContain('Território SIRGAS 2000 (sem malha IBGE local)');
	});

	it('sem dano nem ponto de referência, a legenda mostra só o perímetro da AOI', async () => {
		const html = await buildHtml();

		expect(html).toContain('Perímetro da Área de Interesse (AOI)');
		expect(html).not.toContain(LOT_LEGEND_LABEL);
		expect(html).not.toContain(REFERENCE_LEGEND_LABEL);
	});

	it('com dano e ponto de referência, a legenda traz os dois', async () => {
		const html = await buildHtml({
			damage: { geoJson: { type: 'MultiPolygon', coordinates: [[ring]] }, areaHa: 2.5, centroidLonLat: [-60.125, -12.705], centroidUtm: [812000, 8593000] },
			referencePoint: { lonLat: [-60.125, -12.705], utm: [812000, 8593000] },
		});

		expect(html).toContain(LOT_LEGEND_LABEL);
		expect(html).toContain(REFERENCE_LEGEND_LABEL);
		expect(html).toContain('Centroide do dano');
	});

	it('área da AOI zerada não quebra as porcentagens', async () => {
		const html = await buildHtml({ aoiAreaHa: 0 });

		expect(html).not.toContain('NaN');
		expect(html).not.toContain('Infinity');
	});

	it('fuso do hemisfério norte é rotulado com N', async () => {
		const html = await buildHtml({ utmSrid: 31970 });

		expect(html).toContain('16N');
	});

	it('fonte do fundo: rótulos do mosaico visual quando informados; senão o provedor de cada cena', async () => {
		const withMosaic = await buildHtml({}, { t0Label: 'Mosaico Alfa 2022', t1Label: 'Mosaico Beta 2024', isHiRes: true });
		const withMosaicLowRes = await buildHtml({}, { t0Label: 'Mosaico Alfa 2022', t1Label: 'Mosaico Beta 2024', isHiRes: false });
		const withoutMosaic = await buildHtml();

		expect(withMosaic).toContain('Mosaico Visual PDF');
		expect(withMosaic).toContain('Mosaico Alfa 2022');
		expect(withMosaicLowRes).not.toContain('Mosaico Visual PDF');
		expect(withoutMosaic).not.toContain('Mosaico Visual PDF');
	});
});
