// Folha de anexo com os cruzamentos legais. Nunca afirma que a área é "regular":
// só diz o que foi encontrado (ou não) nas bases consultadas e em que data.
import type { LegalCrossing, LegalOverlap } from '../../../repository/legalRepository.js';
import { SUPPORT_MATERIAL_NOTE, toBrazilianDate } from './areaStatements.js';
import { escapeHtmlStrict } from './plateTemplateHtml.js';
import { formatAreaPtBr } from './scaleAndLayout.js';

// O que passar disso é resumido em uma linha, para a folha não estourar
const MAX_ROWS = 30;

export const LEGAL_CAUTIONS = [
	'Sobreposição que vá embasar autuação deve ser conferida na fonte de origem.',
	'Não constar na lista de autorizações não prova que o corte foi irregular.',
];

function overlapRow(overlap: LegalOverlap): string {
	const date = overlap.referenceDate ? toBrazilianDate(overlap.referenceDate) : '-';
	const damage = overlap.damageHa === null ? '-' : `${formatAreaPtBr(overlap.damageHa)} ha`;
	return `<tr><td>${escapeHtmlStrict(overlap.label)}</td><td>${escapeHtmlStrict(overlap.reference ?? '-')}</td><td>${date}</td>
    <td>${formatAreaPtBr(overlap.lotHa)} ha</td><td>${damage}</td></tr>`;
}

function overlapsSection(overlaps: readonly LegalOverlap[]): string {
	if (overlaps.length === 0) {
		return '<p class="legal-none">Nenhuma sobreposição nas bases consultadas nas datas abaixo.</p>';
	}
	const hidden = overlaps.length - MAX_ROWS;
	const more = hidden > 0 ? `<p>Mais ${hidden} sobreposição(ões) não listada(s) nesta folha.</p>` : '';
	return `<table class="legal-table"><thead><tr><th>Base</th><th>Número ou nome</th><th>Data</th><th>No lote</th><th>No dano</th></tr></thead>
    <tbody>${overlaps.slice(0, MAX_ROWS).map(overlapRow).join('')}</tbody></table>${more}`;
}

export function buildLegalAnnexPage(params: { crossing: LegalCrossing; protocol: string; issueLabel: string }): string {
	const sources = params.crossing.sources
		.map((source) => {
			const when = source.consultedAt ? `consultada em ${toBrazilianDate(source.consultedAt)}` : 'não consultada';
			return `<li>${escapeHtmlStrict(source.label)}: ${when}</li>`;
		})
		.join('');

	return `<div class="sheet annex">
      <div class="annex-head"><span>ANEXO - CRUZAMENTOS COM BASES PÚBLICAS</span><span>${escapeHtmlStrict(params.protocol)} · ${escapeHtmlStrict(params.issueLabel)}</span></div>
      ${overlapsSection(params.crossing.overlaps)}
      <div class="legal-sources"><div class="annex-title">Bases (GeoServer público da SEDAM/RO)</div><ul>${sources}</ul></div>
      <div class="annex-key">${LEGAL_CAUTIONS.join(' ')}</div>
      <div class="annex-foot"><span>${SUPPORT_MATERIAL_NOTE}</span></div>
    </div>`;
}
