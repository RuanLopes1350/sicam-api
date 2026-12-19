import { describe, expect, it } from 'vitest';
import { buildDetectedRings } from '../src/service/seriesPackage/detectedOutline.js';
import type { LoadedSeries } from '../src/service/seriesPackage/packageTypes.js';

const ring = (offset: number): Array<[number, number]> => [[-60 + offset, -12], [-60 + offset, -11.9], [-59.9 + offset, -11.9], [-60 + offset, -12]];
const feature = (featureClass: string, offset: number) => ({ featureClass, geomGeoJson: { type: 'Polygon', coordinates: [ring(offset)] } });
const comparison = (fromYear: number, toYear: number, features: unknown[]) => ({
	from: { year: fromYear }, to: { year: toYear }, bundle: { activeFeatures: features },
});
const series = (comparisons: unknown[], planSummary: object | null = null) =>
	({ comparisons, series: { planSummary } }) as unknown as LoadedSeries;

describe('contorno do desmatamento detectado na carta principal', () => {
	it('usa as marcações de desmatamento do período em que o desmate foi localizado', () => {
		const data = series(
			[
				comparison(2021, 2022, [feature('deforestation', 0.5)]),
				comparison(2022, 2023, [feature('deforestation', 0), feature('deforestation', 0.1)]),
				comparison(2023, 2024, [feature('deforestation', 0.7)]),
			],
			{ forestYear: 2022, clearingYear: 2023 },
		);

		expect(buildDetectedRings(data)).toEqual([ring(0), ring(0.1)]);
	});

	it('sem plano, usa a comparação mais recente', () => {
		const data = series([comparison(2021, 2022, [feature('deforestation', 0.5)]), comparison(2022, 2023, [feature('deforestation', 0.2)])]);

		expect(buildDetectedRings(data)).toEqual([ring(0.2)]);
	});

	it('ignora degradação e regeneração', () => {
		const data = series([comparison(2022, 2023, [feature('degradation', 0), feature('regrowth', 0.1), feature('deforestation', 0.2)])]);

		expect(buildDetectedRings(data)).toEqual([ring(0.2)]);
	});

	it('sem marcação de desmatamento, sem comparação ou sem o período do desmate na história anual, não há contorno', () => {
		expect(buildDetectedRings(series([comparison(2022, 2023, [feature('degradation', 0)])]))).toBeUndefined();
		expect(buildDetectedRings(series([]))).toBeUndefined();

		const temporalPlan = { forestYear: 1999, clearingYear: 2000, temporal: { startYear: 2016, intervals: [], suppressedHa: 0, regrowthHa: 0 } };
		expect(buildDetectedRings(series([comparison(2022, 2023, [feature('deforestation', 0)])], temporalPlan))).toBeUndefined();
	});
});
