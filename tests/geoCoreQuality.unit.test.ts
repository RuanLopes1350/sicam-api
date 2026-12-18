import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import type { CanonicalSceneBands } from '../src/utils/geo/core/cogBandReader.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import {
	evaluateSceneDataQuality,
	executePostClassificationPipeline,
	runGeoCoreAnalysisPipeline,
} from '../src/utils/geo/core/geoCorePipeline.js';
import { PIXEL_CLASS } from '../src/utils/geo/core/ndviClassifier.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';

// A leitura dos blocos COG é de mentira: os testes entregam cenas já montadas
const mocks = vi.hoisted(() => ({ readScene: vi.fn() }));
vi.mock('../src/utils/geo/core/cogBandReader.js', () => ({ readCanonicalSceneBands: mocks.readScene }));

// AOI de 100 m x 100 m (grade de 10 x 10 pixels), em graus
const aoi = {
	type: 'Polygon' as const,
	coordinates: [
		[[812_000, 8_593_000], [812_100, 8_593_000], [812_100, 8_593_100], [812_000, 8_593_100], [812_000, 8_593_000]].map(
			([e, n]) => projectCoords('EPSG:31980', 'EPSG:4674', e!, n!),
		),
	],
};
const grid = createCanonicalGrid(aoi as never, 31980);
const PIXELS = grid.pixelCount;

function scene(sclValue: number | ((i: number) => number), tiles: CanonicalSceneBands['tileReports'] = [{ itemId: 'A', status: 'used' }]): CanonicalSceneBands {
	const bands = new Float32Array(PIXELS).fill(0.1);
	const scl = Uint8Array.from({ length: PIXELS }, (_, i) => (typeof sclValue === 'function' ? sclValue(i) : sclValue));
	return { blue: bands, green: bands, red: bands, nir: bands, scl, radiometryAudit: [], tileReports: tiles };
}

describe('qualidade dos dados da cena', () => {
	it('AOI sem nenhum pixel na máscara tem cobertura 0 e é recusada', () => {
		expect(() => evaluateSceneDataQuality('T0', scene(4), new Uint8Array(PIXELS))).toThrow(/apenas 0%/);
	});

	it('cobertura baixa com tile sem detalhe cita só o estado; com todos os tiles lidos, não cita tiles', () => {
		const withTile = scene(0, [{ itemId: 'A', status: 'optical_unreadable' }]);
		const allUsed = scene(0);
		const mask = new Uint8Array(PIXELS).fill(1);

		expect(() => evaluateSceneDataQuality('T1', withTile, mask)).toThrow(/Tiles: A:optical_unreadable\)?$/);
		expect(() => evaluateSceneDataQuality('T1', allUsed, mask)).toThrow(/mínimo 50%\)\.$/);
	});
});

describe('classificação filtrada: nuvem, ausência de dado e AOI vazia', () => {
	const raw = (classCode: number) => ({
		ndviT0: new Float32Array(PIXELS), ndviT1: new Float32Array(PIXELS), deltaNdvi: new Float32Array(PIXELS),
		classMap: new Uint8Array(PIXELS).fill(classCode),
		metrics: {} as never,
	});
	const run = (aoiMask: Uint8Array, sclT0: number, sclT1: number) =>
		executePostClassificationPipeline({
			grid, aoiMask,
			t0: scene(sclT0), t1: scene(sclT1),
			rawClassification: raw(PIXEL_CLASS.CLOUD_OBSTRUCTED),
			algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD,
		});
	const full = new Uint8Array(PIXELS).fill(1);

	it('pixel de nuvem sem dado em T0 ou T1 conta como ausência de dado, não como nuvem', async () => {
		const noDataT0 = await run(full, 0, 9);
		const noDataT1 = await run(full, 9, 0);

		expect(noDataT0.filteredMetrics).toMatchObject({ noDataPixels: PIXELS, cloudMaskedPixels: 0 });
		expect(noDataT1.filteredMetrics).toMatchObject({ noDataPixels: PIXELS, cloudMaskedPixels: 0 });
	});

	it('pixel de nuvem com dado nas duas datas conta como nuvem', async () => {
		const cloudy = await run(full, 9, 9);

		expect(cloudy.filteredMetrics).toMatchObject({ noDataPixels: 0, cloudMaskedPixels: PIXELS, cloudObstructionPct: 100, visibilityCompromisedWarning: true });
	});

	it('AOI sem pixels: obstrução considerada total', async () => {
		const empty = await run(new Uint8Array(PIXELS), 9, 9);

		expect(empty.filteredMetrics).toMatchObject({ aoiTotalPixels: 0, cloudObstructionPct: 100 });
	});
});

describe('execução completa com dados degradados', () => {
	beforeEach(() => mocks.readScene.mockReset());
	const params = { aoiGeoJson: aoi as never, utmSrid: 31980, t0Provider: 'aws_earth_search' as const, t0Items: [], t1Provider: 'aws_earth_search' as const, t1Items: [], algorithmParams: ANALYSIS_PRESETS.TECHNICAL_STANDARD };

	it('cobertura abaixo de 99% e tile ilegível geram avisos, e o aviso aparece na etapa de NDVI', async () => {
		// Só 80% dos pixels da AOI (os primeiros, na ordem da grade) têm dado na primeira cena
		const aoiIndexes = [...buildCanonicalAoiMask(grid).entries()].filter(([, inside]) => inside === 1).map(([index]) => index);
		const withData = new Set(aoiIndexes.slice(0, Math.round(aoiIndexes.length * 0.8)));
		mocks.readScene
			.mockResolvedValueOnce(scene((i) => (withData.has(i) ? 4 : 0), [{ itemId: 'A', status: 'used' }, { itemId: 'B', status: 'read_error', detail: 'timeout' }]))
			.mockResolvedValueOnce(scene(4));
		const stages: string[] = [];

		const result = await runGeoCoreAnalysisPipeline({ ...params, onStage: (_stage, detail) => { stages.push(detail); } });

		expect(result.dataQuality.degraded).toBe(true);
		expect(result.dataQuality.warnings).toEqual([expect.stringMatching(/^T0: cobertura de dados na AOI de 8\d(\.\d+)?%\.$/), 'T0: tile B ignorado (read_error).']);
		expect(stages.some((detail) => detail.includes('ATENÇÃO - dados degradados'))).toBe(true);
		expect(result.dataQuality.noDataPct).toBeGreaterThan(15);
	});

	it('dados completos não geram aviso e a execução funciona sem acompanhamento de etapas', async () => {
		mocks.readScene.mockResolvedValue(scene(4));

		const result = await runGeoCoreAnalysisPipeline(params);

		expect(result.dataQuality).toMatchObject({ degraded: false, warnings: [], noDataPct: 0 });
	});
});
