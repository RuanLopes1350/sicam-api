import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { CartographyRunBundle } from '../src/repository/cartographyRepository.js';
import { AUTOMATIC_AREAS_NOTE, SUPPORT_MATERIAL_NOTE } from '../src/utils/geo/cartography/areaStatements.js';
import { buildCartographicPlateHtml } from '../src/utils/geo/cartography/plateTemplateHtml.js';
import { computeLockedCartographicFrame } from '../src/utils/geo/cartography/scaleAndLayout.js';

const ring: [number, number][] = [
	[-60.13, -12.71],
	[-60.12, -12.71],
	[-60.12, -12.7],
	[-60.13, -12.71],
];

// Somente os campos que o modelo da prancha usa, com valores fictícios e no pior caso de tamanho
const bundle = {
	protocolCode: 'CI-2026-000000',
	version: 1,
	title: 'Caso fictício com título comprido para ocupar a faixa de cima',
	externalRef: null,
	utmSrid: 31980,
	aoiGeoJson: { type: 'Polygon', coordinates: [ring] },
	aoiAreaHa: 12345.6789,
	aoiCentroidLonLat: [-60.125, -12.705],
	aoiCentroidUtm: [812000, 8593000],
	damage: {
		geoJson: { type: 'MultiPolygon', coordinates: [[ring]] },
		areaHa: 1234.5678,
		centroidLonLat: [-60.125, -12.705],
		centroidUtm: [812000, 8593000],
	},
	referencePoint: { lonLat: [-60.125, -12.705], utm: [812000, 8593000] },
	responsible: { name: null, document: null, municipality: null },
	intersectedMunicipalities: [{ name: 'Vilhena', ufCode: 'RO' }],
	primaryMunicipalityName: 'Vilhena',
	stateUf: 'RO',
	validAnalyzedHa: 12000,
	cloudMaskedHa: 9000,
	deforestationHa: 1000,
	degradationHa: 500,
	regrowthHa: 100,
	stableHa: 10000,
	seasonalityWarning: true,
	presetName: 'Padrão',
	isCustomParams: true,
	engineVersion: '1.0.0',
	t0ItemIds: ['S2A_20LQN_20220701_0_L2A'],
	t1ItemIds: ['S2B_20LQN_20240703_0_L2A'],
	t0Provider: 'aws_earth_search',
	t1Provider: 'aws_earth_search',
	t0AcquiredAt: new Date('2022-07-01T14:00:00Z'),
	t1AcquiredAt: new Date('2024-07-03T14:00:00Z'),
	t0CloudPctAoi: 10,
	t1CloudPctAoi: 20,
	activeFeatures: [],
} as unknown as CartographyRunBundle;

async function buildHtml(paperFormat: 'A3' | 'A4'): Promise<string> {
	return buildCartographicPlateHtml({
		bundle,
		frame: computeLockedCartographicFrame([811000, 8592000, 813000, 8594000], paperFormat),
		paperFormat,
		t0PanelSvg: '<svg></svg>',
		t1PanelSvg: '<svg></svg>',
		ibgeInsetSvg: '<svg></svg>',
		issuer: { fullName: 'Emissor Fictício', registrationCode: 'ANA-1' },
		observations: 'Observação fictícia',
		datasetFingerprintSha256: 'f'.repeat(64),
		emittedAt: new Date('2026-12-17T12:00:00Z'),
	});
}

describe('Prancha de uma execução', () => {
	it('destaca o dano fora da tabela, data a análise automática e se declara material de apoio', async () => {
		const html = await buildHtml('A4');

		expect(html).toContain('Área do dano ambiental: <strong>1.234,5678 ha</strong>');
		expect(html).toContain('entre 01/07/2022 e 03/07/2024');
		expect(html).toContain(AUTOMATIC_AREAS_NOTE);
		expect(html).toContain(SUPPORT_MATERIAL_NOTE);
		expect(html).not.toContain('Dano Ambiental Delimitado');
	});

	it.each(['A4', 'A3'] as const)('o quadro de áreas cabe no rodapé em %s', async (paperFormat) => {
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.setContent(await buildHtml(paperFormat));
			const overflow = await page.evaluate(`(() => {
				const note = document.querySelector('.footer-block .auto-note');
				const block = note.closest('.footer-block').getBoundingClientRect();
				const stack = note.closest('.footer-block').querySelector('.warnings-stack').getBoundingClientRect();
				return Math.max(0, Math.round(note.getBoundingClientRect().bottom - block.bottom), Math.round(stack.bottom - block.bottom));
			})()`);
			expect(overflow).toBe(0);
		} finally {
			await browser.close();
		}
	});

	it.each(['A4', 'A3'] as const)('a folha de cruzamentos legais não estoura em %s', async (paperFormat) => {
		const overlaps = Array.from({ length: 35 }, (_, i) => ({
			label: 'Embargo estadual (SEDAM)',
			reference: `00${i}`,
			referenceDate: '2021-10-27',
			lotHa: 12.34,
			damageHa: 1.2,
		}));
		const sources = Array.from({ length: 8 }, (_, i) => ({ label: `Base ${i}`, consultedAt: '2026-12-17' }));
		const html = await buildCartographicPlateHtml({
			bundle: { ...bundle, legalCrossing: { sources, overlaps } } as CartographyRunBundle,
			frame: computeLockedCartographicFrame([811000, 8592000, 813000, 8594000], paperFormat),
			paperFormat,
			t0PanelSvg: '<svg></svg>',
			t1PanelSvg: '<svg></svg>',
			ibgeInsetSvg: '<svg></svg>',
			issuer: { fullName: 'Emissor Fictício', registrationCode: 'ANA-1' },
			observations: '',
			datasetFingerprintSha256: 'f'.repeat(64),
			emittedAt: new Date('2026-12-17T12:00:00Z'),
		});

		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.setContent(html);
			const overflow = await page.evaluate(`(() => {
				const sheet = [...document.querySelectorAll('.sheet.annex')].pop();
				const bottom = sheet.getBoundingClientRect().bottom;
				const foot = sheet.querySelector('.annex-foot').getBoundingClientRect().bottom;
				return { hasLegal: sheet.textContent.includes('CRUZAMENTOS'), over: Math.round(foot - bottom), scroll: sheet.scrollHeight - sheet.clientHeight };
			})()`);
			expect(overflow).toEqual({ hasLegal: true, over: expect.any(Number), scroll: 0 });
			expect((overflow as { over: number }).over).toBeLessThanOrEqual(0);
		} finally {
			await browser.close();
		}
	});
});
