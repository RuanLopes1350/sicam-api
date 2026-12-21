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

// A comparação do destaque é a do período em que o desmate foi localizado; sem esse período, a mais recente.
// O número do destaque e o contorno desenhado no mapa usam esta mesma escolha, para sempre combinarem.
// Na história anual (regra temporal) não há plano de reserva: sem o período do desmate, não há comparação.
export function pickSuppressedComparison<T extends { fromYear: number; toYear: number }>(
	plan: PlanForSummary | null | undefined,
	comparisons: readonly T[],
): T | undefined {
	const clearingPeriod = comparisons.find(
		(comparison) => comparison.fromYear === plan?.forestYear && comparison.toYear === plan?.clearingYear,
	);
	if (plan?.temporal) {
		return clearingPeriod;
	}
	return clearingPeriod ?? comparisons[comparisons.length - 1];
}

function pickSuppression(plan: PlanForSummary | null | undefined, comparisons: readonly ComparisonForSummary[]) {
	const chosen = pickSuppressedComparison(plan, comparisons);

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
	// Marcações automáticas sem revisão (opcional; sem o dado, a carta não avisa nada)
	unreviewedCount?: number;
}): AutomaticAreas {
	const { plan, referenceDate, lotAreaHa, comparisons, dateOfYear = String, unreviewedCount = 0 } = input;
	const temporal = plan?.temporal;
	const percent = plan?.clearedAreaPct;
	const anchor = plan?.anchor;
	// As áreas vêm de contagem de pixels (10 m ou 30 m), que nas bordas passa um pouco da área do polígono do lote.
	// Nenhuma área de um recorte do lote pode ser maior que o próprio lote.
	const capAtLot = (areaHa: number) => Math.min(areaHa, lotAreaHa);
	const suppression = temporal ? firstSuppression(plan!, dateOfYear) : pickSuppression(plan, comparisons);

	return {
		referenceDate,
		unreviewedCount,
		clearedNow: percent == null ? null : { areaHa: (percent / 100) * lotAreaHa, percentOfLot: percent },
		suppression: suppression ? { ...suppression, areaHa: capAtLot(suppression.areaHa) } : null,
		history: temporal
			? { sinceYear: temporal.startYear, suppressedHa: capAtLot(temporal.suppressedHa), regrowthHa: capAtLot(temporal.regrowthHa) }
			: null,
		anchor: anchor
			? {
					year: anchor.year,
					imageDate: toBrazilianDate(anchor.acquiredAt),
					consolidatedHa: capAtLot(anchor.consolidatedHa),
					afterCutoffHa: capAtLot(anchor.afterCutoffHa),
				}
			: null,
	};
}
