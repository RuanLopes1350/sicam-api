// Regra temporal da série anual, sem aprendizado de máquina:
// - um ponto que perdeu a mata uma vez fica marcado, mesmo que a vegetação volte depois;
// - ano com nuvem ou fumaça conta como "sem observação" e não altera nada;
// - a primeira supressão é o intervalo entre o último ano visto com mata e o primeiro visto sem ela.

// Valores de cada pixel da máscara anual (os mesmos de computeForestCover)
const NO_FOREST = 1;
const FOREST = 2;

export interface YearMask {
	year: number;
	// 0 = sem observação (fora da área, nuvem ou sem dado), 1 = sem mata, 2 = mata
	mask: Uint8Array;
}

export interface SuppressionInterval {
	lastForestYear: number;
	firstClearedYear: number;
	pixels: number;
}

export interface TemporalResult {
	// Do mais antigo para o mais recente
	intervals: SuppressionInterval[];
	suppressedPixels: number;
	// Dos pixels suprimidos, quantos voltaram a ter mata na última observação
	regrowthPixels: number;
}

interface PixelHistory {
	lossFrom: number | null;
	lossTo: number | null;
	endsWithForest: boolean;
}

function followPixel(years: readonly YearMask[], index: number): PixelHistory {
	const history: PixelHistory = { lossFrom: null, lossTo: null, endsWithForest: false };
	let lastForestYear: number | null = null;

	for (const { year, mask } of years) {
		const state = mask[index];
		if (state === FOREST) {
			history.endsWithForest = true;
			lastForestYear = year;
		} else if (state === NO_FOREST) {
			history.endsWithForest = false;
			const isFirstLoss = history.lossTo === null && lastForestYear !== null;
			if (isFirstLoss) {
				history.lossFrom = lastForestYear;
				history.lossTo = year;
			}
		}
	}
	return history;
}

export function applyTemporalRule(yearMasks: readonly YearMask[]): TemporalResult {
	const years = [...yearMasks].sort((a, b) => a.year - b.year);
	const intervals = new Map<string, SuppressionInterval>();
	let suppressedPixels = 0;
	let regrowthPixels = 0;
	const pixelCount = years[0]?.mask.length ?? 0;

	for (let index = 0; index < pixelCount; index++) {
		const { lossFrom, lossTo, endsWithForest } = followPixel(years, index);
		if (lossFrom === null || lossTo === null) {
			continue;
		}
		suppressedPixels++;
		if (endsWithForest) {
			regrowthPixels++;
		}
		const key = `${lossFrom}-${lossTo}`;
		const interval = intervals.get(key) ?? { lastForestYear: lossFrom, firstClearedYear: lossTo, pixels: 0 };
		interval.pixels++;
		intervals.set(key, interval);
	}

	return {
		intervals: [...intervals.values()].sort((a, b) => a.firstClearedYear - b.firstClearedYear || a.lastForestYear - b.lastForestYear),
		suppressedPixels,
		regrowthPixels,
	};
}
