import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { SeriesAnchorSummary, SeriesPlanSummary, SeriesStrategy } from '../config/db/schema/series.js';
import { toBrazilianDate } from '../utils/geo/cartography/areaStatements.js';
import { LEGAL_ANCHOR_YEAR } from '../utils/geo/core/anchorClassification.js';

// Pequenas funções de formatação usadas na montagem do pacote da série.
// Ficam separadas para o arquivo principal ler como uma receita, sem "if" repetido a cada linha.

// O PostgreSQL devolve números decimais como texto; aqui viram number (ou null quando não há valor)
export function numberOrNull(value: string | number | null | undefined): number | null {
	if (value === null || value === undefined) {
		return null;
	}
	return Number(value);
}

// Dia no formato aaaa-mm-dd; sem data conhecida, um traço
export function isoDayOrDash(date: Date | null | undefined): string {
	return date ? date.toISOString().slice(0, 10) : '-';
}

// Texto do papel da cena na série; sem papel (ou papel desconhecido), devolve o próprio código ou null
export function roleLabelOrNull(role: string | null | undefined, labels: Record<string, string>): string | null {
	if (!role) {
		return null;
	}
	return labels[role] ?? role;
}

// ---- Textos fixos e pequenos cálculos de data e hash usados nas pranchas e no manifesto ----

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

const SENSOR_LABEL: Record<string, string> = {
	aws_earth_search: 'Sentinel-2 L2A (AWS Earth Search)',
	inpe_bdc: 'Sentinel-2 L2A (INPE BDC)',
};

// Nome do sensor a partir do provedor da cena; sem provedor, um traço
export function sensorLabel(provider: string | null): string {
	return provider ? (SENSOR_LABEL[provider] ?? provider) : '-';
}

export const ROLE_LABEL: Record<string, string> = {
	reference: 'Referência',
	clearing: 'Desmate',
	forest: 'Último ano com mata',
	pre_clearing: 'Anterior ao desmate',
	floor: 'Mais antigo examinado',
};

export const STRATEGY_LABEL: Record<SeriesStrategy, string> = {
	back_to_forest: 'Automática (voltar até achar mata)',
	annual_history: 'História anual (regra temporal)',
	fixed_years: 'Anos definidos',
};

const OUTCOME_LABEL: Record<string, string> = {
	forest_found: 'Mata encontrada: desmate localizado no período',
	forest_present_now: 'Sem desmatamento relevante no ano de referência',
	forest_not_found: 'Sem mata recuperável nos anos examinados',
	insufficient_epochs: 'Cenas insuficientes para decidir',
};

// Texto do resultado do plano; sem plano, um traço
export function planOutcomeLabel(plan: SeriesPlanSummary | null | undefined): string {
	return plan ? (OUTCOME_LABEL[plan.outcome] ?? plan.outcome) : '-';
}

// Todas as âncoras medidas, da mais antiga para a mais recente
export function listAnchors(plan: SeriesPlanSummary | null | undefined): SeriesAnchorSummary[] {
	const anchors = [...(plan?.historicalAnchors ?? []), ...(plan?.anchor ? [plan.anchor] : [])];
	return anchors.sort((a, b) => a.year - b.year);
}

export function anchorPanelTitle(year: number): string {
	return year === LEGAL_ANCHOR_YEAR ? `Âncora legal ${year}` : `Referência histórica ${year}`;
}

// Trecho da linha "Imagens" da carta que cita as cenas Landsat
export function landsatImageryLabel(anchors: readonly SeriesAnchorSummary[]): string {
	return anchors.length > 0 ? `; Landsat (${anchors.map((anchor) => anchor.year).join(' e ')})` : '';
}

// Data da cena Sentinel-2 do ano (aaaa-mm-dd); sem cena, usa o meio do ano
export function sceneDateOfYear(epochs: ReadonlyArray<{ year: number; acquiredAt: Date | null }>, year: number): string {
	const epoch = epochs.find((item) => item.year === year && item.acquiredAt);
	return epoch?.acquiredAt ? epoch.acquiredAt.toISOString().slice(0, 10) : `${year}-07-15`;
}

// Data da cena no formato dd/mm/aaaa; sem data conhecida, mostra só o ano
export function epochDateLabel(acquiredAt: Date | null | undefined, year: number): string {
	return acquiredAt ? toBrazilianDate(acquiredAt.toISOString()) : String(year);
}

// Imagem em JPEG (qualidade 93) como data URI
export async function toJpegDataUri(png: Buffer): Promise<string> {
	const jpg = await toJpegBuffer(png);
	return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

export function toJpegBuffer(png: Buffer): Promise<Buffer> {
	return sharp(png).jpeg({ quality: 93, mozjpeg: true }).toBuffer();
}
