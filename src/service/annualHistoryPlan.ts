// Monta o resumo do plano de uma série "história anual" a partir da regra temporal.
import type { SeriesPlanSummary, SeriesTemporalSummary } from '../config/db/schema/series.js';
import { applyTemporalRule, type YearMask } from '../utils/geo/core/temporalRule.js';

// Cada pixel da grade canônica tem 10 m x 10 m = 0,01 ha
const HECTARES_PER_PIXEL = 0.01;
const FOREST = 2;
const NO_FOREST = 1;

function toHectares(pixels: number): number {
	return Number((pixels * HECTARES_PER_PIXEL).toFixed(2));
}

function summarizeTemporal(yearMasks: readonly YearMask[]): SeriesTemporalSummary {
	const result = applyTemporalRule(yearMasks);
	const years = yearMasks.map((item) => item.year).sort((a, b) => a - b);

	return {
		startYear: years[0]!,
		endYear: years[years.length - 1]!,
		intervals: result.intervals.map((interval) => ({
			lastForestYear: interval.lastForestYear,
			firstClearedYear: interval.firstClearedYear,
			areaHa: toHectares(interval.pixels),
		})),
		suppressedHa: toHectares(result.suppressedPixels),
		regrowthHa: toHectares(result.regrowthPixels),
	};
}

// Percentual sem mata na observação mais recente, sobre o que foi possível observar nela
function clearedPercent(mask: Uint8Array): number | null {
	let cleared = 0;
	let observed = 0;
	for (const state of mask) {
		if (state === NO_FOREST) cleared++;
		if (state === NO_FOREST || state === FOREST) observed++;
	}
	return observed > 0 ? Number(((cleared / observed) * 100).toFixed(2)) : null;
}

export function buildAnnualSummary(yearMasks: readonly YearMask[]): SeriesPlanSummary {
	const temporal = summarizeTemporal(yearMasks);
	const sorted = [...yearMasks].sort((a, b) => a.year - b.year);
	const latest = sorted[sorted.length - 1]!;

	// O intervalo com a maior área é o destacado como "período do desmate"
	const main = [...temporal.intervals].sort((a, b) => b.areaHa - a.areaHa)[0] ?? null;

	const notes = [
		`História anual de ${temporal.startYear} a ${temporal.endYear}: ${temporal.suppressedHa} ha perderam a mata ao menos uma vez.`,
	];
	if (temporal.regrowthHa > 0) {
		notes.push(`Desses, ${temporal.regrowthHa} ha voltaram a ter vegetação na observação mais recente (seguem marcados).`);
	}

	return {
		outcome: main ? 'forest_found' : 'forest_present_now',
		referenceYear: latest.year,
		forestYear: main?.lastForestYear ?? null,
		clearingYear: main?.firstClearedYear ?? null,
		startYear: temporal.startYear,
		years: sorted.map((item) => item.year),
		notes,
		clearedAreaPct: clearedPercent(latest.mask),
		temporal,
	};
}
