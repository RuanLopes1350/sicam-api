import { projectCoords } from '../projRegistry.js';
import type { OsmRoad } from '../osmRoadsClient.js';
import { DAMAGE_COLOR, DETECTED_COLOR, LOT_COLOR } from './annotationStyle.js';
import { type MapLine, renderBoundariesSvg, renderRoadsSvg } from './mapOverlays.js';
import { formatDmsCoordinate } from './scaleAndLayout.js';

// Painel temporal: a mesma moldura da AOI em cada ano (quadros comparáveis lado a lado), com etiqueta
// de sensor/data, perímetro da AOI, escala gráfica, norte e coordenadas geográficas (graus, min, seg) nas bordas.

export interface TemporalPanelInput {
	jpegDataUri: string;
	widthPx: number;
	heightPx: number;
	bboxUtm: [number, number, number, number];
	utmSrid: number;
	aoiRings4674: ReadonlyArray<ReadonlyArray<[number, number]>>;
	label: string;
	subLabel?: string;
	nameForClip: string;
	// Cor do perímetro (padrão amarelo); a carta principal usa vermelho, como nas cartas de campo
	outlineColor?: string;
	// "Ponto de referência" (círculo vermelho) em lon/lat SIRGAS 2000
	refPoint?: [number, number];
	// Anéis do dano ambiental; quando presentes, o perímetro da AOI vira o limite do lote (azul tracejado)
	damageRings4674?: ReadonlyArray<ReadonlyArray<[number, number]>>;
	// Anéis do desmatamento que o sistema detectou; desenhados em cinza tracejado, com um fio branco por baixo para
	// aparecerem tanto sobre a mata escura quanto sobre o solo claro
	detectedRings4674?: ReadonlyArray<ReadonlyArray<[number, number]>>;
	// Estradas e limite municipal; usados só no mapa principal
	roads?: readonly OsmRoad[] | null;
	boundaries?: readonly MapLine[];
}

const GEO_STEPS_DEG = [5, 10, 15, 30, 60, 120, 300, 600].map((s) => s / 3600);
const SCALE_STEPS_M = [50, 100, 200, 250, 500, 1000, 2000, 5000];

function pickStep(rangeDeg: number): number {
	for (const s of GEO_STEPS_DEG) {
		const n = rangeDeg / s;
		if (n >= 1.6 && n <= 3.4) return s;
	}
	return GEO_STEPS_DEG[GEO_STEPS_DEG.length - 1]!;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderTemporalPanelSvg(p: TemporalPanelInput): string {
	const { widthPx: W, heightPx: H } = p;
	const [e0, n0, e1, n1] = p.bboxUtm;
	const crs = `EPSG:${p.utmSrid}`;
	const toPx = (e: number, n: number): [number, number] => [((e - e0) / (e1 - e0)) * W, ((n1 - n) / (n1 - n0)) * H];
	const fs = Math.max(9, W * 0.042);
	const halo = `paint-order="stroke" stroke="#000" stroke-opacity=".75" stroke-width="${(fs * 0.22).toFixed(1)}"`;

	const toPath = (rings: ReadonlyArray<ReadonlyArray<[number, number]>>) => rings
		.map((ring) => {
			const cmds = ring.map(([lon, lat], i) => {
				const [e, n] = projectCoords('EPSG:4674', crs, lon, lat);
				const [x, y] = toPx(e, n);
				return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
			});
			return `${cmds.join(' ')} Z`;
		})
		.join(' ');
	const path = toPath(p.aoiRings4674);
	const damagePath = p.damageRings4674 ? toPath(p.damageRings4674) : '';
	const lotDash = damagePath ? ` stroke-dasharray="${(fs * 0.6).toFixed(1)} ${(fs * 0.35).toFixed(1)}"` : '';
	const damageSvg = damagePath
		? `<path data-role="damage" d="${damagePath}" fill="none" stroke="${DAMAGE_COLOR}" stroke-width="${(fs * 0.17).toFixed(1)}" stroke-linejoin="round"/>`
		: '';

	// O contorno detectado também é recortado na moldura da imagem, como as estradas
	const detectedPath = p.detectedRings4674 && p.detectedRings4674.length > 0 ? toPath(p.detectedRings4674) : '';
	const detectedStroke = (fs * 0.14).toFixed(1);
	const detectedDash = `${(fs * 0.5).toFixed(1)} ${(fs * 0.3).toFixed(1)}`;
	const detectedSvg = detectedPath
		? `<g clip-path="url(#clip-${p.nameForClip})">` +
			`<path data-role="detected-halo" d="${detectedPath}" fill="none" stroke="#fff" stroke-opacity=".9" stroke-width="${(fs * 0.3).toFixed(1)}" stroke-linejoin="round"/>` +
			`<path data-role="detected" d="${detectedPath}" fill="none" stroke="${DETECTED_COLOR}" stroke-width="${detectedStroke}" stroke-dasharray="${detectedDash}" stroke-linejoin="round"/>` +
			`</g>`
		: '';

	const toPixel = (lon: number, lat: number) => toPx(...projectCoords('EPSG:4674', crs, lon, lat));
	// Estradas e limites passam da borda da imagem; sem o recorte elas apareceriam fora do mapa, na folga em volta dele
	const clipId = `clip-${p.nameForClip}`;
	const overlaysSvg =
		`<clipPath id="${clipId}"><rect x="0" y="0" width="${W}" height="${H}"/></clipPath>` +
		`<g clip-path="url(#${clipId})">${renderRoadsSvg(p.roads ?? [], toPixel, fs)}${renderBoundariesSvg(p.boundaries ?? [], toPixel, fs)}</g>`;

	// Graticule geográfico: rótulos de longitude na borda inferior e de latitude na borda esquerda
	const [lonBL, latBL] = projectCoords(crs, 'EPSG:4674', e0, n0);
	const [lonBR] = projectCoords(crs, 'EPSG:4674', e1, n0);
	const [, latTL] = projectCoords(crs, 'EPSG:4674', e0, n1);
	const ticks: string[] = [];
	const lonMin = Math.min(lonBL, lonBR);
	const lonMax = Math.max(lonBL, lonBR);
	const stepLon = pickStep(lonMax - lonMin);
	for (let lon = Math.ceil(lonMin / stepLon) * stepLon; lon <= lonMax; lon += stepLon) {
		const x = ((lon - lonBL) / (lonBR - lonBL)) * W;
		if (x < fs * 2 || x > W - fs * 2) continue;
		ticks.push(
			`<line x1="${x.toFixed(1)}" y1="${H}" x2="${x.toFixed(1)}" y2="${(H - fs * 0.6).toFixed(1)}" stroke="#fff" stroke-width="${(fs * 0.12).toFixed(1)}"/>` +
				`<text x="${x.toFixed(1)}" y="${(H - fs * 0.85).toFixed(1)}" font-size="${(fs * 0.85).toFixed(1)}" text-anchor="middle" fill="#fff" ${halo}>${esc(formatDmsCoordinate(lon, 'lon'))}</text>`,
		);
	}
	const latMin = Math.min(latBL, latTL);
	const latMax = Math.max(latBL, latTL);
	const stepLat = pickStep(latMax - latMin);
	for (let lat = Math.ceil(latMin / stepLat) * stepLat; lat <= latMax; lat += stepLat) {
		const y = H - ((lat - latBL) / (latTL - latBL)) * H;
		if (y < fs * 3.2 || y > H - fs * 2.5) continue;
		ticks.push(
			`<line x1="0" y1="${y.toFixed(1)}" x2="${(fs * 0.6).toFixed(1)}" y2="${y.toFixed(1)}" stroke="#fff" stroke-width="${(fs * 0.12).toFixed(1)}"/>` +
				`<text transform="translate(${(fs * 1.55).toFixed(1)} ${y.toFixed(1)}) rotate(-90)" font-size="${(fs * 0.85).toFixed(1)}" text-anchor="middle" fill="#fff" ${halo}>${esc(formatDmsCoordinate(lat, 'lat'))}</text>`,
		);
	}

	// Escala gráfica (~28% da largura, valor "redondo")
	const widthM = e1 - e0;
	const target = widthM * 0.28;
	const barM = [...SCALE_STEPS_M].reverse().find((s) => s <= target) ?? SCALE_STEPS_M[0]!;
	const barPx = (barM / widthM) * W;
	const bx = fs * 3.2;
	const by = H - fs * 3.4;
	const label = barM >= 1000 ? `${barM / 1000} km` : `${barM} m`;
	const scaleSvg =
		`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${(barPx / 2).toFixed(1)}" height="${(fs * 0.45).toFixed(1)}" fill="#000" stroke="#fff" stroke-width="${(fs * 0.08).toFixed(1)}"/>` +
		`<rect x="${(bx + barPx / 2).toFixed(1)}" y="${by.toFixed(1)}" width="${(barPx / 2).toFixed(1)}" height="${(fs * 0.45).toFixed(1)}" fill="#fff" stroke="#000" stroke-width="${(fs * 0.08).toFixed(1)}"/>` +
		`<text x="${bx.toFixed(1)}" y="${(by - fs * 0.25).toFixed(1)}" font-size="${(fs * 0.8).toFixed(1)}" fill="#fff" ${halo}>0</text>` +
		`<text x="${(bx + barPx).toFixed(1)}" y="${(by - fs * 0.25).toFixed(1)}" font-size="${(fs * 0.8).toFixed(1)}" text-anchor="end" fill="#fff" ${halo}>${label}</text>`;

	// Seta de norte (grade UTM: norte da quadrícula)
	const nx = W - fs * 1.6;
	const ny = fs * 1.2;
	const north =
		`<path d="M${nx} ${ny} l${fs * 0.6} ${fs * 1.7} l${-fs * 0.6} ${-fs * 0.45} l${-fs * 0.6} ${fs * 0.45} Z" fill="#fff" stroke="#000" stroke-width="${(fs * 0.08).toFixed(1)}"/>` +
		`<text x="${nx}" y="${(ny + fs * 2.7).toFixed(1)}" font-size="${(fs * 0.9).toFixed(1)}" text-anchor="middle" fill="#fff" font-weight="700" ${halo}>N</text>`;

	let refPointSvg = '';
	if (p.refPoint) {
		const [re, rn] = projectCoords('EPSG:4674', crs, p.refPoint[0], p.refPoint[1]);
		const [rx, ry] = toPx(re, rn);
		refPointSvg = `<circle cx="${rx.toFixed(1)}" cy="${ry.toFixed(1)}" r="${(fs * 0.32).toFixed(1)}" fill="#E11D48" stroke="#fff" stroke-width="${(fs * 0.1).toFixed(1)}"/>`;
	}

	const tagH = fs * (p.subLabel ? 2.7 : 1.6);
	const tagW = Math.min(W * 0.75, Math.max(p.label.length, (p.subLabel ?? '').length) * fs * 0.62 + fs);
	const tag =
		`<rect x="${(fs * 0.6).toFixed(1)}" y="${(fs * 0.6).toFixed(1)}" width="${tagW.toFixed(1)}" height="${tagH.toFixed(1)}" rx="${(fs * 0.2).toFixed(1)}" fill="#fff" fill-opacity=".92"/>` +
		`<text x="${(fs * 1.1).toFixed(1)}" y="${(fs * 1.75).toFixed(1)}" font-size="${(fs * 0.95).toFixed(1)}" font-weight="700" fill="#0F172A">${esc(p.label)}</text>` +
		(p.subLabel
			? `<text x="${(fs * 1.1).toFixed(1)}" y="${(fs * 2.95).toFixed(1)}" font-size="${(fs * 0.8).toFixed(1)}" fill="#475569">${esc(p.subLabel)}</text>`
			: '');

	return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${W} ${H}" style="font-family:'Liberation Sans',Arial,sans-serif;display:block;width:100%;height:100%">` +
		`<image href="${p.jpegDataUri}" x="0" y="0" width="${W}" height="${H}" preserveAspectRatio="none"/>` +
		overlaysSvg +
		`<path d="${path}" fill="none" stroke="${damagePath ? LOT_COLOR : (p.outlineColor ?? '#FFD400')}" stroke-width="${(fs * 0.14).toFixed(1)}" stroke-linejoin="round"${lotDash}/>` +
		detectedSvg +
		damageSvg +
		refPointSvg +
		ticks.join('') +
		scaleSvg +
		north +
		tag +
		`<rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="#0F172A" stroke-width="${(fs * 0.12).toFixed(1)}"/></svg>`;
}
