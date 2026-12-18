// Monta, a partir do plano da série e das comparações, os números da "análise automática" da carta.
import { type AutomaticAreas, toBrazilianDate } from './areaStatements.js';

export interface ComparisonForSummary {
	fromYear: number;
	toYear: number;
	fromDate: string;
	toDate: string;
	deforestationHa: number | null;
}

export interface PlanForSummary {
	// Presente só na série "história anual"
	temporal?: {
		startYear: number;
		intervals: ReadonlyArray<{ lastForestYear: number; firstClearedYear: number; areaHa: number }>;
		suppressedHa: number;
		regrowthHa: number;
	};
	forestYear?: number | null;
	clearingYear?: number | null;
	clearedAreaPct?: number | null;
	anchor?: { year: number; acquiredAt: string; consolidatedHa: number; afterCutoffHa: number } | null;
}

// Na história anual o período e a área vêm da regra temporal (primeira supressão)
function firstSuppression(plan: PlanForSummary, dateOfYear: (year: number) => string) {
	const interval = plan.temporal?.intervals.find(
		(item) => item.lastForestYear === plan.forestYear && item.firstClearedYear === plan.clearingYear,
	);
	if (!interval) {
		return null;
	}
	return {
		fromDate: dateOfYear(interval.lastForestYear),
		toDate: dateOfYear(interval.firstClearedYear),
		areaHa: interval.areaHa,
	};
}

// A supressão mostrada é a do período em que o desmate foi localizado; sem esse período, a comparação mais recente
function pickSuppression(plan: PlanForSummary | null | undefined, comparisons: readonly ComparisonForSummary[]) {
	const clearingPeriod = comparisons.find(
		(comparison) => comparison.fromYear === plan?.forestYear && comparison.toYear === plan?.clearingYear,
	);
	const chosen = clearingPeriod ?? comparisons[comparisons.length - 1];

	if (!chosen || chosen.deforestationHa == null) {
		return null;
	}
	return { fromDate: chosen.fromDate, toDate: chosen.toDate, areaHa: chosen.deforestationHa };
}

export function summarizeAutomaticAreas(input: {
	plan: PlanForSummary | null | undefined;
	referenceDate: string;
	lotAreaHa: number;
	// Ordenadas da mais antiga para a mais recente
	comparisons: readonly ComparisonForSummary[];
	// Data da imagem de um ano, já formatada
	dateOfYear?: (year: number) => string;
}): AutomaticAreas {
	const { plan, referenceDate, lotAreaHa, comparisons, dateOfYear = String } = input;
	const temporal = plan?.temporal;
	const percent = plan?.clearedAreaPct;
	const anchor = plan?.anchor;

	return {
		referenceDate,
		clearedNow: percent == null ? null : { areaHa: (percent / 100) * lotAreaHa, percentOfLot: percent },
		suppression: temporal ? firstSuppression(plan!, dateOfYear) : pickSuppression(plan, comparisons),
		history: temporal
			? { sinceYear: temporal.startYear, suppressedHa: temporal.suppressedHa, regrowthHa: temporal.regrowthHa }
			: null,
		anchor: anchor
			? {
					year: anchor.year,
					imageDate: toBrazilianDate(anchor.acquiredAt),
					consolidatedHa: anchor.consolidatedHa,
					afterCutoffHa: anchor.afterCutoffHa,
				}
			: null,
	};
}
