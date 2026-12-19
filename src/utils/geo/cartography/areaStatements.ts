// Como as áreas aparecem na carta. São dois tipos que nunca podem ser misturados nem somados:
// 1. a área do dano ambiental, delimitada pelo analista (é a que vale);
// 2. as áreas calculadas por satélite (indicativas), cada uma sempre acompanhada da data da imagem.
// O dano delimitado é opcional. Sem ele, o destaque da carta é a área de floresta suprimida detectada por satélite.
import { escapeHtmlStrict } from './plateTemplateHtml.js';
import { formatAreaPtBr } from './scaleAndLayout.js';

export const AUTOMATIC_AREAS_TITLE = 'Análise automática por satélite (indicativa)';
export const AUTOMATIC_AREAS_NOTE =
	'Valores calculados por sensoriamento remoto; medem períodos e recortes diferentes da área delimitada.';
export const SUPPORT_MATERIAL_NOTE = 'Material de apoio';
export const UNREVIEWED_TITLE = 'Detecção automática não revisada';

// Quantas marcações do sistema ninguém confirmou nem descartou ainda (o analista pode emitir assim, de propósito)
export function countFeaturesNotReviewed(features: ReadonlyArray<{ reviewStatus: string }>): number {
	return features.filter((feature) => feature.reviewStatus === 'auto_detected').length;
}

// Aviso que a carta mostra quando há marcação sem revisão. Sem nenhuma, não mostra nada.
export function unreviewedNoticeHtml(unreviewedCount: number): string {
	if (unreviewedCount <= 0) {
		return '';
	}
	return `<div class="auto-note unreviewed-note"><strong>${UNREVIEWED_TITLE}:</strong> ${unreviewedCount} marcação(ões) não foram confirmadas por um analista. Os valores são indicativos.</div>`;
}

export interface AutomaticAreas {
	// Datas já no formato dd/mm/aaaa
	referenceDate: string;
	clearedNow: { areaHa: number; percentOfLot: number } | null;
	suppression: { fromDate: string; toDate: string; areaHa: number } | null;
	anchor: { year: number; imageDate: string; consolidatedHa: number; afterCutoffHa: number } | null;
	// Resultado da regra temporal (série "história anual")
	history?: { sinceYear: number; suppressedHa: number; regrowthHa: number } | null;
	// Marcações automáticas sem revisão nas comparações da série; maior que zero faz a carta avisar
	unreviewedCount?: number;
}

// Converte "aaaa-mm-dd" (ou uma data ISO completa) para "dd/mm/aaaa"
export function toBrazilianDate(isoDate: string): string {
	return isoDate.slice(0, 10).split('-').reverse().join('/');
}

export function buildAutomaticAreaRows(areas: AutomaticAreas): Array<[string, string]> {
	const rows: Array<[string, string]> = [];

	if (areas.clearedNow) {
		const percent = formatAreaPtBr(areas.clearedNow.percentOfLot, 1);
		rows.push([
			`Área do lote sem floresta em ${areas.referenceDate}`,
			`${formatAreaPtBr(areas.clearedNow.areaHa)} ha (${percent}% do lote)`,
		]);
	}

	if (areas.suppression) {
		rows.push([
			`Floresta suprimida entre ${areas.suppression.fromDate} e ${areas.suppression.toDate}`,
			`${formatAreaPtBr(areas.suppression.areaHa)} ha`,
		]);
	}

	if (areas.history) {
		rows.push([
			`Perderam a mata ao menos uma vez (${areas.history.sinceYear} até ${areas.referenceDate})`,
			`${formatAreaPtBr(areas.history.suppressedHa)} ha`,
		]);
		rows.push([`Dessa área, em regeneração em ${areas.referenceDate}`, `${formatAreaPtBr(areas.history.regrowthHa)} ha`]);
	}

	if (areas.anchor) {
		rows.push([`Já sem floresta em ${areas.anchor.imageDate}`, `${formatAreaPtBr(areas.anchor.consolidatedHa)} ha`]);
		rows.push([
			`Suprimida após ${areas.anchor.year} (até ${areas.referenceDate})`,
			`${formatAreaPtBr(areas.anchor.afterCutoffHa)} ha`,
		]);
	}

	return rows;
}

// Destaque da área delimitada pelo analista
export function damageHighlightHtml(damageAreaHa: number): string {
	return `<div class="box damage-highlight"><h4>Área do dano ambiental</h4><div class="damage-area">${formatAreaPtBr(damageAreaHa, 4)} ha</div></div>`;
}

export const DETECTED_HIGHLIGHT_TITLE = 'Desmatamento detectado (indicativo)';
export const DETECTED_HIGHLIGHT_NOTE = 'Detectado automaticamente por satélite; confirmar na revisão do analista.';

// Destaque usado quando não há dano delimitado: a floresta suprimida que a série detectou, com o período das imagens
export function detectedHighlightHtml(suppression: AutomaticAreas['suppression'], unreviewedCount = 0): string {
	if (!suppression) {
		return '';
	}
	const period = `${suppression.fromDate} a ${suppression.toDate}`;
	return `<div class="box detected-highlight"><h4>${DETECTED_HIGHLIGHT_TITLE}</h4><div class="damage-area">${formatAreaPtBr(suppression.areaHa, 4)} ha</div><div class="auto-note">Floresta suprimida entre ${escapeHtmlStrict(period)}. ${DETECTED_HIGHLIGHT_NOTE}</div>${unreviewedNoticeHtml(unreviewedCount)}</div>`;
}

export function automaticAreasBoxHtml(rows: ReadonlyArray<[string, string]>, unreviewedCount = 0): string {
	const tableRows = rows
		.map(([label, value]) => `<tr><td>${escapeHtmlStrict(label)}</td><td>${escapeHtmlStrict(value)}</td></tr>`)
		.join('');
	return `<div class="box"><h4>${AUTOMATIC_AREAS_TITLE}</h4><table class="kv auto">${tableRows}</table><div class="auto-note">${AUTOMATIC_AREAS_NOTE}</div>${unreviewedNoticeHtml(unreviewedCount)}</div>`;
}
