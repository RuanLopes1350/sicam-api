import { afterAll, describe, expect, it } from 'vitest';
import { closeDb, withTransaction } from '../src/config/dbConfig.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import runRepository, { buildAreaSummaryFromMetrics, clampNumeric } from '../src/repository/runRepository.js';
import { insertCase, insertProcessingRun, utmBox } from './helpers/fixtures.js';

const LOT = utmBox(812_000, 8_593_000, 812_600, 8_593_600);

afterAll(async () => {
	await closeS3();
	await closeRedis();
	await closeDb();
});

describe('limites numéricos do NDVI', () => {
	it('mantém valores dentro do intervalo, trava nos extremos e zera valor inválido', () => {
		expect(clampNumeric(0.123456, -1, 1)).toBe(0.1235);
		expect(clampNumeric(-3, -1, 1)).toBe(-1);
		expect(clampNumeric(2, -1, 1)).toBe(1);
		expect(clampNumeric(Number.NaN, -1, 1)).toBe(0);
		expect(clampNumeric(Number.POSITIVE_INFINITY, -1, 1)).toBe(0);
	});
});

describe('resumo de áreas da execução', () => {
	const base = { deforestationHa: 1, degradationHa: 0, regrowthHa: 0, stableHa: 0, activeFeatureCount: 1, dismissedFeatureCount: 0 };

	it('sem área válida nem nuvem, a obstrução é zero; sem os valores, fica desconhecida', () => {
		expect(buildAreaSummaryFromMetrics({ ...base, validAnalyzedHa: 0, cloudMaskedHa: 0 }).cloudObstructionPct).toBe(0);
		expect(buildAreaSummaryFromMetrics({ ...base, validAnalyzedHa: null, cloudMaskedHa: null })).toMatchObject({ cloudObstructionPct: null, visibilityCompromisedWarning: false });
		expect(buildAreaSummaryFromMetrics({ ...base, validAnalyzedHa: 10, cloudMaskedHa: 90 })).toMatchObject({ cloudObstructionPct: 90, visibilityCompromisedWarning: true });
	});
});

describe('conclusão da execução no PostGIS', () => {
	const complete = async (pixels: { aoiTotalPixels: number; cloudMaskedPixels: number; noDataPixels?: number }, meanNdviT0 = 0.8) => {
		const caseId = await insertCase(LOT, 'Caso fictício de métricas');
		const runId = await insertProcessingRun(caseId);
		return withTransaction((tx) =>
			runRepository.completeRunInTransaction(
				{
					runId, utmSrid: 31980, aoiAreaHa: 36, rasters: [], ...pixels,
					features: [{ featureClass: 'deforestation', geomGeoJson: LOT, pixelCount: 10, meanNdviT0, meanNdviT1: 0.2, meanDeltaNdvi: -0.6 }],
				} as unknown as Parameters<typeof runRepository.completeRunInTransaction>[0],
				tx,
			),
		);
	};

	it('grade sem pixels: nenhuma área de nuvem nem de ausência de dado é estimada', async () => {
		const result = await complete({ aoiTotalPixels: 0, cloudMaskedPixels: 0, noDataPixels: 5 });

		expect(result).toMatchObject({ cloudMaskedHa: 0, validAnalyzedHa: 36 });
	});

	it('pixels sem dado reduzem a área válida; nuvem também', async () => {
		const result = await complete({ aoiTotalPixels: 1000, cloudMaskedPixels: 100, noDataPixels: 100 });

		expect(result.cloudMaskedHa).toBeCloseTo(3.6, 4);
		expect(result.validAnalyzedHa).toBeCloseTo(28.8, 4);
	});

	it('média de NDVI fora do intervalo é travada antes de gravar', async () => {
		const result = await complete({ aoiTotalPixels: 1000, cloudMaskedPixels: 0 }, 7);

		expect(result.featureCount).toBe(1);
	});
});
