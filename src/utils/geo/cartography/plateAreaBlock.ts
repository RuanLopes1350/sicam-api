// Bloco de áreas da prancha de uma execução. A área do dano (delimitada pelo analista) fica em destaque,
// fora da tabela; a tabela traz só os números calculados por satélite, com as datas das duas imagens.
import type { CartographyRunBundle } from '../../../repository/cartographyRepository.js';
import {
	AUTOMATIC_AREAS_NOTE,
	AUTOMATIC_AREAS_TITLE,
	countFeaturesNotReviewed,
	toBrazilianDate,
	unreviewedNoticeHtml,
} from './areaStatements.js';
import { formatAreaPtBr } from './scaleAndLayout.js';

function percentOfLot(areaHa: number, lotAreaHa: number): string {
	const percent = lotAreaHa > 0 ? Math.min(100, (areaHa / lotAreaHa) * 100) : 0;
	return `${formatAreaPtBr(percent, 2)}%`;
}

function areaRow(label: string, areaHa: number, lotAreaHa: number): string {
	return `<tr><td>${label}</td><td class="num">${formatAreaPtBr(areaHa, 4)}</td><td class="num">${percentOfLot(areaHa, lotAreaHa)}</td></tr>`;
}

export function buildPlateAreaBlockHtml(bundle: CartographyRunBundle): string {
	const lotAreaHa = bundle.aoiAreaHa;
	const t0Date = toBrazilianDate(bundle.t0AcquiredAt.toISOString());
	const t1Date = toBrazilianDate(bundle.t1AcquiredAt.toISOString());

	const damageLine = bundle.damage
		? `<div class="damage-line">Área do dano ambiental: <strong>${formatAreaPtBr(bundle.damage.areaHa, 4)} ha</strong></div>`
		: '';

	const rows = [
		areaRow('Área analisada sem nuvem', bundle.validAnalyzedHa, lotAreaHa),
		areaRow('Encoberta por nuvem ou sombra', bundle.cloudMaskedHa, lotAreaHa),
		areaRow('Floresta suprimida', bundle.deforestationHa, lotAreaHa),
		areaRow('Degradação florestal', bundle.degradationHa, lotAreaHa),
		areaRow('Regeneração florestal', bundle.regrowthHa, lotAreaHa),
		areaRow('Sem mudança', bundle.stableHa, lotAreaHa),
	].join('');

	return `${damageLine}
            <div class="lot-line">Área do lote analisado: ${formatAreaPtBr(lotAreaHa, 4)} ha</div>
            <div class="auto-title">${AUTOMATIC_AREAS_TITLE}: entre ${t0Date} e ${t1Date}</div>
            <table class="quant-table">
              <thead><tr><th>Classe / cobertura</th><th class="num">Área (ha)</th><th class="num">% do lote</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
            <div class="auto-note">${AUTOMATIC_AREAS_NOTE}</div>
            ${unreviewedNoticeHtml(countFeaturesNotReviewed(bundle.activeFeatures))}`;
}
