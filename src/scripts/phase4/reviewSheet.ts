// Folha de conferência de um recorte: imagem em cores de T0 e T1 (Sentinel-2) e o mapa da queda de NDVI, com o
// contorno do polígono de referência (amarelo) e do que o método apontou (vermelho). Serve para uma pessoa dizer se
// o rótulo público confere com o que se vê.
import sharp, { type OverlayOptions } from 'sharp';
import { projectCoords } from '../../utils/geo/projRegistry.js';
import type { CanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import type { SceneBandsLite } from './chipCache.js';
import type { GeoJsonGeometry } from './labelTypes.js';

const PANEL_PX = 380;
const HEADER_PX = 64;
const GAP_PX = 8;
// Reflectância que vira branco na imagem em cores
const REFLECTANCE_WHITE = 0.22;
const CLOUD_SCL = new Set([0, 3, 8, 9, 10]);
export const DROP_THRESHOLD = -0.25;

export interface PixelWindow {
	x0: number;
	y0: number;
	width: number;
	height: number;
}

// Janela da grade que cobre o recorte (o contorno da AOI) com uma pequena folga, em pixels
export function chipWindow(grid: CanonicalGrid, paddingPx = 6): PixelWindow {
	const [west, south, east, north] = grid.aoiBoundsUtm;
	const x0 = Math.max(0, Math.floor((west - grid.e0) / 10) - paddingPx);
	const x1 = Math.min(grid.width, Math.ceil((east - grid.e0) / 10) + paddingPx);
	const y0 = Math.max(0, Math.floor((grid.n1 - north) / 10) - paddingPx);
	const y1 = Math.min(grid.height, Math.ceil((grid.n1 - south) / 10) + paddingPx);
	return { x0, y0, width: x1 - x0, height: y1 - y0 };
}

const toByte = (reflectance: number) => Math.max(0, Math.min(255, Math.round(255 * (Math.max(0, reflectance) / REFLECTANCE_WHITE) ** 0.8)));

// Imagem em cores (RGB de 8 bits) da janela; sem azul e verde guardados, usa infravermelho, vermelho e verde falsos
export function rgbOfWindow(bands: SceneBandsLite, grid: CanonicalGrid, window: PixelWindow): Buffer {
	const out = Buffer.alloc(window.width * window.height * 3);
	for (let y = 0; y < window.height; y++) {
		for (let x = 0; x < window.width; x++) {
			const source = (window.y0 + y) * grid.width + (window.x0 + x);
			const target = (y * window.width + x) * 3;
			if (bands.blue && bands.green) {
				out[target] = toByte(bands.red[source]!);
				out[target + 1] = toByte(bands.green[source]!);
				out[target + 2] = toByte(bands.blue[source]!);
			} else {
				out[target] = toByte(bands.nir[source]!);
				out[target + 1] = toByte(bands.red[source]!);
				out[target + 2] = toByte(bands.red[source]!);
			}
		}
	}
	return out;
}

function ndviAt(bands: SceneBandsLite, index: number): number | null {
	if (CLOUD_SCL.has(bands.scl[index]!)) return null;
	const total = bands.nir[index]! + bands.red[index]!;
	return total > 0 ? (bands.nir[index]! - bands.red[index]!) / total : null;
}

// Mapa da mudança do NDVI: vermelho = queda forte, amarelo = queda moderada, cinza = sem mudança, verde = ganho, preto = sem dado
export function ndviChangeOfWindow(t0: SceneBandsLite, t1: SceneBandsLite, grid: CanonicalGrid, window: PixelWindow): Buffer {
	const out = Buffer.alloc(window.width * window.height * 3);
	for (let y = 0; y < window.height; y++) {
		for (let x = 0; x < window.width; x++) {
			const source = (window.y0 + y) * grid.width + (window.x0 + x);
			const target = (y * window.width + x) * 3;
			const a = ndviAt(t0, source);
			const b = ndviAt(t1, source);
			let color: [number, number, number] = [0, 0, 0];
			if (a !== null && b !== null) {
				const diff = b - a;
				if (diff < DROP_THRESHOLD) color = [214, 39, 40];
				else if (diff < -0.1) color = [255, 198, 60];
				else if (diff > 0.1) color = [60, 160, 80];
				else color = [150, 150, 150];
			}
			out.set(color, target);
		}
	}
	return out;
}

// Percentual dos pixels da referência (dentro da janela) com queda de NDVI acima do limite
export function dropShareInside(t0: SceneBandsLite, t1: SceneBandsLite, inside: Uint8Array): number | null {
	let total = 0;
	let dropped = 0;
	for (let i = 0; i < inside.length; i++) {
		if (inside[i] !== 1) continue;
		const a = ndviAt(t0, i);
		const b = ndviAt(t1, i);
		if (a === null || b === null) continue;
		total++;
		if (b - a < DROP_THRESHOLD) dropped++;
	}
	return total === 0 ? null : (dropped / total) * 100;
}

// Contornos da geometria (lon/lat) como caminhos SVG nas coordenadas da janela, já na escala do painel
export function outlinePath(geometry: { type: string; coordinates: unknown }, grid: CanonicalGrid, window: PixelWindow, scale: number): string {
	const crs = `EPSG:${grid.utmSrid}`;
	const polygons = (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates) as number[][][][];
	const parts: string[] = [];
	for (const polygon of polygons) {
		for (const ring of polygon) {
			const commands = ring.map(([lon, lat], index) => {
				const [easting, northing] = projectCoords('EPSG:4674', crs, lon!, lat!);
				const x = ((easting - grid.e0) / 10 - window.x0) * scale;
				const y = ((grid.n1 - northing) / 10 - window.y0) * scale;
				return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
			});
			parts.push(`${commands.join(' ')} Z`);
		}
	}
	return parts.join(' ');
}

function escapeXml(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface SheetInput {
	title: string;
	subtitle: string;
	grid: CanonicalGrid;
	t0: SceneBandsLite;
	t1: SceneBandsLite;
	t0Label: string;
	t1Label: string;
	reference: GeoJsonGeometry | null;
	predicted: { type: 'MultiPolygon'; coordinates: unknown };
}

// JPEG com os três painéis lado a lado
export async function renderChipSheet(input: SheetInput): Promise<Buffer> {
	const { grid } = input;
	const window = chipWindow(grid);
	const scale = PANEL_PX / Math.max(window.width, window.height);
	const panelWidth = Math.round(window.width * scale);
	const panelHeight = Math.round(window.height * scale);

	const raw = (buffer: Buffer) => sharp(buffer, { raw: { width: window.width, height: window.height, channels: 3 } }).resize(panelWidth, panelHeight, { kernel: 'cubic' });
	const referencePath = input.reference ? outlinePath(input.reference, grid, window, scale) : '';
	const predictedPath = input.predicted.coordinates && (input.predicted.coordinates as unknown[]).length > 0 ? outlinePath(input.predicted, grid, window, scale) : '';
	const overlay = (withReference: boolean, withPredicted: boolean) =>
		Buffer.from(
			`<svg xmlns="http://www.w3.org/2000/svg" width="${panelWidth}" height="${panelHeight}">` +
				(withReference && referencePath ? `<path d="${referencePath}" fill="none" stroke="#FFD400" stroke-width="2"/>` : '') +
				(withPredicted && predictedPath ? `<path d="${predictedPath}" fill="none" stroke="#FF2D2D" stroke-width="2" stroke-dasharray="5 3"/>` : '') +
				'</svg>',
		);

	const panels = [
		{ image: raw(rgbOfWindow(input.t0, grid, window)), overlay: overlay(true, false), label: input.t0Label },
		{ image: raw(rgbOfWindow(input.t1, grid, window)), overlay: overlay(true, true), label: input.t1Label },
		{ image: raw(ndviChangeOfWindow(input.t0, input.t1, grid, window)), overlay: overlay(true, true), label: 'Mudança do NDVI (vermelho: queda forte)' },
	];
	const totalWidth = panelWidth * 3 + GAP_PX * 4;
	const totalHeight = HEADER_PX + panelHeight + 34;

	const composites: OverlayOptions[] = [];
	for (const [index, panel] of panels.entries()) {
		const left = GAP_PX + index * (panelWidth + GAP_PX);
		composites.push({ input: await panel.image.png().toBuffer(), left, top: HEADER_PX });
		composites.push({ input: panel.overlay, left, top: HEADER_PX });
		composites.push({
			input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${panelWidth}" height="30"><text x="2" y="20" font-family="Liberation Sans, Arial" font-size="15" fill="#0F172A">${escapeXml(panel.label)}</text></svg>`),
			left,
			top: HEADER_PX + panelHeight + 2,
		});
	}
	composites.push({
		input: Buffer.from(
			`<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${HEADER_PX}"><text x="${GAP_PX}" y="26" font-family="Liberation Sans, Arial" font-size="20" font-weight="bold" fill="#0F172A">${escapeXml(input.title)}</text><text x="${GAP_PX}" y="52" font-family="Liberation Sans, Arial" font-size="15" fill="#334155">${escapeXml(input.subtitle)}</text></svg>`,
		),
		left: 0,
		top: 0,
	});

	return sharp({ create: { width: totalWidth, height: totalHeight, channels: 3, background: '#FFFFFF' } })
		.composite(composites)
		.jpeg({ quality: 82 })
		.toBuffer();
}

// Restaura o que a pessoa já marcou quando a página é recarregada (regra do servidor de páginas).
// Este trecho vem pronto do servidor de páginas e fica compactado de propósito: copie como está e não edite.
// Ele guarda o valor de cada campo da página e, ao recarregar, devolve cada valor ao seu campo.
const RESTORE_SCRIPT = `<script type="module">const h=self.claude?.hot,$=i=>document.getElementById(i),v=e=>/checkbox|radio/.test(e.type)?e.checked:e.value,was={},t={},L=new Promise(r=>addEventListener('DOMContentLoaded',r)).then(()=>document.querySelectorAll('input,textarea,select').forEach(e=>{was[e.id]=v(e)}));let n=0;for(const x of['keydown','pointerdown'])addEventListener(x,e=>e.isTrusted&&(n=0),true);addEventListener('input',e=>{t[e.target.id]=1;h?.snapshot(()=>({_:Object.keys(t).filter(i=>i in was&&$(i)).map(i=>[i,was[i],v($(i))]),n:n+1}))},true);h?.ready(async d=>{await L;if((n=d.n|0)<9)d._?.forEach(([i,a,b])=>{const e=$(i),c=e&&v(e);if(e&&was[i]===a&&c!==b)if(b===!!b)e.click();else if(e.value=b,e.value!==b)e.value=c;else for(const x of['input','change'])e.dispatchEvent(new Event(x,{bubbles:true}))})})</script>`;

// Página HTML única (imagens dentro dela) para o conferente marcar "certo", "errado" ou "dúvida" e copiar o resultado
export function buildReviewHtml(items: ReadonlyArray<{ id: string; jpegBase64: string }>): string {
	const cards = items
		.map(
			(item) =>
				`<section class="card" data-id="${escapeXml(item.id)}"><img src="data:image/jpeg;base64,${item.jpegBase64}" alt="${escapeXml(item.id)}"/>` +
				'<div class="choices">' +
				['certo', 'errado', 'duvida']
					.map((value) => `<label><input type="radio" id="${escapeXml(item.id)}-${value}" name="${escapeXml(item.id)}" value="${value}"/> ${value === 'duvida' ? 'dúvida' : value}</label>`)
					.join('') +
				'</div></section>',
		)
		.join('\n');
	return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Conferência dos rótulos</title>
<meta name="claude:search" content="Página de conferência com imagens de satélite lado a lado (antes, depois e mudança de vegetação) de áreas de desmatamento. Cada área tem três opções: certo, errado ou dúvida, e um botão copia o resultado das marcações. Visual simples, com cartões brancos sobre fundo cinza."/>
<style>body{font-family:Arial,sans-serif;margin:16px;background:#F1F5F9}.card{background:#fff;margin:0 0 18px;padding:8px;border-radius:6px}img{max-width:100%}.choices{display:flex;gap:18px;padding:6px 0;font-size:18px}button{font-size:18px;padding:10px 16px}pre{background:#fff;padding:10px;white-space:pre-wrap;word-break:break-all}</style></head><body>
<h2>Conferência dos rótulos públicos (${items.length} áreas)</h2>
<p>Amarelo: polígono do PRODES (rótulo). Marque se o <b>rótulo confere com o que se vê</b> (houve desmatamento ali entre as duas datas): certo, errado ou dúvida.</p>
${cards}
<button id="gerar" onclick="exportar()">Gerar resultado e copiar</button><p id="aviso"></p><pre id="saida"></pre>
<script>function exportar(){var r={};document.querySelectorAll('.card').forEach(function(c){var s=c.querySelector('input:checked');r[c.dataset.id]=s?s.value:'sem resposta';});var t=JSON.stringify(r);document.getElementById('saida').textContent=t;var a=document.getElementById('aviso');try{navigator.clipboard.writeText(t).then(function(){a.textContent='Copiado. Cole na conversa.';},function(){a.textContent='Não consegui copiar sozinho: selecione o texto abaixo e copie.';});}catch(e){a.textContent='Não consegui copiar sozinho: selecione o texto abaixo e copie.';}}</script>
${RESTORE_SCRIPT}
</body></html>`;
}
