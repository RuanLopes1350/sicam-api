import { fromCustomClient, type GeoTIFFImage, type TypedArray } from 'geotiff';
import sharp from 'sharp';
import type { StacProvider } from '../../config/db/schema/enums.js';
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import type { AoiPolygonGeoJson } from '../validation/caseValidation.js';
import {
	dnToBoaReflectance,
	type OpticalBandName,
	type RadiometricCalibration,
	resolveBandAsset,
	resolveOpticalRadiometry,
} from './core/radiometry.js';
import {
	ensureProjDefinitions,
	INPE_BDC_ALBERS_CODE,
	isEquivalentUtmZone,
	projectCoords,
} from './projRegistry.js';
import { AntiSsrfGeoTiffClient } from './sclAnalyzer.js';
import type { StacItemRaw } from './stacClient.js';

export const SCENE_PREVIEW_WIDTH = 480;
export const SCENE_PREVIEW_HEIGHT = 270;
const MAX_READ_GRID_WIDTH = 240;
const MIN_VALID_PIXEL_COVERAGE = 0.1;
const FALLBACK_STRETCH_BOUNDS: readonly [number, number] = [0.01, 0.22];

interface PreviewGridViewport {
	e0: number;
	n0: number;
	e1: number;
	n1: number;
	cellSizeM: number;
	width: number;
	height: number;
	ringUtm: [number, number][];
}

interface SampledBandWindow {
	data: TypedArray;
	originX: number;
	originY: number;
	resX: number;
	resY: number;
	px0: number;
	py0: number;
	winWidth: number;
	winHeight: number;
}

function computePreviewViewportUtm(
	aoiGeoJson: AoiPolygonGeoJson,
	utmSrid: number,
): PreviewGridViewport {
	ensureProjDefinitions();
	const ring4674 = aoiGeoJson.coordinates[0] ?? [];
	const utmCrs = `EPSG:${utmSrid}`;

	let eMin = Number.POSITIVE_INFINITY;
	let nMin = Number.POSITIVE_INFINITY;
	let eMax = Number.NEGATIVE_INFINITY;
	let nMax = Number.NEGATIVE_INFINITY;

	const ringUtm: [number, number][] = [];
	for (const [lon, lat] of ring4674) {
		const [e, n] = projectCoords('EPSG:4674', utmCrs, lon, lat);
		ringUtm.push([e, n]);
		if (e < eMin) eMin = e;
		if (n < nMin) nMin = n;
		if (e > eMax) eMax = e;
		if (n > nMax) nMax = n;
	}

	const deltaE = Math.max(10, eMax - eMin);
	const deltaN = Math.max(10, nMax - nMin);
	const marginM = Math.max(0.45 * Math.max(deltaE, deltaN), 450);

	const rawSpanE = deltaE + 2 * marginM;
	const rawSpanN = deltaN + 2 * marginM;
	const targetAspect = 16 / 9;

	let spanE = rawSpanE;
	let spanN = rawSpanN;
	if (spanE / spanN < targetAspect) {
		spanE = spanN * targetAspect;
	} else {
		spanN = spanE / targetAspect;
	}

	const cellSizeM = Math.max(10, Math.ceil(spanE / MAX_READ_GRID_WIDTH / 10) * 10);
	const width = Math.max(16, Math.round(spanE / cellSizeM));
	const height = Math.max(9, Math.round(spanN / cellSizeM));

	const eMid = (eMin + eMax) / 2;
	const nMid = (nMin + nMax) / 2;
	const halfW = (width * cellSizeM) / 2;
	const halfH = (height * cellSizeM) / 2;

	return {
		e0: eMid - halfW,
		e1: eMid + halfW,
		n0: nMid - halfH,
		n1: nMid + halfH,
		cellSizeM,
		width,
		height,
		ringUtm,
	};
}

function resolveTileCrs(image: GeoTIFFImage, item: StacItemRaw, provider: StacProvider): string {
	const geoKeys = image.getGeoKeys();
	const projected = geoKeys?.ProjectedCSTypeGeoKey;
	if (typeof projected === 'number' && projected > 1000 && projected !== 32767) {
		return `EPSG:${projected}`;
	}
	const geographic = geoKeys?.GeographicTypeGeoKey;
	if (typeof geographic === 'number' && geographic > 1000 && geographic !== 32767) {
		return `EPSG:${geographic}`;
	}
	const itemEpsg = item.properties['proj:epsg'];
	if (typeof itemEpsg === 'number' && Number.isInteger(itemEpsg) && itemEpsg > 1000) {
		return `EPSG:${itemEpsg}`;
	}
	if (provider === 'inpe_bdc') {
		return INPE_BDC_ALBERS_CODE;
	}
	return 'EPSG:4326';
}

async function readPreviewBandWindow(params: {
	href: string;
	utmCrs: string;
	utmSrid: number;
	boundaryPointsUtm: ReadonlyArray<[number, number]>;
	item: StacItemRaw;
	provider: StacProvider;
	safeFetchOptions: SafeFetchOptions;
}): Promise<{ sampled: SampledBandWindow; tileCrs: string } | null> {
	const client = new AntiSsrfGeoTiffClient(params.href, params.safeFetchOptions);
	const tiff = await fromCustomClient(client, { maxRanges: 0, allowFullFile: false });
	const image = await tiff.getImage(0);

	const tileCrs = resolveTileCrs(image, params.item, params.provider);
	const sameUtm = isEquivalentUtmZone(params.utmSrid, tileCrs);

	const imgWidth = image.getWidth();
	const imgHeight = image.getHeight();
	const origin = image.getOrigin();
	const resolution = image.getResolution();
	const originX = origin[0]!;
	const originY = origin[1]!;
	const resX = resolution[0]!;
	const resY = resolution[1]!;

	let xMin = Number.POSITIVE_INFINITY;
	let yMin = Number.POSITIVE_INFINITY;
	let xMax = Number.NEGATIVE_INFINITY;
	let yMax = Number.NEGATIVE_INFINITY;

	for (const [pe, pn] of params.boundaryPointsUtm) {
		const [tx, ty] = sameUtm ? [pe, pn] : projectCoords(params.utmCrs, tileCrs, pe, pn);
		if (tx < xMin) xMin = tx;
		if (ty < yMin) yMin = ty;
		if (tx > xMax) xMax = tx;
		if (ty > yMax) yMax = ty;
	}

	const rawColA = (xMin - originX) / resX;
	const rawColB = (xMax - originX) / resX;
	const rawRowA = (yMin - originY) / resY;
	const rawRowB = (yMax - originY) / resY;

	const px0 = Math.max(0, Math.floor(Math.min(rawColA, rawColB)) - 2);
	const px1 = Math.min(imgWidth, Math.ceil(Math.max(rawColA, rawColB)) + 2);
	const py0 = Math.max(0, Math.floor(Math.min(rawRowA, rawRowB)) - 2);
	const py1 = Math.min(imgHeight, Math.ceil(Math.max(rawRowA, rawRowB)) + 2);

	if (px0 >= px1 || py0 >= py1) {
		return null;
	}

	const rasters = await image.readRasters({
		window: [px0, py0, px1, py1],
		samples: [0],
		interleave: false,
		signal: AbortSignal.timeout(12_000),
	});

	const data = rasters[0];
	if (!data) {
		return null;
	}

	return {
		tileCrs,
		sampled: {
			data,
			originX,
			originY,
			resX,
			resY,
			px0,
			py0,
			winWidth: px1 - px0,
			winHeight: py1 - py0,
		},
	};
}

function sampleBandDn(win: SampledBandWindow, tx: number, ty: number): number {
	const colInImg = Math.floor((tx - win.originX) / win.resX);
	const rowInImg = Math.floor((ty - win.originY) / win.resY);
	const localCol = colInImg - win.px0;
	const localRow = rowInImg - win.py0;

	if (localCol < 0 || localCol >= win.winWidth || localRow < 0 || localRow >= win.winHeight) {
		return Number.NaN;
	}

	return Number(win.data[localRow * win.winWidth + localCol]);
}

function computePercentileStretch(band: Float32Array): [number, number] {
	const bins = 2000;
	const hist = new Uint32Array(bins + 1);
	let count = 0;

	for (let i = 0; i < band.length; i++) {
		const v = band[i]!;
		if (!Number.isFinite(v)) continue;
		const clamped = v <= 0 ? 0 : v >= 1 ? 1 : v;
		hist[Math.round(clamped * bins)]! += 1;
		count++;
	}

	if (count < 16) {
		return [...FALLBACK_STRETCH_BOUNDS];
	}

	const targetP2 = Math.max(1, Math.floor(count * 0.02));
	const targetP98 = Math.min(count, Math.ceil(count * 0.98));

	let acc = 0;
	let p2Bin = -1;
	let p98Bin = bins;

	for (let b = 0; b <= bins; b++) {
		acc += hist[b]!;
		if (p2Bin === -1 && acc >= targetP2) p2Bin = b;
		if (acc >= targetP98) {
			p98Bin = b;
			break;
		}
	}

	const p2 = (p2Bin === -1 ? 0 : p2Bin) / bins;
	const p98 = p98Bin / bins;
	if (p98 - p2 < 0.015) {
		return [...FALLBACK_STRETCH_BOUNDS];
	}

	return [p2, Math.max(p2 + 0.06, p98)];
}

function stretchChannelToByte(val: number, minVal: number, maxVal: number): number {
	if (!Number.isFinite(val)) return 15;
	const norm = Math.max(0, Math.min(1, (val - minVal) / (maxVal - minVal)));
	return Math.round(Math.pow(norm, 1 / 1.15) * 255);
}

function buildAoiOverlaySvg(viewport: PreviewGridViewport): Buffer {
	const spanE = viewport.e1 - viewport.e0;
	const spanN = viewport.n1 - viewport.n0;
	const pointsAttr = viewport.ringUtm
		.map(([e, n]) => {
			const x = ((e - viewport.e0) / spanE) * SCENE_PREVIEW_WIDTH;
			const y = ((viewport.n1 - n) / spanN) * SCENE_PREVIEW_HEIGHT;
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(' ');

	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SCENE_PREVIEW_WIDTH}" height="${SCENE_PREVIEW_HEIGHT}" viewBox="0 0 ${SCENE_PREVIEW_WIDTH} ${SCENE_PREVIEW_HEIGHT}">
  <polygon points="${pointsAttr}" fill="rgba(16, 185, 129, 0.14)" stroke="#020617" stroke-width="4" stroke-opacity="0.7" stroke-linejoin="round" />
  <polygon points="${pointsAttr}" fill="none" stroke="#34D399" stroke-width="2" stroke-linejoin="round" />
</svg>`;
	return Buffer.from(svg, 'utf8');
}

/**
 * Renderiza uma miniatura PNG RGB (480x270, 16:9) centrada na AOI com composicao
 * multi-tile e calibracao radiometrica BOA, evitando bordas de faixa satelital cortadas.
 */
export async function renderAoiCenteredScenePreview(params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	provider: StacProvider;
	items: ReadonlyArray<StacItemRaw>;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<{ contentType: 'image/png'; buffer: Buffer } | null> {
	if (params.items.length === 0) {
		return null;
	}

	const viewport = computePreviewViewportUtm(params.aoiGeoJson, params.utmSrid);
	const pixelCount = viewport.width * viewport.height;
	const redBuf = new Float32Array(pixelCount).fill(Number.NaN);
	const greenBuf = new Float32Array(pixelCount).fill(Number.NaN);
	const blueBuf = new Float32Array(pixelCount).fill(Number.NaN);

	const utmCrs = `EPSG:${params.utmSrid}`;
	const eMid = (viewport.e0 + viewport.e1) / 2;
	const nMid = (viewport.n0 + viewport.n1) / 2;
	const boundaryPointsUtm: ReadonlyArray<[number, number]> = [
		[viewport.e0, viewport.n0],
		[viewport.e1, viewport.n0],
		[viewport.e1, viewport.n1],
		[viewport.e0, viewport.n1],
		[eMid, viewport.n0],
		[viewport.e1, nMid],
		[eMid, viewport.n1],
		[viewport.e0, nMid],
	];

	const safeFetchOptions: SafeFetchOptions = {
		timeoutMs: 12_000,
		maxAttempts: 2,
		...params.safeFetchOptions,
	};

	let validCount = 0;
	const opticalBands: readonly OpticalBandName[] = ['RED', 'GREEN', 'BLUE'];

	for (const item of params.items) {
		if (validCount >= pixelCount) {
			break;
		}

		const redAsset = resolveBandAsset(item, params.provider, 'RED');
		const greenAsset = resolveBandAsset(item, params.provider, 'GREEN');
		const blueAsset = resolveBandAsset(item, params.provider, 'BLUE');

		const calibrations: Record<'RED' | 'GREEN' | 'BLUE', RadiometricCalibration> = {
			RED: resolveOpticalRadiometry(item, params.provider, opticalBands[0]!),
			GREEN: resolveOpticalRadiometry(item, params.provider, opticalBands[1]!),
			BLUE: resolveOpticalRadiometry(item, params.provider, opticalBands[2]!),
		};

		const [redRead, greenRead, blueRead] = await Promise.all([
			readPreviewBandWindow({
				href: redAsset.href,
				utmCrs,
				utmSrid: params.utmSrid,
				boundaryPointsUtm,
				item,
				provider: params.provider,
				safeFetchOptions,
			}),
			readPreviewBandWindow({
				href: greenAsset.href,
				utmCrs,
				utmSrid: params.utmSrid,
				boundaryPointsUtm,
				item,
				provider: params.provider,
				safeFetchOptions,
			}),
			readPreviewBandWindow({
				href: blueAsset.href,
				utmCrs,
				utmSrid: params.utmSrid,
				boundaryPointsUtm,
				item,
				provider: params.provider,
				safeFetchOptions,
			}),
		]);

		if (!redRead || !greenRead || !blueRead) {
			continue;
		}

		const tileCrs = redRead.tileCrs;
		const sameUtm = isEquivalentUtmZone(params.utmSrid, tileCrs);

		for (let r = 0; r < viewport.height; r++) {
			const nCenter = viewport.n1 - (r + 0.5) * viewport.cellSizeM;
			const rowOffset = r * viewport.width;

			for (let c = 0; c < viewport.width; c++) {
				const idx = rowOffset + c;
				if (!Number.isNaN(redBuf[idx]!)) {
					continue;
				}

				const eCenter = viewport.e0 + (c + 0.5) * viewport.cellSizeM;
				const [tx, ty] = sameUtm
					? [eCenter, nCenter]
					: projectCoords(utmCrs, tileCrs, eCenter, nCenter);

				const boaRed = dnToBoaReflectance(sampleBandDn(redRead.sampled, tx, ty), calibrations.RED);
				const boaGreen = dnToBoaReflectance(
					sampleBandDn(greenRead.sampled, tx, ty),
					calibrations.GREEN,
				);
				const boaBlue = dnToBoaReflectance(sampleBandDn(blueRead.sampled, tx, ty), calibrations.BLUE);

				if (!Number.isNaN(boaRed) && !Number.isNaN(boaGreen) && !Number.isNaN(boaBlue)) {
					redBuf[idx] = boaRed;
					greenBuf[idx] = boaGreen;
					blueBuf[idx] = boaBlue;
					validCount++;
				}
			}
		}
	}

	if (validCount < Math.ceil(pixelCount * MIN_VALID_PIXEL_COVERAGE)) {
		return null;
	}

	const [rMin, rMax] = computePercentileStretch(redBuf);
	const [gMin, gMax] = computePercentileStretch(greenBuf);
	const [bMin, bMax] = computePercentileStretch(blueBuf);

	const rgba = Buffer.alloc(pixelCount * 4);
	for (let i = 0; i < pixelCount; i++) {
		const off = i * 4;
		rgba[off] = stretchChannelToByte(redBuf[i]!, rMin, rMax);
		rgba[off + 1] = stretchChannelToByte(greenBuf[i]!, gMin, gMax);
		rgba[off + 2] = stretchChannelToByte(blueBuf[i]!, bMin, bMax);
		rgba[off + 3] = 255;
	}

	const overlaySvg = buildAoiOverlaySvg(viewport);
	const pngBuffer = await sharp(rgba, {
		raw: {
			width: viewport.width,
			height: viewport.height,
			channels: 4,
		},
	})
		.resize(SCENE_PREVIEW_WIDTH, SCENE_PREVIEW_HEIGHT, { kernel: 'lanczos3' })
		.composite([{ input: overlaySvg }])
		.png()
		.toBuffer();

	return {
		contentType: 'image/png',
		buffer: pngBuffer,
	};
}
