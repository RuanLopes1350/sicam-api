// Escolhe quais anos entram no quadro temporal (a segunda página da carta).
export const TEMPORAL_FRAME_SIZE = 6;

// Distância, em anos, até o ano já escolhido mais próximo
function distanceToNearest(year: number, chosen: ReadonlySet<number>): number {
	return Math.min(...[...chosen].map((other) => Math.abs(year - other)));
}

// `mustKeep` vem em ordem de importância (referência, âncora, desmate, último ano com mata).
// As vagas que sobram são preenchidas com os anos mais afastados dos já escolhidos, para espalhar o período.
export function pickTemporalYears(
	availableYears: readonly number[],
	mustKeep: ReadonlyArray<number | null | undefined>,
	size = TEMPORAL_FRAME_SIZE,
): number[] {
	const years = [...new Set(availableYears)].sort((a, b) => a - b);
	if (years.length <= size) {
		return years;
	}

	const important = mustKeep.filter((year): year is number => year != null && years.includes(year));
	const chosen = new Set([...new Set(important)].slice(0, size));
	if (chosen.size === 0) {
		chosen.add(years[years.length - 1]!);
	}

	while (chosen.size < size) {
		let best = 0;
		let bestDistance = -1;
		for (const year of years) {
			const distance = distanceToNearest(year, chosen);
			// no empate fica o ano mais recente, porque a lista está em ordem crescente
			if (!chosen.has(year) && distance >= bestDistance) {
				best = year;
				bestDistance = distance;
			}
		}
		chosen.add(best);
	}

	return years.filter((year) => chosen.has(year));
}
