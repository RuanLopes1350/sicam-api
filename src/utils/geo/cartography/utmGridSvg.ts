import type { FeatureClass } from '../../../config/db/schema/enums.js';
import { projectCoords } from '../projRegistry.js';
import type { AoiPolygonGeoJson, DamageGeoJson } from '../../validation/caseValidation.js';
import { DAMAGE_COLOR, LOT_COLOR, REFERENCE_COLOR } from './annotationStyle.js';
import type { DetectedFeaturePolygonGeoJson } from '../../validation/runValidation.js';
import {
	formatUtmMetersLabel,
	type LockedCartographicFrame,
	utmToPanelMm,
} from './scaleAndLayout.js';

export const UTM_GRID_STEPS_M = [
	100,
	200,
	250,
	500,
	1000,
	2000,
	2500,
	5000,
	10000,
	20000,
	25000,
	50000,
] as const;

export interface UtmGridTickLine {
	meters: number;
	label: string;
	posMm: number;
	showLabel: boolean;
}

export interface ComputedUtmGrid {
	stepM: number;
	eLines: UtmGridTickLine[];
	nLines: UtmGridTickLine[];
}

export interface CartographicVectorFeatureInput {
	featureSequence: number;
	featureClass: FeatureClass;
	geomGeoJson: DetectedFeaturePolygonGeoJson;
	centroidUtmE: number;
	centroidUtmN: number;
}

const CORNER_ANTI_COLLISION_MM = 10.0;
const MAX_FEATURE_LABELS_ON_PLATE = 15;

// Spec Parte II - Seção 3.1: Seleciona menor múltiplo limpo com 4 <= floor(W_mapa / delta) <= 6
export function selectUtmGridStepM(mapWidthM: number): number {
	for (const step of UTM_GRID_STEPS_M) {
		const count = Math.floor(mapWidthM / step);
		if (count >= 4 && count <= 6) {
			return step;
		}
	}

	let bestStep: number = UTM_GRID_STEPS_M[0];
	let bestDistanceToFive = Number.POSITIVE_INFINITY;
	for (const step of UTM_GRID_STEPS_M) {
		const ratio = mapWidthM / step;
		const dist = Math.abs(ratio - 5.0);
		if (dist < bestDistanceToFive) {
			bestDistanceToFive = dist;
			bestStep = step;
		}
	}
	return bestStep;
}

// Spec Parte II - Seção 3.2: Posições das linhas UTM e trava anti-colisão nos cantos (< 10,0 mm)
export function computeUtmGridLines(frame: LockedCartographicFrame): ComputedUtmGrid {
	const stepM = selectUtmGridStepM(frame.mapWidthM);
	const [eMapMin, nMapMin, eMapMax, nMapMax] = frame.mapBboxUtm;
	const { gridGutterMm, mapInnerWidthMm, mapInnerHeightMm } = frame.layout;

	const eLines: UtmGridTickLine[] = [];
	const eFirst = Math.ceil(eMapMin / stepM) * stepM;
	for (let e = eFirst; e <= eMapMax + 1e-6; e += stepM) {
		const xMm = gridGutterMm + ((e - eMapMin) / frame.mapWidthM) * mapInnerWidthMm;
		// O laço só percorre linhas dentro do quadro, então a posição sempre cai dentro da moldura
		const distFromLeft = xMm - gridGutterMm;
		const distFromRight = gridGutterMm + mapInnerWidthMm - xMm;
		const showLabel =
			distFromLeft >= CORNER_ANTI_COLLISION_MM && distFromRight >= CORNER_ANTI_COLLISION_MM;
		eLines.push({
			meters: e,
			label: formatUtmMetersLabel(e, 'E'),
			posMm: Number(xMm.toFixed(3)),
			showLabel,
		});
	}

	const nLines: UtmGridTickLine[] = [];
	const nFirst = Math.ceil(nMapMin / stepM) * stepM;
	for (let n = nFirst; n <= nMapMax + 1e-6; n += stepM) {
		const yMm = gridGutterMm + ((nMapMax - n) / frame.mapHeightM) * mapInnerHeightMm;
		// Idem: a posição vertical sempre cai dentro da moldura
		const distFromTop = yMm - gridGutterMm;
		const distFromBottom = gridGutterMm + mapInnerHeightMm - yMm;
		const showLabel =
			distFromTop >= CORNER_ANTI_COLLISION_MM && distFromBottom >= CORNER_ANTI_COLLISION_MM;
		nLines.push({
			meters: n,
			label: formatUtmMetersLabel(n, 'N'),
			posMm: Number(yMm.toFixed(3)),
			showLabel,
		});
	}

	return { stepM, eLines, nLines };
}

function ringsGeoJsonToSvgPath(
	rings4674: ReadonlyArray<ReadonlyArray<[number, number]>>,
	utmSrid: number,
	frame: LockedCartographicFrame,
): string {
	const utmCrs = `EPSG:${utmSrid}`;
	const parts: string[] = [];

	for (const ring of rings4674) {
		if (ring.length < 3) continue;
		const cmds: string[] = [];
		for (let i = 0; i < ring.length; i++) {
			const [lon, lat] = ring[i]!;
			const [e, n] = projectCoords('EPSG:4674', utmCrs, lon, lat);
			const [xMm, yMm] = utmToPanelMm(e, n, frame);
			cmds.push(`${i === 0 ? 'M' : 'L'}${xMm.toFixed(2)} ${yMm.toFixed(2)}`);
		}
		cmds.push('Z');
		parts.push(cmds.join(' '));
	}

	return parts.join(' ');
}

function buildSmallAoiLocatorBracketsSvg(
	rings4674: ReadonlyArray<ReadonlyArray<[number, number]>>,
	utmSrid: number,
	frame: LockedCartographicFrame,
): string {
	const outerRing = rings4674[0];
	if (!outerRing || outerRing.length < 3) {
		return '';
	}

	const utmCrs = `EPSG:${utmSrid}`;
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (const [lon, lat] of outerRing) {
		const [e, n] = projectCoords('EPSG:4674', utmCrs, lon, lat);
		const [xMm, yMm] = utmToPanelMm(e, n, frame);
		if (xMm < minX) minX = xMm;
		if (yMm < minY) minY = yMm;
		if (xMm > maxX) maxX = xMm;
		if (yMm > maxY) maxY = yMm;
	}

	const widthMm = maxX - minX;
	const heightMm = maxY - minY;
	if (!Number.isFinite(widthMm) || !Number.isFinite(heightMm) || (widthMm >= 14 && heightMm >= 14)) {
		return '';
	}

	const pad = 4.5;
	const arm = 3.2;
	const x0 = minX - pad;
	const y0 = minY - pad;
	const x1 = maxX + pad;
	const y1 = maxY + pad;

	const d = [
		`M${(x0 + arm).toFixed(2)} ${y0.toFixed(2)} L${x0.toFixed(2)} ${y0.toFixed(2)} L${x0.toFixed(2)} ${(y0 + arm).toFixed(2)}`,
		`M${(x1 - arm).toFixed(2)} ${y0.toFixed(2)} L${x1.toFixed(2)} ${y0.toFixed(2)} L${x1.toFixed(2)} ${(y0 + arm).toFixed(2)}`,
		`M${(x0 + arm).toFixed(2)} ${y1.toFixed(2)} L${x0.toFixed(2)} ${y1.toFixed(2)} L${x0.toFixed(2)} ${(y1 - arm).toFixed(2)}`,
		`M${(x1 - arm).toFixed(2)} ${y1.toFixed(2)} L${x1.toFixed(2)} ${y1.toFixed(2)} L${x1.toFixed(2)} ${(y1 - arm).toFixed(2)}`,
	].join(' ');

	return `<g data-role="aoi-locator-brackets"><path d="${d}" fill="none" stroke="#000000" stroke-width="0.85" stroke-linecap="square" /><path d="${d}" fill="none" stroke="#FFD600" stroke-width="0.40" stroke-linecap="square" /></g>`;
}

function featureStyleAttributes(
	featureClass: FeatureClass,
	panelId: string,
): { fill: string; stroke: string; strokeWidthMm: string } {
	switch (featureClass) {
		case 'deforestation':
			return {
				fill: `url(#pat-def-${panelId})`,
				stroke: '#B71C1C',
				strokeWidthMm: '0.35',
			};
		case 'degradation':
			return {
				fill: `url(#pat-deg-${panelId})`,
				stroke: '#E65100',
				strokeWidthMm: '0.30',
			};
		case 'regrowth':
			return {
				fill: `url(#pat-reg-${panelId})`,
				stroke: '#00E676',
				strokeWidthMm: '0.30',
			};
	}
}

// Spec Parte II - Seções 3 e 4: Renderiza quadro completo T0 ou T1 em SVG milimétrico vetorial
type UtmGrid = ReturnType<typeof computeUtmGridLines>;

// Polígonos das feições detectadas (só no painel T1), pintados pela cor de cada classe
function buildFeaturePolygonsSvg(
	features: ReadonlyArray<CartographicVectorFeatureInput>,
	utmSrid: number,
	frame: LockedCartographicFrame,
): string {
	return features
		.map((feat) => {
			const pathD = ringsGeoJsonToSvgPath(feat.geomGeoJson.coordinates, utmSrid, frame);
			if (!pathD) return '';
			const style = featureStyleAttributes(feat.featureClass, 't1');
			return `<path d="${pathD}" fill="${style.fill}" fill-rule="evenodd" stroke="${style.stroke}" stroke-width="${style.strokeWidthMm}" stroke-linejoin="round" />`;
		})
		.join('\n');
}

// Rótulos P1, P2... no centro das feições (só no painel T1), no máximo MAX_FEATURE_LABELS_ON_PLATE
function buildFeatureLabelsSvg(
	features: ReadonlyArray<CartographicVectorFeatureInput>,
	frame: LockedCartographicFrame,
): string {
	const labelFontMm = ((6.0 * 25.4) / 72).toFixed(2);
	return features
		.slice(0, MAX_FEATURE_LABELS_ON_PLATE)
		.map((feat) => {
			const [lx, ly] = utmToPanelMm(feat.centroidUtmE, feat.centroidUtmN, frame);
			return `<text x="${lx.toFixed(2)}" y="${ly.toFixed(2)}" text-anchor="middle" dominant-baseline="central" font-size="${labelFontMm}" font-weight="700" fill="#FFFFFF" stroke="#000000" stroke-width="0.5" paint-order="stroke fill">P${feat.featureSequence}</text>`;
		})
		.join('\n');
}

// Cruzetas nos cruzamentos da grade UTM: um traço escuro com um traço branco fino por cima, para ler em qualquer fundo
function buildGridCrosshairsSvg(grid: UtmGrid): string {
	const half = 1.5;
	return grid.eLines
		.map((eastLine) =>
			grid.nLines
				.map((northLine) => {
					const x = eastLine.posMm.toFixed(2);
					const y = northLine.posMm.toFixed(2);
					const left = (eastLine.posMm - half).toFixed(2);
					const right = (eastLine.posMm + half).toFixed(2);
					const top = (northLine.posMm - half).toFixed(2);
					const bottom = (northLine.posMm + half).toFixed(2);
					return `
            <line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="#0F172A" stroke-width="0.38" stroke-opacity="0.45" />
            <line x1="${x}" y1="${top}" x2="${x}" y2="${bottom}" stroke="#0F172A" stroke-width="0.38" stroke-opacity="0.45" />
            <line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="#FFFFFF" stroke-width="0.20" stroke-opacity="0.75" />
            <line x1="${x}" y1="${top}" x2="${x}" y2="${bottom}" stroke="#FFFFFF" stroke-width="0.20" stroke-opacity="0.75" />
          `;
				})
				.join(''),
		)
		.join('');
}

// Marcas e valores das coordenadas Leste (em cima e embaixo) e Norte (à esquerda e à direita) na margem do quadro
function buildGridTicksAndLabelsSvg(grid: UtmGrid, frame: LockedCartographicFrame): string {
	const { gridGutterMm: gutter, mapInnerWidthMm: innerW, mapInnerHeightMm: innerH, gridFontPt } = frame.layout;
	const gridFontMm = ((gridFontPt * 25.4) / 72).toFixed(2);
	const tickLen = 2.0;
	const bottomY = gutter + innerH;
	const rightX = gutter + innerW;

	const eastSvg = grid.eLines
		.map((line) => {
			const x = line.posMm.toFixed(2);
			const topTick = `<line x1="${x}" y1="${(gutter - tickLen).toFixed(2)}" x2="${x}" y2="${gutter.toFixed(2)}" stroke="#111827" stroke-width="0.22" />`;
			const bottomTick = `<line x1="${x}" y1="${bottomY.toFixed(2)}" x2="${x}" y2="${(bottomY + tickLen).toFixed(2)}" stroke="#111827" stroke-width="0.22" />`;
			if (!line.showLabel) {
				return `${topTick}${bottomTick}`;
			}
			const topLabel = `<text x="${x}" y="${(gutter - tickLen - 1.1).toFixed(2)}" text-anchor="middle" font-size="${gridFontMm}" fill="#111827">${line.label}</text>`;
			const bottomLabel = `<text x="${x}" y="${(bottomY + tickLen + 2.8).toFixed(2)}" text-anchor="middle" font-size="${gridFontMm}" fill="#111827">${line.label}</text>`;
			return `${topTick}${bottomTick}${topLabel}${bottomLabel}`;
		})
		.join('\n');

	const northSvg = grid.nLines
		.map((line) => {
			const y = line.posMm.toFixed(2);
			const leftTick = `<line x1="${(gutter - tickLen).toFixed(2)}" y1="${y}" x2="${gutter.toFixed(2)}" y2="${y}" stroke="#111827" stroke-width="0.22" />`;
			const rightTick = `<line x1="${rightX.toFixed(2)}" y1="${y}" x2="${(rightX + tickLen).toFixed(2)}" y2="${y}" stroke="#111827" stroke-width="0.22" />`;
			if (!line.showLabel) {
				return `${leftTick}${rightTick}`;
			}
			const leftX = (gutter - tickLen - 1.4).toFixed(2);
			const rightLabelX = (rightX + tickLen + 2.8).toFixed(2);
			const leftLabel = `<text x="${leftX}" y="${y}" text-anchor="middle" transform="rotate(-90 ${leftX} ${y})" font-size="${gridFontMm}" fill="#111827">${line.label}</text>`;
			const rightLabel = `<text x="${rightLabelX}" y="${y}" text-anchor="middle" transform="rotate(-90 ${rightLabelX} ${y})" font-size="${gridFontMm}" fill="#111827">${line.label}</text>`;
			return `${leftTick}${rightTick}${leftLabel}${rightLabel}`;
		})
		.join('\n');

	return `${eastSvg}\n${northSvg}`;
}

// Contorno da AOI. Com o dano marcado, o contorno principal é o do dano e a AOI passa a limite do lote (tracejado).
function buildAoiOutlineSvg(aoiPath: string, hasDamage: boolean): string {
	if (hasDamage) {
		return `<path d="${aoiPath}" fill="none" stroke="#000000" stroke-width="0.90" stroke-linejoin="round" />
      <path d="${aoiPath}" fill="none" stroke="${LOT_COLOR}" stroke-width="0.50" stroke-dasharray="2.2 1.4" stroke-linejoin="round" />`;
	}
	return `<path d="${aoiPath}" fill="none" stroke="#000000" stroke-width="0.90" stroke-linejoin="round" />
      <path d="${aoiPath}" fill="none" stroke="#FFD600" stroke-width="0.45" stroke-linejoin="round" />`;
}

// Marcações do caso: contorno do dano e ponto de referência (quando existem)
function buildAnnotationsSvg(
	damageGeoJson: DamageGeoJson | null | undefined,
	referencePoint: [number, number] | null | undefined,
	utmSrid: number,
	frame: LockedCartographicFrame,
): string {
	let svg = '';
	if (damageGeoJson) {
		const damagePath = ringsGeoJsonToSvgPath(damageGeoJson.coordinates.flat(), utmSrid, frame);
		svg += `<path data-role="damage" d="${damagePath}" fill="none" stroke="#000000" stroke-width="1.05" stroke-linejoin="round" />
      <path d="${damagePath}" fill="none" stroke="${DAMAGE_COLOR}" stroke-width="0.60" stroke-linejoin="round" />`;
	}
	if (referencePoint) {
		const [easting, northing] = projectCoords('EPSG:4674', `EPSG:${utmSrid}`, referencePoint[0], referencePoint[1]);
		const [rx, ry] = utmToPanelMm(easting, northing, frame);
		svg += `<circle data-role="reference-point" cx="${rx.toFixed(2)}" cy="${ry.toFixed(2)}" r="1.1" fill="${REFERENCE_COLOR}" stroke="#FFFFFF" stroke-width="0.35" />`;
	}
	return svg;
}

// Hachuras da legenda (desmatamento, degradação e regeneração); o id leva o painel para não repetir entre T0 e T1
function buildHatchPatternsSvg(panelKey: 't0' | 't1'): string {
	return `<pattern id="pat-def-${panelKey}" width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="2.4" height="2.4" fill="#D32F2F" fill-opacity="0.35" />
        <line x1="0" y1="0" x2="0" y2="2.4" stroke="#B71C1C" stroke-width="0.55" stroke-opacity="0.7" />
      </pattern>
      <pattern id="pat-deg-${panelKey}" width="2.2" height="2.2" patternUnits="userSpaceOnUse">
        <rect width="2.2" height="2.2" fill="#F57C00" fill-opacity="0.30" />
        <circle cx="1.1" cy="1.1" r="0.35" fill="#E65100" fill-opacity="0.7" />
      </pattern>
      <pattern id="pat-reg-${panelKey}" width="2.4" height="2.4" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
        <rect width="2.4" height="2.4" fill="#00C853" fill-opacity="0.30" />
        <line x1="0" y1="0" x2="0" y2="2.4" stroke="#00E676" stroke-width="0.45" stroke-opacity="0.6" />
      </pattern>`;
}

// Quadro de um dos dois mapas da carta (T0 ou T1): imagem, nuvens, vetores, grade UTM e moldura.
// Só o T1 leva as feições detectadas e seus rótulos; o T0 mostra apenas o perímetro da AOI.
export function renderMapPanelSvg(params: {
	panelKey: 't0' | 't1';
	frame: LockedCartographicFrame;
	utmSrid: number;
	rgbDataUri: string;
	cloudOverlayDataUri?: string | null;
	aoiGeoJson: AoiPolygonGeoJson;
	features: ReadonlyArray<CartographicVectorFeatureInput>;
	damageGeoJson?: DamageGeoJson | null;
	referencePoint?: [number, number] | null;
}): string {
	const { panelKey, frame, utmSrid, rgbDataUri, cloudOverlayDataUri, aoiGeoJson, features } = params;
	const {
		panelOuterWidthMm: outerW,
		panelOuterHeightMm: outerH,
		gridGutterMm: gutter,
		mapInnerWidthMm: innerW,
		mapInnerHeightMm: innerH,
	} = frame.layout;

	const grid = computeUtmGridLines(frame);
	const clipId = `clip-map-${panelKey}`;
	const aoiPath = ringsGeoJsonToSvgPath(aoiGeoJson.coordinates, utmSrid, frame);
	const isT1 = panelKey === 't1';

	const featuresSvg = isT1 ? buildFeaturePolygonsSvg(features, utmSrid, frame) : '';
	const labelsSvg = isT1 ? buildFeatureLabelsSvg(features, frame) : '';
	const aoiOutlineSvg = buildAoiOutlineSvg(aoiPath, Boolean(params.damageGeoJson));
	const annotationsSvg = buildAnnotationsSvg(params.damageGeoJson, params.referencePoint, utmSrid, frame);
	const aoiLocatorBracketsSvg = buildSmallAoiLocatorBracketsSvg(aoiGeoJson.coordinates, utmSrid, frame);
	const crosshairsSvg = buildGridCrosshairsSvg(grid);
	const ticksAndLabelsSvg = buildGridTicksAndLabelsSvg(grid, frame);

	const cloudImageSvg = cloudOverlayDataUri
		? `<image href="${cloudOverlayDataUri}" x="${gutter}" y="${gutter}" width="${innerW}" height="${innerH}" preserveAspectRatio="none" />`
		: '';

	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${outerW} ${outerH}" width="${outerW}mm" height="${outerH}mm" style="display:block;font-family:'Liberation Mono','DejaVu Sans Mono',monospace;">
    <defs>
      <clipPath id="${clipId}">
        <rect x="${gutter}" y="${gutter}" width="${innerW}" height="${innerH}" />
      </clipPath>
      ${buildHatchPatternsSvg(panelKey)}
    </defs>

    <rect x="0" y="0" width="${outerW}" height="${outerH}" fill="#FFFFFF" />

    <g clip-path="url(#${clipId})">
      <image href="${rgbDataUri}" x="${gutter}" y="${gutter}" width="${innerW}" height="${innerH}" preserveAspectRatio="none" />
      ${cloudImageSvg}
      ${featuresSvg}
      ${aoiOutlineSvg}
      ${annotationsSvg}
      ${aoiLocatorBracketsSvg}
      ${crosshairsSvg}
      ${labelsSvg}
    </g>

    <!-- Moldura dupla do quadro cartográfico -->
    <rect x="${gutter}" y="${gutter}" width="${innerW}" height="${innerH}" fill="none" stroke="#111827" stroke-width="0.40" />
    <rect x="${(gutter - 0.6).toFixed(2)}" y="${(gutter - 0.6).toFixed(2)}" width="${(innerW + 1.2).toFixed(2)}" height="${(innerH + 1.2).toFixed(2)}" fill="none" stroke="#111827" stroke-width="0.20" />

    ${ticksAndLabelsSvg}
  </svg>`;
}
