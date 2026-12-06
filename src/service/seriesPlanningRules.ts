import type { SeriesEpochRole, SeriesPlanSummary } from '../config/db/schema/series.js';

// Mínimo da AOI efetivamente observada (sem nuvem/NoData) para um ano servir de evidência.
export const MIN_VALID_OBSERVATION_PCT = 50;
// Piso absoluto de pixels (10 m) para considerar "ganho de mata" real e não ruído (0,1 ha).
export const MIN_GAIN_PIXELS = 10;

// Queda de cobertura de mata (em pontos percentuais da AOI) de um ano para o ano seguinte, voltando no tempo,
// acima da qual a cena do ano mais antigo é tratada como suspeita (fumaça, névoa, queimada não mascaradas).
// Mata não "nasce" 25 pontos em um ano: um ano antigo muito menos florestado que o seguinte é quase sempre artefato.
export const ANOMALY_DROP_PTS = 25;

export function isAnomalousForestDrop(olderCoverPct: number, newerCoverPct: number): boolean {
	return olderCoverPct < newerCoverPct - ANOMALY_DROP_PTS;
}

export interface ForestObservation {
	epochId: string;
	year: number;
	validPct: number;
	forestCoverPct: number;
	// Pixels que NÃO são mata no ano de referência e ERAM mata neste ano (0 na própria referência)
	forestInClearedPx: number;
}

export interface BackToForestRule {
	yearsBeforeClearing: number;
	minGainPct: number;
}

export type BackToForestDecision =
	| { done: false }
	| {
			done: true;
			years: number[]; // ordem cronológica crescente
			roles: Array<{ epochId: string; role: SeriesEpochRole }>;
			summary: SeriesPlanSummary;
	  };

// A volta no tempo só para quando a área sem mata de hoje já era (pelo menos) esta fração de mata.
export const TARGET_FOREST_PCT = 95;

export function gainTolerancePx(clearedPixels: number, rule: BackToForestRule): number {
	return Math.max(MIN_GAIN_PIXELS, Math.ceil((clearedPixels * rule.minGainPct) / 100));
}

// Depois de achar ganho de mata, quantos anos consecutivos sem novo ganho confirmam que a mata já estava lá.
// (Antes do primeiro ganho a busca continua até o piso: a janela do desmate pode ter vários anos sem mata.)
// 3 anos toleram um ano anômalo (fumaça/haze) logo antes da mata sem encerrar a busca.
export function patienceYears(rule: BackToForestRule): number {
	return Math.max(3, rule.yearsBeforeClearing + 1);
}

// Regra de negócio (Fase 2, v2 - por pixel).
//
//  C = pixels que NÃO são mata no ano de referência (área "desmatada/sem mata" hoje).
//  Voltando no tempo, `forestInClearedPx` = quantos desses pixels eram mata no ano analisado.
//  O ano com mata (F) é o ano mais recente, voltando no tempo, em que >= 95% de C era mata. Se nenhum chegar a 95%, usa o de maior cobertura ao esgotar a pesquisa. Inclui F e mais (yearsBeforeClearing - 1) anos anteriores.
//
//  Ex.: 2026 desmatado, mata em 2023, N=2 → 2026, 2025, 2024, 2023 e 2022.
//  Funciona para AOI inteira desmatada (C ≈ AOI) e para desmate parcial dentro de uma floresta (C = clareiras).
//  Sem clareira relevante (C pequeno): "forest_present_now" → referência + anos anteriores.
//  Sem ganho em nenhum ano examinado: a área já estava sem mata → referência × ano mais antigo examinado.
export function decideBackToForest(
	observations: readonly ForestObservation[],
	clearedPixels: number,
	rule: BackToForestRule,
	exhausted: boolean,
): BackToForestDecision {
	const usable = observations.filter((o, i) => i === 0 || o.validPct >= MIN_VALID_OBSERVATION_PCT);
	if (usable.length === 0) {
		return exhausted
			? {
					done: true,
					years: [],
					roles: [],
					summary: {
						outcome: 'insufficient_epochs',
						referenceYear: null,
						forestYear: null,
						clearingYear: null,
						startYear: null,
						years: [],
						notes: ['Nenhum ano com cena utilizável no período pesquisado.'],
					},
				}
			: { done: false };
	}

	const reference = usable[0]!;
	const tol = gainTolerancePx(clearedPixels, rule);
	const patience = patienceYears(rule);
	const notes: string[] = [];

	const finish = (
		picked: readonly ForestObservation[],
		outcome: SeriesPlanSummary['outcome'],
		forest: ForestObservation | null,
		clearing: ForestObservation | null,
		roles: Array<{ epochId: string; role: SeriesEpochRole }>,
	): BackToForestDecision => {
		const years = picked.map((o) => o.year).sort((a, b) => a - b);
		return {
			done: true,
			years,
			roles,
			summary: {
				outcome,
				referenceYear: reference.year,
				forestYear: forest ? forest.year : null,
				clearingYear: clearing ? clearing.year : null,
				startYear: years[0] ?? null,
				years,
				notes,
			},
		};
	};

	// Sem área relevante sem mata na referência: nada foi desmatado
	if (clearedPixels < MIN_GAIN_PIXELS) {
		const needed = Math.max(1, rule.yearsBeforeClearing - 1);
		if (usable.length - 1 < needed && !exhausted) return { done: false };
		const picked = usable.slice(0, 1 + Math.min(needed, usable.length - 1));
		notes.push('Sem áreas relevantes sem mata no ano de referência: nenhum desmatamento detectado por NDVI.');
		return finish(
			picked,
			'forest_present_now',
			reference,
			null,
			picked.map((o, i) => ({ epochId: o.epochId, role: i === 0 ? 'reference' : 'pre_clearing' })),
		);
	}

	// Volta no tempo até a área hoje sem mata ter >= 95% de mata. Não para na primeira "marquinha" de floresta.
	const targetPx = Math.ceil((clearedPixels * TARGET_FOREST_PCT) / 100);
	let bestIdx = 0;
	let bestGain = 0;
	let targetIdx = -1;
	let examined = 0;
	for (let i = 1; i < usable.length; i++) {
		const o = usable[i]!;
		examined++;
		if (o.forestInClearedPx >= bestGain + tol) {
			bestGain = o.forestInClearedPx;
			bestIdx = i;
		}
		if (o.forestInClearedPx >= targetPx) {
			targetIdx = i;
			break;
		}
	}
	const reached = targetIdx > 0;
	if (reached) {
		bestIdx = targetIdx;
		bestGain = usable[targetIdx]!.forestInClearedPx;
	}
	if (!reached && !exhausted) return { done: false };
	// Atingiu 95%: ainda precisa carregar os anos de mata anteriores pedidos (N - 1)
	if (reached && !exhausted && usable.length - targetIdx - 1 < rule.yearsBeforeClearing - 1) return { done: false };
	if (examined === 0) {
		notes.push('Não há anos anteriores com cena utilizável para comparar.');
	}

	if (bestIdx === 0) {
		// Nenhum ganho de mata nas áreas sem mata: já estavam sem mata em todos os anos examinados
		const last = usable[usable.length - 1]!;
		const picked = last.epochId === reference.epochId ? [reference] : [last, reference];
		notes.push(
			`Nas áreas sem mata em ${reference.year}, não havia mata em nenhum dos ${examined} ano(s) anteriores examinados (até ${last.year}): sem desmatamento recente nesta janela.`,
		);
		return finish(
			picked,
			'forest_not_found',
			null,
			null,
			picked.map((o) => ({ epochId: o.epochId, role: o === reference ? 'reference' : 'floor' })),
		);
	}

	const needed = rule.yearsBeforeClearing - 1;
	const available = usable.length - bestIdx - 1;
	const lastIdx = Math.min(usable.length - 1, bestIdx + needed);
	if (available < needed) {
		notes.push(`Só ${available + 1} de ${rule.yearsBeforeClearing} anos de mata anteriores ao desmate têm cena utilizável.`);
	}
	const picked = usable.slice(0, lastIdx + 1);
	const forest = usable[bestIdx]!;
	const clearing = usable[bestIdx - 1]!;
	const gainPct = Number(((bestGain / clearedPixels) * 100).toFixed(1));
	notes.push(
		`Desmate entre ${forest.year} (com mata) e ${clearing.year}: ${gainPct}% da área hoje sem mata ainda era mata em ${forest.year}.`,
	);
	if (gainPct < TARGET_FOREST_PCT) {
		notes.push(
			`Atenção: nenhum ano examinado chegou a ${TARGET_FOREST_PCT}% de mata nessa área; foi usado o ano de maior cobertura (${gainPct}%).`,
		);
	}
	const roles = picked.map((o, i) => {
		const role: SeriesEpochRole =
			i === 0 ? 'reference' : i < bestIdx ? 'clearing' : i === bestIdx ? 'forest' : 'pre_clearing';
		return { epochId: o.epochId, role };
	});
	return finish(picked, 'forest_found', forest, clearing, roles);
}
