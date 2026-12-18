import type { PaperFormat } from '../../../config/db/schema/enums.js';
import type { CartographyRunBundle } from '../../../repository/cartographyRepository.js';
import type { AoiPolygonGeoJson } from '../../validation/caseValidation.js';
import { projectCoords } from '../projRegistry.js';
import { SUPPORT_MATERIAL_NOTE } from './areaStatements.js';
import { buildLegalAnnexPage } from './legalAnnex.js';
import { escapeHtmlStrict } from './plateTemplateHtml.js';
import { formatAreaPtBr, formatDmsPrecise, utmZoneLabelFromSrid } from './scaleAndLayout.js';

export interface PerimeterVertex {
	lon: number;
	lat: number;
	e: number;
	n: number;
}

// Vértices do anel externo da AOI, sem repetir o ponto de fechamento, em geográficas e UTM
export function listPerimeterVertices(aoiGeoJson: AoiPolygonGeoJson, utmSrid: number): PerimeterVertex[] {
	// Todo polígono da AOI tem o anel externo
	const ring = aoiGeoJson.coordinates[0]!;
	const first = ring[0];
	const last = ring[ring.length - 1];
	// Anel de polígono sempre tem ponto de fechamento; só confere se ele repete o primeiro
	const isClosed = first![0] === last![0] && first![1] === last![1];
	return (isClosed ? ring.slice(0, -1) : ring).map(([lon, lat]) => {
		const [e, n] = projectCoords('EPSG:4674', `EPSG:${utmSrid}`, lon, lat);
		return { lon, lat, e, n };
	});
}

// Linhas de tabela por coluna; a primeira página perde espaço para a identificação
const ROWS_PER_COLUMN: Record<PaperFormat, { first: number; next: number }> = {
	A4: { first: 28, next: 36 },
	A3: { first: 46, next: 54 },
};
const COLUMNS = 2;

export function paginateVertices(
	total: number,
	paperFormat: PaperFormat,
	firstPageReservedRows = 0,
): Array<[number, number]> {
	const base = ROWS_PER_COLUMN[paperFormat];
	const rows = { first: base.first - firstPageReservedRows, next: base.next };
	const pages: Array<[number, number]> = [];
	let start = 0;
	do {
		const size = (pages.length === 0 ? rows.first : rows.next) * COLUMNS;
		pages.push([start, Math.min(total, start + size)]);
		start += size;
	} while (start < total);
	return pages;
}

export const ANNEX_CSS = `
    .sheet.annex { padding: 8mm; color: #0F172A; }
    .annex { display: flex; flex-direction: column; gap: 3mm; break-before: page; page-break-before: always; overflow: hidden; }
    .annex-head { display: flex; justify-content: space-between; align-items: center; background: #0F172A; color: #F8FAFC; padding: 2.5mm 4mm; font-size: 3.6mm; font-weight: 700; }
    .annex h4 { margin-top: 0; }
    .annex-boxes { display: flex; gap: 3mm; }
    .annex-box { flex: 1; border: 0.25mm solid #334155; padding: 2mm 3mm; font-size: 2.9mm; }
    .annex-box h4, .annex-title { font-size: 2.8mm; text-transform: uppercase; margin-bottom: 1.2mm; }
    .annex-box table { width: 100%; border-collapse: collapse; }
    .annex-box td { padding: 0.5mm 0; vertical-align: bottom; }
    .annex-box td:first-child { width: 34%; color: #475569; }
    .annex-blank { display: block; border-bottom: 0.2mm solid #94A3B8; }
    .annex-key { font-size: 2.4mm; color: #475569; margin-bottom: 1mm; }
    .annex-cols { display: flex; gap: 4mm; align-items: flex-start; }
    .annex-cols table { width: 50%; border-collapse: collapse; font-size: 2.6mm; }
    .annex-cols th { text-align: left; background: #F1F5F9; padding: 0.6mm 1mm; border-bottom: 0.2mm solid #64748B; }
    .annex-cols td { height: 3.8mm; padding: 0 1mm; border-bottom: 0.12mm solid #E2E8F0; white-space: nowrap; font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace; }
    .legal-table { width: 100%; border-collapse: collapse; font-size: 2.6mm; }
    .legal-table th { text-align: left; background: #F1F5F9; padding: 0.6mm 1mm; border-bottom: 0.2mm solid #64748B; }
    .legal-table td { padding: 0.5mm 1mm; border-bottom: 0.12mm solid #E2E8F0; }
    .legal-none { font-size: 3.2mm; font-weight: 700; }
    .legal-sources { font-size: 2.7mm; }
    .legal-sources ul { padding-left: 4mm; }
    .annex-foot { margin-top: auto; font-size: 2.3mm; color: #475569; display: flex; justify-content: space-between; }
`;

function fieldRow(label: string, value: string | null): string {
	const content = value ? escapeHtmlStrict(value) : '<span class="annex-blank">&nbsp;</span>';
	return `<tr><td>${label}</td><td>${content}</td></tr>`;
}

function dms(lat: number, lon: number): [string, string] {
	return [
		escapeHtmlStrict(formatDmsPrecise(lat, 'lat')),
		escapeHtmlStrict(formatDmsPrecise(lon, 'lon')),
	];
}

export interface LabeledVertex extends PerimeterVertex {
	label: string;
}

// Lista única do anexo: primeiro o dano (D, ou D1, D2…), depois o limite do lote (L). Sem dano, só V1..Vn.
export function listPlateVertices(bundle: CartographyRunBundle): LabeledVertex[] {
	const lot = listPerimeterVertices(bundle.aoiGeoJson, bundle.utmSrid);
	if (!bundle.damage) return lot.map((v, i) => ({ ...v, label: `V${i + 1}` }));
	const parts = bundle.damage.geoJson.coordinates;
	const damage = parts.flatMap((coordinates, part) =>
		listPerimeterVertices({ type: 'Polygon', coordinates }, bundle.utmSrid).map((v, i) => ({
			...v,
			label: `D${parts.length > 1 ? part + 1 : ''}-V${i + 1}`,
		})),
	);
	return [...damage, ...lot.map((v, i) => ({ ...v, label: `L-V${i + 1}` }))];
}

function vertexTable(vertices: readonly LabeledVertex[]): string {
	if (vertices.length === 0) return '<table></table>';
	const rows = vertices
		.map((v) => {
			const [lat, lon] = dms(v.lat, v.lon);
			return `<tr><td>${v.label}</td><td>${lat}</td><td>${lon}</td><td>${Math.round(v.e)}</td><td>${Math.round(v.n)}</td></tr>`;
		})
		.join('');
	return `<table><thead><tr><th>Vértice</th><th>Latitude</th><th>Longitude</th><th>E (m)</th><th>N (m)</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function coordinateRows(label: string, [lon, lat]: [number, number], [e, n]: [number, number]): string {
	const [latDms, lonDms] = dms(lat, lon);
	return `<tr><td>${label}</td><td>${latDms}, ${lonDms}</td></tr>
          <tr><td>${label} (UTM)</td><td>${Math.round(e)} E · ${Math.round(n)} N</td></tr>`;
}

// Páginas de anexo da carta: identificação do responsável, áreas e todos os vértices.
// Devolve uma folha por item (elementos `.sheet.annex`).
export function buildPlateAnnexPages(params: {
	bundle: CartographyRunBundle;
	paperFormat: PaperFormat;
	fingerprint: string;
	// Identificação da emissão no cabeçalho (ex.: "v2" na execução, "Série #1" na série)
	issueLabel?: string;
}): string[] {
	const { bundle, paperFormat } = params;
	const { damage, referencePoint } = bundle;
	const vertices = listPlateVertices(bundle);
	// As linhas extras do quadro de áreas tiram espaço da tabela na primeira folha
	const pages = paginateVertices(vertices.length, paperFormat, (damage ? 3 : 0) + (referencePoint ? 2 : 0));
	const protocol = escapeHtmlStrict(bundle.protocolCode);
	const issueLabel = escapeHtmlStrict(params.issueLabel ?? `v${bundle.version}`);

	const areaRows = damage
		? `<tr><td>Dano ambiental</td><td><strong>${formatAreaPtBr(damage.areaHa, 4)} ha</strong></td></tr>
          <tr><td>Limite do lote</td><td>${formatAreaPtBr(bundle.aoiAreaHa, 4)} ha</td></tr>
          ${coordinateRows('Centroide do dano', damage.centroidLonLat, damage.centroidUtm)}`
		: `<tr><td>Área</td><td>${formatAreaPtBr(bundle.aoiAreaHa, 4)} ha</td></tr>
          ${coordinateRows('Centroide', bundle.aoiCentroidLonLat, bundle.aoiCentroidUtm)}`;

	// Deixa claro na carta que parte dos polígonos não é a saída automática
	const adjustedCount = bundle.activeFeatures.filter((feature) => feature.isAdjusted).length;
	const adjustedRow =
		adjustedCount > 0 ? `<tr><td>Polígonos com vértices ajustados</td><td>${adjustedCount}</td></tr>` : '';

	const identification = `<div class="annex-boxes">
        <div class="annex-box"><h4>Identificação do responsável</h4><table>
          ${fieldRow('Nome', bundle.responsible.name)}
          ${fieldRow('CPF / CNPJ', bundle.responsible.document)}
          ${fieldRow('Município', bundle.responsible.municipality)}
        </table></div>
        <div class="annex-box"><h4>${damage ? 'Dano e lote' : 'Área analisada'}</h4><table>
          ${areaRows}
          ${adjustedRow}
          ${referencePoint ? coordinateRows('Ponto de referência', referencePoint.lonLat, referencePoint.utm) : ''}
          <tr><td>Referencial</td><td>SIRGAS 2000 · UTM ${escapeHtmlStrict(utmZoneLabelFromSrid(bundle.utmSrid))} (EPSG:${bundle.utmSrid})</td></tr>
        </table></div>
      </div>`;

	const subject = damage ? 'DANO AMBIENTAL' : 'ÁREA ANALISADA';
	const key = damage
		? '<div class="annex-key">D: vértices do dano ambiental · L: vértices do limite do lote</div>'
		: '';

	const vertexPages = pages.map(([start, end], index) => {
		const chunk = vertices.slice(start, end);
		const half = Math.ceil(chunk.length / COLUMNS);
		return `<div class="sheet annex">
      <div class="annex-head"><span>ANEXO - IDENTIFICAÇÃO E VÉRTICES: ${subject}</span><span>${protocol} · ${issueLabel}</span></div>
      ${index === 0 ? identification : ''}
      <div>
        <div class="annex-title">Vértices dos perímetros (${vertices.length})</div>
        ${key}
        <div class="annex-cols">${vertexTable(chunk.slice(0, half))}${vertexTable(chunk.slice(half))}</div>
      </div>
      <div class="annex-foot"><span>${SUPPORT_MATERIAL_NOTE} · SHA-256 Dados ${escapeHtmlStrict(params.fingerprint.slice(0, 24))}…</span><span>Anexo ${index + 1}/${pages.length}</span></div>
    </div>`;
	});

	if (!bundle.legalCrossing) return vertexPages;
	const legalPage = buildLegalAnnexPage({
		crossing: bundle.legalCrossing,
		protocol: bundle.protocolCode,
		issueLabel: params.issueLabel ?? `v${bundle.version}`,
	});
	return [...vertexPages, legalPage];
}
