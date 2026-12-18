import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { computeLockedCartographicFrame } from '../src/utils/geo/cartography/scaleAndLayout.js';
import {
	buildComparisonSheet,
	buildMainSheet,
	buildYearSheet,
	type SheetCommon,
	wrapSheetsHtml,
} from '../src/utils/geo/cartography/seriesPlates.js';

// Pior caso de linhas: dano, ponto de referência, três classes na legenda e muitos vértices
const vertices = Array.from({ length: 30 }, (_, i) => ({ label: `D-V${i + 1}`, lon: -60.12, lat: -12.7, e: 812700, n: 8593600 }));
const common: SheetCommon = {
	protocolCode: 'CI-2026-000000',
	seriesNumber: 1,
	title: 'Caso fictício com título comprido para ocupar a faixa de cima da prancha',
	municipality: 'Vilhena',
	uf: 'RO',
	utmSrid: 31980,
	aoiAreaHa: 100,
	aoiCenterLonLat: [-60.12, -12.7],
	frame: computeLockedCartographicFrame([812600, 8593400, 813000, 8593800], 'A4'),
	insetSvg: '<svg viewBox="0 0 128 50" width="128mm" height="50mm"></svg>',
	aoiVertices: vertices,
	damage: { areaHa: 12, centroidLonLat: [-60.12, -12.7], vertices },
	referencePoint: [-60.12, -12.7],
	imageryLine: 'Sentinel-2 L2A (2019-2026); Landsat (2008, âncora legal)',
	responsible: { name: 'Fulano de Teste', document: '529.982.247-25', municipality: 'Vilhena' },
	issuerLine: 'Emissor (ANA-1)',
	emittedAtLabel: '2026-12-17 12:00 UTC',
	fingerprintShort: '#000000000000',
};
const panel = '<svg width="140mm" height="126mm"></svg>';

describe('Pranchas da série cabem na folha A4', () => {
	it('nenhum quadro passa do limite inferior do corpo', async () => {
		const sheets = [
			buildYearSheet(common, { year: 2026, sensor: 'Sentinel-2 L2A (AWS Earth Search)', acquiredAt: '2026-09-15', cloudPct: 0, forestCoverPct: 79, role: 'Referência' }, panel),
			buildComparisonSheet(common, { fromYear: 2023, toYear: 2024, fromDate: '2023-07-21', toDate: '2024-08-14', deforestationHa: 1, degradationHa: 1, regrowthHa: 1, cloudMaskedHa: 0, featureClasses: ['deforestation', 'degradation', 'regrowth'] }, panel),
			buildMainSheet(common, {
				mapSvg: '<svg></svg>',
				sketchSvg: '<svg width="76mm" height="76mm"></svg>',
				roadsAvailable: true,
				referenceLabel: 'Imagem de referência',
				outcomeLabel: 'Mata encontrada: desmate localizado no período',
				// pior caso: todas as linhas da análise automática preenchidas
				automaticAreas: {
					referenceDate: '15/09/2026',
					clearedNow: { areaHa: 1234.56, percentOfLot: 87.6 },
					suppression: { fromDate: '21/07/2023', toDate: '14/08/2024', areaHa: 987.65 },
					anchor: { year: 2008, imageDate: '18/07/2008', consolidatedHa: 1000, afterCutoffHa: 234.56 },
					history: { sinceYear: 2016, suppressedHa: 1111.11, regrowthHa: 222.22 },
				},
			}),
		];
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.setContent(wrapSheetsHtml(sheets));
			const overflows = await page.evaluate(`[...document.querySelectorAll('.sheet')].map((sheet) => {
				const limit = sheet.querySelector('.body').getBoundingClientRect().bottom;
				return Math.max(0, ...[...sheet.querySelectorAll('.box')].map((box) => Math.round(box.getBoundingClientRect().bottom - limit)));
			})`);
			expect(overflows).toEqual([0, 0, 0]);
		} finally {
			await browser.close();
		}
	});
});
