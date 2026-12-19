import type { FeatureClass } from '../../../config/db/schema/enums.js';
import { type BrandInfo, brandHeaderHtml } from './brand.js';
import {
	DAMAGE_COLOR,
	DETECTED_COLOR,
	DETECTED_LEGEND_LABEL,
	LOT_COLOR,
	LOT_LEGEND_LABEL,
	REFERENCE_COLOR,
	REFERENCE_LEGEND_LABEL,
} from './annotationStyle.js';
import { ROAD_COLOR } from './mapOverlays.js';
import { ANNEX_CSS } from './plateAnnex.js';
import {
	type AutomaticAreas,
	automaticAreasBoxHtml,
	buildAutomaticAreaRows,
	damageHighlightHtml,
	detectedHighlightHtml,
	SUPPORT_MATERIAL_NOTE,
} from './areaStatements.js';
import { escapeHtmlStrict } from './plateTemplateHtml.js';
import { computeGraphicScaleBar, renderGraphicScaleBarSvg, renderTrueNorthArrowSvg } from './scaleBarSvg.js';
import {
	formatAreaPtBr,
	formatDmsCoordinate,
	formatDmsPrecise,
	formatScaleRatio,
	type LockedCartographicFrame,
	utmZoneLabelFromSrid,
} from './scaleAndLayout.js';

// Pranchas A4 paisagem da série. Cada `<section class="sheet">` vira uma página do PDF e um PNG avulso
// "com dados de verificação" (mapa do estado com o município, grade UTM, escala, legenda, proveniência).

const CSS = `
@page { size: 297mm 210mm; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; font-family: 'Liberation Sans','DejaVu Sans',Arial,sans-serif; color: #0F172A; }
.sheet { position: relative; width: 297mm; height: 210mm; overflow: hidden; page-break-after: always; break-after: page; background: #fff; }
.sheet:last-child { page-break-after: auto; break-after: auto; }
.band { position: absolute; left: 0; top: 0; right: 0; height: 12mm; background: #071d41; color: #fff; display: flex; align-items: center; justify-content: space-between; padding: 0 6mm; }
.band .t { font-size: 4.6mm; font-weight: 800; letter-spacing: .2mm; }
.band .s { font-size: 3mm; opacity: .85; }
.stripe { position: absolute; left: 0; top: 12mm; right: 0; height: 1mm; background: linear-gradient(90deg,#FFCD07 0 50%,#168821 50% 100%); }
.body { position: absolute; left: 6mm; right: 6mm; top: 16mm; bottom: 9mm; display: flex; gap: 5mm; }
.col-map { flex: 0 0 140.5mm; }
.col-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3mm; font-size: 2.9mm; }
.box { border: .3mm solid #94A3B8; border-radius: 1mm; padding: 1.6mm 2.4mm; }
.box h4 { margin: 0 0 1.2mm; font-size: 2.7mm; text-transform: uppercase; letter-spacing: .25mm; color: #1351B4; }
table.kv { width: 100%; border-collapse: collapse; }
table.kv td { padding: .5mm 0; vertical-align: top; }
table.kv td:first-child { color: #475569; width: 38%; padding-right: 2mm; }
table.grid { width: 100%; border-collapse: collapse; font-size: 2.8mm; }
table.grid th { text-align: left; background: #E8EEF9; padding: 1mm 1.5mm; font-size: 2.5mm; text-transform: uppercase; }
table.grid td { padding: .55mm 1.5mm; border-bottom: .2mm solid #E2E8F0; white-space: nowrap; }
table.grid td.w { white-space: normal; }
.legend { display: flex; flex-wrap: wrap; gap: 1.5mm 4mm; }
.sw { display: inline-block; width: 4mm; height: 2.6mm; vertical-align: middle; margin-right: 1.2mm; border: .25mm solid #0F172A; }
.foot { position: absolute; left: 6mm; right: 6mm; bottom: 2.4mm; font-size: 2.3mm; color: #64748B; display: flex; justify-content: space-between; }
.bar { height: 3.4mm; background: #1351B4; }
.box.grow { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
.box.grow svg { flex: 1 1 0; min-height: 0; width: 100%; }
table.vtx { width: 100%; border-collapse: collapse; font-size: 2.5mm; }
table.vtx td { padding: .25mm 0; white-space: nowrap; }
table.vtx td:first-child { color: #475569; padding-right: 1.5mm; }
.tgrid { position: absolute; left: 6mm; right: 6mm; top: 16mm; bottom: 9mm; display: grid; gap: 3mm; }
.cell { position: relative; min-height: 0; min-width: 0; display: flex; align-items: center; justify-content: center; background: #F1F5F9; }
.cell svg { max-width: 100%; max-height: 100%; }
.damage-highlight { border: .7mm solid ${DAMAGE_COLOR}; }
.detected-highlight { border: .7mm dashed #475569; }
.damage-area { font-size: 5.4mm; font-weight: 800; }
table.kv.auto td:first-child { width: 62%; }
.auto-note { font-size: 2.3mm; color: #475569; margin-top: 1mm; }
`;

const FEATURE_LEGEND: Record<FeatureClass, { label: string; color: string }> = {
	deforestation: { label: 'Desmatamento', color: '#D32F2F' },
	degradation: { label: 'Degradação', color: '#F57C00' },
	regrowth: { label: 'Rebrota', color: '#00C853' },
};

export interface SheetCommon {
	protocolCode: string;
	seriesNumber: number;
	title: string;
	municipality: string | null;
	uf: string | null;
	utmSrid: number;
	aoiAreaHa: number;
	aoiCenterLonLat: [number, number];
	frame: LockedCartographicFrame;
	insetSvg: string;
	// Vértices do perímetro da AOI (anel externo, sem o ponto de fechamento) e centroide
	aoiVertices: Array<{ lon: number; lat: number; e: number; n: number }>;
	// Dano ambiental marcado pelo analista (vértices já rotulados) e ponto de referência
	damage?: {
		areaHa: number;
		centroidLonLat: [number, number];
		vertices: Array<{ label: string; lon: number; lat: number; e: number; n: number }>;
	} | null;
	referencePoint?: [number, number] | null;
	// Ex.: "Sentinel-2 L2A (2021-2025); Landsat 5 (2008)"
	imageryLine: string;
	// Identificação do responsável: preparada, mas sem fonte de dados ainda (cadastro SEDAM); null = campos em branco
	responsible: { name: string | null; document: string | null; municipality: string | null };
	brand?: BrandInfo | null;
	issuerLine: string;
	emittedAtLabel: string;
	fingerprintShort: string;
}

function chrome(common: SheetCommon, headline: string, sub: string, inner: string): string {
	return `<section class="sheet">
	<div class="band"><div style="display:flex;align-items:center;min-width:0">${brandHeaderHtml(common.brand, 8.6)}<div class="t">${escapeHtmlStrict(headline)}</div></div><div class="s">${escapeHtmlStrict(sub)}</div></div>
	<div class="stripe"></div>
	${inner}
	<div class="foot"><span>SICAM · ${SUPPORT_MATERIAL_NOTE} · Protocolo ${escapeHtmlStrict(common.protocolCode)} · Série #${common.seriesNumber} · SIRGAS 2000 (EPSG:${common.utmSrid})</span><span>${escapeHtmlStrict(common.issuerLine)} · ${escapeHtmlStrict(common.emittedAtLabel)} · ${escapeHtmlStrict(common.fingerprintShort)}</span></div>
</section>`;
}

const MAX_VERTICES_LISTED = 6;

// Vértices do perímetro: graus/min/seg (como nas cartas-imagem de campo) + UTM, centroide ao final
function verticesBox(common: SheetCommon, maxListed = MAX_VERTICES_LISTED, showUtm = true): string {
	const { damage } = common;
	const vs = damage ? damage.vertices : common.aoiVertices.map((v, i) => ({ ...v, label: `V${i + 1}` }));
	if (vs.length === 0) return '';
	const shown = vs.slice(0, maxListed);
	const rows = shown
		.map(
			(v) =>
				`<tr><td>${v.label}</td><td>${escapeHtmlStrict(formatDmsPrecise(v.lat, 'lat'))}, ${escapeHtmlStrict(formatDmsPrecise(v.lon, 'lon'))}</td>${showUtm ? `<td style="text-align:right;color:#475569">E ${Math.round(v.e)} · N ${Math.round(v.n)}</td>` : ''}</tr>`,
		)
		.join('');
	const more = vs.length > shown.length ? `<div style="font-size:2.3mm;color:#64748B;margin-top:.6mm">+ ${vs.length - shown.length} vértices (lista completa no anexo).</div>` : '';
	const [lon, lat] = damage ? damage.centroidLonLat : common.aoiCenterLonLat;
	return `<div class="box"><h4>${damage ? 'Vértices do dano ambiental' : 'Vértices da AOI'}</h4><table class="vtx">${rows}
		<tr><td>${damage ? 'Centroide' : 'Centro'}</td><td>${escapeHtmlStrict(formatDmsPrecise(lat, 'lat'))}, ${escapeHtmlStrict(formatDmsPrecise(lon, 'lon'))}</td><td></td></tr></table>${more}</div>`;
}

function elaborationBox(common: SheetCommon): string {
	return `<div class="box"><h4>Carta elaborada através de</h4><table class="kv">
		<tr><td>Sistema</td><td>SICAM - Carta-Imagem e Análise Multitemporal</td></tr>
		<tr><td>Projeção</td><td>SIRGAS 2000 · UTM ${escapeHtmlStrict(utmZoneLabelFromSrid(common.utmSrid))} (EPSG:${common.utmSrid})</td></tr>
		<tr><td>Imagens</td><td>${escapeHtmlStrict(common.imageryLine)}</td></tr>
		<tr><td>Elaboração</td><td>${escapeHtmlStrict(common.emittedAtLabel)}</td></tr></table></div>`;
}

// Quadro de identificação do responsável; sem dados, imprime os campos em branco para preenchimento posterior
function responsibleBox(common: SheetCommon): string {
	const r = common.responsible;
	const line = (v: string | null) => (v ? escapeHtmlStrict(v) : '<span style="display:inline-block;width:100%;border-bottom:.2mm solid #CBD5E1">&nbsp;</span>');
	return `<div class="box"><h4>Identificação do responsável</h4><table class="kv">
		<tr><td>Nome</td><td>${line(r.name)}</td></tr>
		<tr><td>CPF / CNPJ</td><td>${line(r.document)}</td></tr>
		<tr><td>Município</td><td>${line(r.municipality)}</td></tr></table></div>`;
}

function infoBlocks(common: SheetCommon, rows: Array<[string, string]>, legendHtml: string): string {
	const scale = computeGraphicScaleBar(common.frame.scaleDenominator, 'A4');
	// Com dano marcado, o ponto informado é o centroide dele, o mesmo da lista de vértices
	const [lon, lat] = common.damage ? common.damage.centroidLonLat : common.aoiCenterLonLat;
	const centerLabel = common.damage ? 'Centroide do dano' : 'Centro da AOI';
	const kv = rows
		.map(([k, v]) => `<tr><td>${escapeHtmlStrict(k)}</td><td>${escapeHtmlStrict(v)}</td></tr>`)
		.join('');
	return `<div class="col-info">
		<div class="box grow"><h4>Localização no estado</h4>${common.insetSvg}</div>
		<div class="box"><h4>Dados de verificação</h4><table class="kv">
			<tr><td>Município / UF</td><td>${escapeHtmlStrict(common.municipality ?? '-')} / ${escapeHtmlStrict(common.uf ?? '-')}</td></tr>
			<tr><td>${centerLabel}</td><td>${formatDmsCoordinate(lat, 'lat')} · ${formatDmsCoordinate(lon, 'lon')}</td></tr>
			${areaKvRows(common)}
			<tr><td>Escala</td><td>${formatScaleRatio(common.frame.scaleDenominator)} (A4)</td></tr>
			${kv}</table></div>
		<div class="box"><h4>Legenda</h4><div class="legend">${legendHtml}</div>
			<div style="display:flex;align-items:flex-end;gap:5mm;margin-top:2mm">${renderGraphicScaleBarSvg(scale)}${renderTrueNorthArrowSvg(12)}</div></div>
		${elaborationBox(common)}
		${responsibleBox(common)}
	</div>`;
}

function areaKvRows(common: SheetCommon): string {
	return common.damage
		? `<tr><td>Dano ambiental</td><td><strong>${formatAreaPtBr(common.damage.areaHa, 4)} ha</strong></td></tr>
			<tr><td>Área do lote</td><td>${formatAreaPtBr(common.aoiAreaHa)} ha</td></tr>`
		: `<tr><td>Área da AOI</td><td>${formatAreaPtBr(common.aoiAreaHa)} ha</td></tr>`;
}

// Legenda dos mapas com grade UTM (folhas por ano e de comparação)
function mapLegend(common: SheetCommon): string {
	const outline = common.damage
		? `<span><i class="sw" style="background:#fff;border:.5mm solid ${DAMAGE_COLOR}"></i>Dano ambiental</span><span><i class="sw" style="background:#fff;border:.45mm dashed ${LOT_COLOR}"></i>${LOT_LEGEND_LABEL}</span>`
		: '<span><i class="sw" style="background:#FFD600"></i>Perímetro da AOI</span>';
	const reference = common.referencePoint
		? `<span><i class="sw" style="background:${REFERENCE_COLOR};border-radius:50%;width:2.6mm"></i>${REFERENCE_LEGEND_LABEL}</span>`
		: '';
	return outline + reference;
}

export function buildYearSheet(
	common: SheetCommon,
	d: {
		year: number;
		sensor: string;
		acquiredAt: string;
		cloudPct: number | null;
		forestCoverPct: number | null;
		role: string | null;
		// Imagem de 2 m mostrada no mapa, quando é outra que a cena do cálculo (Sentinel-2)
		shownImage?: { sensor: string; acquiredAt: string };
	},
	panelSvg: string,
): string {
	const rows: Array<[string, string]> = d.shownImage
		? [
				['Ano', String(d.year)],
				['Imagem do mapa', `${d.shownImage.sensor} · ${d.shownImage.acquiredAt}`],
				['Cena do cálculo', `${d.sensor} · ${d.acquiredAt}`],
			]
		: [
				['Ano / cena', `${d.year} · ${d.acquiredAt}`],
				['Sensor', d.sensor],
			];
	rows.push(
		['Nuvem na AOI (cena do cálculo)', d.cloudPct != null ? `${formatAreaPtBr(d.cloudPct, 1)}%` : '-'],
		['Mata na AOI (NDVI)', d.forestCoverPct != null ? `${formatAreaPtBr(d.forestCoverPct, 1)}%` : '-'],
	);
	if (d.role) rows.push(['Papel na série', d.role]);
	return chrome(
		common,
		`Cena de ${d.year} · ${common.title}`,
		`Carta-Imagem da série · ${d.shownImage?.acquiredAt ?? d.acquiredAt}`,
		`<div class="body"><div class="col-map">${panelSvg}<div style="margin-top:2.5mm">${verticesBox(common)}</div></div>${infoBlocks(common, rows, mapLegend(common))}</div>`,
	);
}

export function buildComparisonSheet(
	common: SheetCommon,
	d: {
		fromYear: number;
		toYear: number;
		fromDate: string;
		toDate: string;
		deforestationHa: number | null;
		degradationHa: number | null;
		regrowthHa: number | null;
		cloudMaskedHa: number | null;
		featureClasses: readonly FeatureClass[];
	},
	panelSvg: string,
): string {
	const f = (v: number | null) => (v == null ? '-' : `${formatAreaPtBr(v)} ha`);
	const rows: Array<[string, string]> = [
		['Período', `${d.fromYear} → ${d.toYear}`],
		['Cenas', `${d.fromDate} → ${d.toDate}`],
		['Desmatamento', f(d.deforestationHa)],
		['Degradação', f(d.degradationHa)],
		['Rebrota', f(d.regrowthHa)],
		['Mascarado (nuvem)', f(d.cloudMaskedHa)],
	];
	const used = new Set(d.featureClasses);
	const legend =
		mapLegend(common) +
		(Object.keys(FEATURE_LEGEND) as FeatureClass[])
			.filter((c) => used.has(c) || c === 'deforestation')
			.map((c) => `<span><i class="sw" style="background:${FEATURE_LEGEND[c].color}"></i>${FEATURE_LEGEND[c].label}</span>`)
			.join('');
	return chrome(
		common,
		`Comparação ${d.fromYear} → ${d.toYear} · ${common.title}`,
		`Marcações do NDVI sobre a cena de ${d.toYear}`,
		`<div class="body"><div class="col-map">${panelSvg}<div style="margin-top:2.5mm">${verticesBox(common)}</div></div>${infoBlocks(common, rows, legend)}</div>`,
	);
}

export interface SummaryData {
	// Avisos sobre as imagens de 2 m (por exemplo, ano que ficou fora do quadro por falta de imagem limpa)
	imageNotes?: readonly string[];
	status: string;
	strategy: string;
	referenceYear: number;
	presetName: string;
	engineVersion: string;
	planNotes: string[];
	planOutcomeLabel: string;
	epochs: Array<{ year: number; role: string; acquiredAt: string; sensor: string; forestCoverPct: number | null; inClearedPct: number | null }>;
	comparisons: Array<{ label: string; deforestationHa: number | null; degradationHa: number | null; regrowthHa: number | null }>;
	anchor: null | {
		year: number;
		sensor: string;
		acquiredAt: string;
		paired: boolean;
		ambiguousHa: number;
	};
	automaticAreas: AutomaticAreas;
}

function forestBars(epochs: SummaryData['epochs']): string {
	const items = epochs.filter((e) => e.forestCoverPct != null).sort((a, b) => a.year - b.year);
	if (items.length === 0) return '';
	const w = 130, h = 46, bw = Math.min(14, (w - 10) / items.length - 2);
	const bars = items
		.map((e, i) => {
			// O filtro acima só deixa épocas com cobertura informada
			const forestPct = e.forestCoverPct!;
			const x = 6 + i * (bw + 2);
			const bh = (forestPct / 100) * (h - 12);
			return `<rect x="${x}" y="${h - 6 - bh}" width="${bw}" height="${bh}" fill="#168821" /><text x="${x + bw / 2}" y="${h - 1.5}" font-size="2.6" text-anchor="middle">${e.year}</text><text x="${x + bw / 2}" y="${h - 7 - bh}" font-size="2.4" text-anchor="middle">${Math.round(forestPct)}%</text>`;
		})
		.join('');
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}mm" height="${h}mm" style="font-family:'Liberation Sans',Arial,sans-serif"><line x1="4" y1="${h - 6}" x2="${w - 2}" y2="${h - 6}" stroke="#475569" stroke-width=".3"/>${bars}</svg>`;
}

// Explica de onde veio a comparação com a data de corte legal
function anchorNoteBox(anchor: NonNullable<SummaryData['anchor']>): string {
	const method = anchor.paired
		? 'Comparação Landsat × Landsat.'
		: 'Sem Landsat de controle: comparação Landsat × Sentinel-2 (sujeita a viés de sensor).';
	return `<div class="box"><h4>Âncora legal ${anchor.year} (${escapeHtmlStrict(anchor.sensor)}, ${anchor.acquiredAt})</h4>
		<div>Área ambígua: ${formatAreaPtBr(anchor.ambiguousHa)} ha.</div>
		<div style="font-size:2.4mm;color:#475569;margin-top:1mm">${method} Indicativo; confirmar por curadoria.</div></div>`;
}

export function buildSummarySheet(common: SheetCommon, d: SummaryData): string {
	const f = (v: number | null) => (v == null ? '-' : formatAreaPtBr(v));
	const epochRows = d.epochs
		.map((e) => `<tr><td>${e.year}</td><td class="w">${escapeHtmlStrict(e.role)}</td><td>${e.acquiredAt}</td><td>${escapeHtmlStrict(e.sensor)}</td><td>${e.forestCoverPct != null ? formatAreaPtBr(e.forestCoverPct, 1) + '%' : '-'}</td><td>${e.inClearedPct != null ? formatAreaPtBr(e.inClearedPct, 1) + '%' : '-'}</td></tr>`)
		.join('');
	const cmpRows = d.comparisons
		.map((c) => `<tr><td>${escapeHtmlStrict(c.label)}</td><td>${f(c.deforestationHa)}</td><td>${f(c.degradationHa)}</td><td>${f(c.regrowthHa)}</td></tr>`)
		.join('');
	const damageBox = common.damage ? damageHighlightHtml(common.damage.areaHa) : detectedHighlightHtml(d.automaticAreas.suppression, d.automaticAreas.unreviewedCount);
	const automaticBox = automaticAreasBoxHtml(buildAutomaticAreaRows(d.automaticAreas), d.automaticAreas.unreviewedCount);
	const anchor = d.anchor ? anchorNoteBox(d.anchor) : '';
	const notes = d.planNotes.map((n) => `<li>${escapeHtmlStrict(n)}</li>`).join('');
	const imageNotes = (d.imageNotes ?? []).map((n) => `<li>${escapeHtmlStrict(n)}</li>`).join('');
	const inner = `<div class="body">
		<div class="col-info" style="flex:0 0 118mm">
			<div class="box"><h4>Localização no estado</h4>${common.insetSvg}</div>
			<div class="box"><h4>Série</h4><table class="kv">
				<tr><td>Caso</td><td>${escapeHtmlStrict(common.title)}</td></tr>
				<tr><td>Município / UF</td><td>${escapeHtmlStrict(common.municipality ?? '-')} / ${escapeHtmlStrict(common.uf ?? '-')}</td></tr>
				${areaKvRows(common)}
				<tr><td>Estratégia</td><td>${escapeHtmlStrict(d.strategy)} · referência ${d.referenceYear}</td></tr>
				<tr><td>Preset / motor</td><td>${escapeHtmlStrict(d.presetName)} · ${escapeHtmlStrict(d.engineVersion)}</td></tr>
				<tr><td>Resultado do plano</td><td>${escapeHtmlStrict(d.planOutcomeLabel)}</td></tr></table></div>
			${damageBox}
			${automaticBox}
			${anchor}
		</div>
		<div class="col-info">
			<div class="box"><h4>Cobertura de mata por ano (NDVI)</h4>${forestBars(d.epochs)}</div>
			<div class="box"><h4>Épocas</h4><table class="grid"><tr><th>Ano</th><th>Papel</th><th>Cena</th><th>Sensor</th><th>Mata</th><th>Mata em área hoje s/ mata</th></tr>${epochRows}</table></div>
			<div class="box"><h4>Comparações (ha)</h4><table class="grid"><tr><th>Período</th><th>Desmat.</th><th>Degrad.</th><th>Rebrota</th></tr>${cmpRows}</table></div>
			${notes ? `<div class="box"><h4>Observações do plano</h4><ul style="margin:0;padding-left:4mm">${notes}</ul></div>` : ''}
			${imageNotes ? `<div class="box"><h4>Imagens de 2 m</h4><ul style="margin:0;padding-left:4mm">${imageNotes}</ul></div>` : ''}
		</div></div>`;
	return chrome(common, `Série #${common.seriesNumber} · ${common.title}`, 'Relatório de análise multitemporal', inner);
}

export interface TemporalPanelItem {
	svg: string;
}

// Quadro temporal: todos os anos da série na mesma moldura (estilo "análise temporal das imagens de satélite").
// `portrait` define 4×2 (cenas mais altas que largas) ou 3×2 por página.
export function buildTemporalSheets(
	common: SheetCommon,
	panels: readonly TemporalPanelItem[],
	aspectWOverH: number,
): string[] {
	// Escolhe colunas (2-4, no máximo 2 linhas por página) que deixam cada quadro o maior possível
	const AREA_W = 285;
	const AREA_H = 185;
	const GAP = 3;
	let best = { cols: 3, score: -1, pages: Number.POSITIVE_INFINITY };
	for (const cols of [2, 3, 4]) {
		const rows = Math.min(2, Math.ceil(panels.length / cols));
		const cellW = (AREA_W - GAP * (cols - 1)) / cols;
		const cellH = (AREA_H - GAP * (rows - 1)) / rows;
		const score = Math.min(cellW, cellH * aspectWOverH);
		const pagesNeeded = Math.ceil(panels.length / (cols * 2));
		// Menos páginas primeiro (o quadro cabe numa folha, como nas cartas de campo); depois o maior quadro
		if (pagesNeeded < best.pages || (pagesNeeded === best.pages && score > best.score)) best = { cols, score, pages: pagesNeeded };
	}
	const cols = best.cols;
	const perPage = cols * 2;
	const pages = Math.ceil(panels.length / perPage);
	const out: string[] = [];
	for (let p = 0; p < pages; p++) {
		const slice = panels.slice(p * perPage, (p + 1) * perPage);
		const rows = Math.ceil(slice.length / cols) > 1 ? 2 : 1;
		const cells = slice.map((c) => `<div class="cell">${c.svg}</div>`).join('');
		out.push(
			chrome(
				common,
				`Análise temporal das imagens de satélite · ${common.title}`,
				`${common.municipality ?? ''}${common.uf ? ' / ' + common.uf : ''}${pages > 1 ? ` · ${p + 1}/${pages}` : ''}`,
				`<div class="tgrid" style="grid-template-columns:repeat(${cols},1fr);grid-template-rows:repeat(${rows},1fr)">${cells}</div>`,
			),
		);
	}
	return out;
}

export interface MainSheetData {
	mapSvg: string;
	sketchSvg: string;
	roadsAvailable: boolean;
	referenceLabel: string;
	outcomeLabel: string;
	automaticAreas: AutomaticAreas;
	// Verdadeiro quando o mapa traz o contorno do desmatamento detectado; só então a legenda o menciona
	detectedOutlineShown?: boolean;
}

// Carta principal (uma folha): mapa grande da referência com a AOI e o ponto de referência, localização no estado,
// croqui de acesso, legenda, vértices, resultado da série, elaboração e identificação do responsável.
export function buildMainSheet(common: SheetCommon, d: MainSheetData): string {
	const damageBox = common.damage ? damageHighlightHtml(common.damage.areaHa) : detectedHighlightHtml(d.automaticAreas.suppression, d.automaticAreas.unreviewedCount);
	const automaticBox = automaticAreasBoxHtml(buildAutomaticAreaRows(d.automaticAreas), d.automaticAreas.unreviewedCount);
	return chrome(
		common,
		`Carta-Imagem · ${common.title}`,
		'Análise temporal das imagens de satélite',
		`<div class="body" style="gap:3mm">
			<div style="flex:0 0 122mm;min-width:0;display:flex;flex-direction:column;gap:1.5mm">
				<div style="flex:1;min-height:0;position:relative">${d.mapSvg}</div>
				<div style="font-size:2.4mm;color:#475569">${escapeHtmlStrict(d.referenceLabel)}</div>
			</div>
			<div class="col-info" style="flex:0 0 78mm;gap:2mm">
				<div class="box"><h4>Município de ${escapeHtmlStrict(common.municipality ?? '-')}${common.uf ? ' / ' + escapeHtmlStrict(common.uf) : ''}</h4>${common.insetSvg}</div>
				<div class="box" style="padding:1.2mm"><h4 style="margin-left:1.2mm">Croqui de acesso</h4>${d.sketchSvg}</div>
				${elaborationBox(common)}
			</div>
			<div class="col-info" style="flex:1;gap:2mm">
				<div class="box"><h4>Legenda</h4><div class="legend" style="flex-direction:column;gap:.8mm">
					<span><i class="sw" style="background:#E11D48;border-radius:50%;width:2.6mm"></i>${common.referencePoint ? REFERENCE_LEGEND_LABEL : 'Ponto de referência (centro da AOI)'}</span>
					${
						common.damage
							? `<span><i class="sw" style="background:#fff;border:.5mm solid ${DAMAGE_COLOR}"></i>Dano ambiental de ${formatAreaPtBr(common.damage.areaHa, 4)} hectares</span>
					<span><i class="sw" style="background:#fff;border:.45mm dashed ${LOT_COLOR}"></i>${LOT_LEGEND_LABEL}: ${formatAreaPtBr(common.aoiAreaHa, 4)} ha</span>`
							: `<span><i class="sw" style="background:#fff;border:.5mm solid #E11D48"></i>Área de análise (AOI): ${formatAreaPtBr(common.aoiAreaHa, 4)} ha</span>`
					}
					${d.detectedOutlineShown ? `<span><i class="sw" style="background:#fff;border:.45mm dashed ${DETECTED_COLOR}"></i>${DETECTED_LEGEND_LABEL}</span>` : ''}
					<span><i class="sw" style="background:${ROAD_COLOR}"></i>Estradas (mapa e croqui)</span>
					<span><i class="sw" style="background:#fff;border:.45mm dashed #0F172A"></i>Limite municipal</span></div></div>
				${damageBox}
				${automaticBox}
				<div class="box"><h4>Resultado da série</h4><div>${escapeHtmlStrict(d.outcomeLabel)}</div></div>
				${verticesBox(common, MAX_VERTICES_LISTED, false)}
				${responsibleBox(common)}
			</div>
		</div>`,
	);
}

// Folha do croqui de acesso (vias do OpenStreetMap em torno da AOI)
export function buildAccessSheet(common: SheetCommon, sketchSvg: string, roadsAvailable: boolean): string {
	return chrome(
		common,
		`Croqui de acesso · ${common.title}`,
		`${common.municipality ?? ''}${common.uf ? ' / ' + common.uf : ''}`,
		`<div class="body"><div class="col-map" style="flex:0 0 178mm">${sketchSvg}</div>
		<div class="col-info">
			<div class="box"><h4>Legenda</h4><div class="legend">
				<span><i class="sw" style="background:#E11D48"></i>Área de análise (AOI) · ${formatAreaPtBr(common.aoiAreaHa)} ha</span>
				<span><i class="sw" style="background:#B45309"></i>Rodovias principais</span>
				<span><i class="sw" style="background:#475569"></i>Vias secundárias</span>
				<span><i class="sw" style="background:#94A3B8"></i>Vias locais</span>
				<span><i class="sw" style="background:#B6BDC8"></i>Estradas / trilhas</span></div></div>
			<div class="box"><h4>Fonte</h4><div>${roadsAvailable ? 'Base viária do OpenStreetMap, obtida na elaboração desta carta.' : 'Base viária indisponível na elaboração desta carta.'} Vias mapeadas colaborativamente: podem estar incompletas ou desatualizadas; confirmar em campo. © Colaboradores do OpenStreetMap (ODbL).</div></div>
			${verticesBox(common)}
			${responsibleBox(common)}
		</div></div>`,
	);
}

export function wrapSheetsHtml(sheets: readonly string[]): string {
	return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><style>${CSS}${ANNEX_CSS}</style></head><body>${sheets.join('\n')}</body></html>`;
}
