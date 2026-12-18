// Frases sobre as âncoras que entram nas observações do plano da série.
import type { SeriesAnchorSummary } from '../config/db/schema/series.js';

export function legalAnchorNote(anchor: SeriesAnchorSummary): string {
	const days = Math.abs(anchor.daysFromCutoff);
	const direction = anchor.daysFromCutoff >= 0 ? 'depois' : 'antes';
	const pairing = anchor.paired
		? 'comparação Landsat × Landsat'
		: 'sem Landsat de controle, comparação Landsat × Sentinel-2 (sujeita a viés de sensor)';

	let split = `dos ${anchor.clearedNowHa} ha hoje sem mata, ${anchor.consolidatedHa} ha já estavam sem mata`;
	split += ` e ${anchor.afterCutoffHa} ha tinham mata em ${anchor.year} (desmatados depois)`;
	if (anchor.ambiguousHa > 0) {
		split += `; ${anchor.ambiguousHa} ha ambíguos (discordância entre sensores)`;
	}
	if (anchor.undeterminedHa > 0) {
		split += `; ${anchor.undeterminedHa} ha indeterminados`;
	}

	return `Âncora ${anchor.year} (${anchor.sensor}, ${anchor.acquiredAt}, ${days} dia(s) ${direction} de 22/07; ${pairing}): ${split}.`;
}

export function historicalAnchorNote(anchor: SeriesAnchorSummary): string {
	return `Referência histórica ${anchor.year} (${anchor.sensor}, ${anchor.acquiredAt}): ${anchor.forestCoverPct}% da área com mata.`;
}

export function anchorFailureNote(year: number, isLegal: boolean, error: unknown): string {
	const label = isLegal ? 'Âncora' : 'Referência histórica';
	const reason = error instanceof Error ? error.message : 'erro desconhecido';
	return `${label} ${year} indisponível: ${reason}`.slice(0, 300);
}
