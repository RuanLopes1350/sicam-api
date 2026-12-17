import type { PaperFormat } from '../../../config/db/schema/enums.js';
import type { CartographyRunBundle } from '../../../repository/cartographyRepository.js';
import type { AoiPolygonGeoJson } from '../../validation/caseValidation.js';
import { projectCoords } from '../projRegistry.js';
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
	const ring = aoiGeoJson.coordinates[0] ?? [];
	const first = ring[0];
	const last = ring[ring.length - 1];
	const isClosed = ring.length > 1 && first![0] === last![0] && first![1] === last![1];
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

export function paginateVertices(total: number, paperFormat: PaperFormat): Array<[number, number]> {
	const rows = ROWS_PER_COLUMN[paperFormat];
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
    .annex { display: flex; flex-direction: column; gap: 3mm; break-before: page; page-break-before: always; overflow: hidden; }
    .annex-head { display: flex; justify-content: space-between; align-items: center; background: #0F172A; color: #F8FAFC; padding: 2.5mm 4mm; font-size: 3.6mm; font-weight: 700; }
    .annex-boxes { display: flex; gap: 3mm; }
    .annex-box { flex: 1; border: 0.25mm solid #334155; padding: 2mm 3mm; font-size: 2.9mm; }
    .annex-box h4, .annex-title { font-size: 2.8mm; text-transform: uppercase; margin-bottom: 1.2mm; }
    .annex-box table { width: 100%; border-collapse: collapse; }
    .annex-box td { padding: 0.5mm 0; vertical-align: bottom; }
    .annex-box td:first-child { width: 34%; color: #475569; }
    .annex-blank { display: block; border-bottom: 0.2mm solid #94A3B8; }
    .annex-cols { display: flex; gap: 4mm; align-items: flex-start; }
    .annex-cols table { width: 50%; border-collapse: collapse; font-size: 2.6mm; }
    .annex-cols th { text-align: left; background: #F1F5F9; padding: 0.6mm 1mm; border-bottom: 0.2mm solid #64748B; }
    .annex-cols td { height: 3.8mm; padding: 0 1mm; border-bottom: 0.12mm solid #E2E8F0; white-space: nowrap; font-family: 'Liberation Mono', 'DejaVu Sans Mono', monospace; }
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

function vertexTable(vertices: readonly PerimeterVertex[], offset: number): string {
	if (vertices.length === 0) return '<table></table>';
	const rows = vertices
		.map((v, i) => {
			const [lat, lon] = dms(v.lat, v.lon);
			return `<tr><td>V${offset + i + 1}</td><td>${lat}</td><td>${lon}</td><td>${Math.round(v.e)}</td><td>${Math.round(v.n)}</td></tr>`;
		})
		.join('');
	return `<table><thead><tr><th>Vértice</th><th>Latitude</th><th>Longitude</th><th>E (m)</th><th>N (m)</th></tr></thead><tbody>${rows}</tbody></table>`;
}

/** Páginas de anexo da Carta-Imagem: identificação do responsável e todos os vértices da área. */
export function buildPlateAnnexPages(params: {
	bundle: CartographyRunBundle;
	paperFormat: PaperFormat;
	fingerprint: string;
}): string {
	const { bundle, paperFormat } = params;
	const vertices = listPerimeterVertices(bundle.aoiGeoJson, bundle.utmSrid);
	const pages = paginateVertices(vertices.length, paperFormat);
	const [cLon, cLat] = bundle.aoiCentroidLonLat;
	const [cE, cN] = bundle.aoiCentroidUtm;
	const [cLatDms, cLonDms] = dms(cLat, cLon);
	const protocol = escapeHtmlStrict(bundle.protocolCode);

	const identification = `<div class="annex-boxes">
        <div class="annex-box"><h4>Identificação do responsável</h4><table>
          ${fieldRow('Nome', bundle.responsible.name)}
          ${fieldRow('CPF / CNPJ', bundle.responsible.document)}
          ${fieldRow('Município', bundle.responsible.municipality)}
        </table></div>
        <div class="annex-box"><h4>Área analisada</h4><table>
          <tr><td>Área</td><td>${formatAreaPtBr(bundle.aoiAreaHa, 4)} ha</td></tr>
          <tr><td>Centroide</td><td>${cLatDms}, ${cLonDms}</td></tr>
          <tr><td>Centroide UTM</td><td>${Math.round(cE)} E · ${Math.round(cN)} N</td></tr>
          <tr><td>Referencial</td><td>SIRGAS 2000 · UTM ${escapeHtmlStrict(utmZoneLabelFromSrid(bundle.utmSrid))} (EPSG:${bundle.utmSrid})</td></tr>
        </table></div>
      </div>`;

	return pages
		.map(([start, end], index) => {
			const chunk = vertices.slice(start, end);
			const half = Math.ceil(chunk.length / COLUMNS);
			return `<div class="sheet annex">
      <div class="annex-head"><span>ANEXO - IDENTIFICAÇÃO E VÉRTICES DA ÁREA ANALISADA</span><span>${protocol} · v${bundle.version}</span></div>
      ${index === 0 ? identification : ''}
      <div>
        <div class="annex-title">Vértices do perímetro (${vertices.length})</div>
        <div class="annex-cols">${vertexTable(chunk.slice(0, half), start)}${vertexTable(chunk.slice(half), start + half)}</div>
      </div>
      <div class="annex-foot"><span>SHA-256 Dados ${escapeHtmlStrict(params.fingerprint.slice(0, 24))}…</span><span>Anexo ${index + 1}/${pages.length}</span></div>
    </div>`;
		})
		.join('\n');
}
