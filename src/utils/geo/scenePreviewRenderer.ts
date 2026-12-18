import { fromCustomClient, type TypedArray } from 'geotiff';
import sharp from 'sharp';
import type { StacProvider } from '../../config/db/schema/enums.js';
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import type { AoiPolygonGeoJson } from '../validation/caseValidation.js';
import {
	dnToBoaReflectance,
	type RadiometricCalibration,
	resolveBandAsset,
	resolveOpticalRadiometry,
} from './core/radiometry.js';
import {
	ensureProjDefinitions,
	isEquivalentUtmZone,
	projectCoords,
} from './projRegistry.js';
import { AntiSsrfGeoTiffClient } from './sclAnalyzer.js';
import { resolveGeoTiffCrs } from './tileCrs.js';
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
	// Todo polígono GeoJSON válido tem o anel externo
	const ring4674 = aoiGeoJson.coordinates[0]!;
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

	const tileCrs = resolveGeoTiffCrs(image, params.item.properties['proj:epsg'], params.provider === 'inpe_bdc');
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

// Procura a faixa do histograma em que a soma acumulada de pixels chega ao alvo.
// O alvo nunca passa do total de pixels, então o laço sempre termina.
function findBinWhereSumReaches(hist: Uint32Array, target: number): number {
	let bin = 0;
	let sum = hist[0]!;
	while (sum < target) {
		bin++;
		sum += hist[bin]!;
	}
	return bin;
}

// Estica o contraste: acha os valores que deixam 2% dos pixels abaixo e 2% acima
function computePercentileStretch(band: Float32Array): [number, number] {
	const bins = 2000;
	const hist = new Uint32Array(bins + 1);
	let count = 0;

	for (let i = 0; i < band.length; i++) {
		const v = band[i]!;
		if (!Number.isFinite(v)) continue;
		// A refletância já vem limitada entre 0 e 1 (dnToBoaReflectance)
		hist[Math.round(v * bins)]! += 1;
		count++;
	}

	// A prévia só chega aqui com pelo menos 10% da imagem válida, então sempre há pixels (count >= 1)
	const p2 = findBinWhereSumReaches(hist, Math.max(1, Math.floor(count * 0.02))) / bins;
	const p98 = findBinWhereSumReaches(hist, Math.ceil(count * 0.98)) / bins;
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

// Renderiza uma miniatura PNG RGB (480x270, 16:9) centrada na AOI com composicao
// multi-tile e calibracao radiometrica BOA, evitando bordas de faixa satelital cortadas.
// Buffers de cor (reflectância 0 a 1) da janela de pré-visualização. NaN significa "ainda sem pixel".
interface PreviewColorBuffers {
	red: Float32Array;
	green: Float32Array;
	blue: Float32Array;
	validCount: number;
}

// 4 cantos + 4 pontos médios das arestas da janela: base para saber qual trecho do tile precisa ser lido
function viewportBoundaryPointsUtm(viewport: PreviewGridViewport): Array<[number, number]> {
	const eMid = (viewport.e0 + viewport.e1) / 2;
	const nMid = (viewport.n0 + viewport.n1) / 2;
	return [
		[viewport.e0, viewport.n0],
		[viewport.e1, viewport.n0],
		[viewport.e1, viewport.n1],
		[viewport.e0, viewport.n1],
		[eMid, viewport.n0],
		[viewport.e1, nMid],
		[eMid, viewport.n1],
		[viewport.e0, nMid],
	];
}

interface PreviewReadContext {
	viewport: PreviewGridViewport;
	utmSrid: number;
	provider: StacProvider;
	boundaryPointsUtm: ReadonlyArray<[number, number]>;
	safeFetchOptions: SafeFetchOptions;
}

// Lê as janelas de RED, GREEN e BLUE de um item (em paralelo). Devolve null se alguma banda não cruza a janela.
async function readItemColorWindows(item: StacItemRaw, ctx: PreviewReadContext) {
	// Resolve os assets antes de ler: item sem alguma banda falha logo
	const hrefs = {
		red: resolveBandAsset(item, ctx.provider, 'RED').href,
		green: resolveBandAsset(item, ctx.provider, 'GREEN').href,
		blue: resolveBandAsset(item, ctx.provider, 'BLUE').href,
	};
	const readBand = (href: string) =>
		readPreviewBandWindow({
			href,
			utmCrs: `EPSG:${ctx.utmSrid}`,
			utmSrid: ctx.utmSrid,
			boundaryPointsUtm: ctx.boundaryPointsUtm,
			item,
			provider: ctx.provider,
			safeFetchOptions: ctx.safeFetchOptions,
		});

	const [red, green, blue] = await Promise.all([readBand(hrefs.red), readBand(hrefs.green), readBand(hrefs.blue)]);
	if (!red || !green || !blue) {
		return null;
	}
	return { red, green, blue };
}

// Preenche os pixels ainda vazios com as cores do item. Cada pixel só é aceito se as três bandas forem válidas.
function paintItemIntoBuffers(
	buffers: PreviewColorBuffers,
	ctx: PreviewReadContext,
	item: StacItemRaw,
	windows: NonNullable<Awaited<ReturnType<typeof readItemColorWindows>>>,
): void {
	const { viewport, utmSrid, provider } = ctx;
	const utmCrs = `EPSG:${utmSrid}`;
	const tileCrs = windows.red.tileCrs;
	const sameUtm = isEquivalentUtmZone(utmSrid, tileCrs);
	const calibrations: Record<'RED' | 'GREEN' | 'BLUE', RadiometricCalibration> = {
		RED: resolveOpticalRadiometry(item, provider, 'RED'),
		GREEN: resolveOpticalRadiometry(item, provider, 'GREEN'),
		BLUE: resolveOpticalRadiometry(item, provider, 'BLUE'),
	};

	for (let r = 0; r < viewport.height; r++) {
		const nCenter = viewport.n1 - (r + 0.5) * viewport.cellSizeM;
		const rowOffset = r * viewport.width;

		for (let c = 0; c < viewport.width; c++) {
			const idx = rowOffset + c;
			if (!Number.isNaN(buffers.red[idx]!)) {
				continue;
			}

			const eCenter = viewport.e0 + (c + 0.5) * viewport.cellSizeM;
			const [tx, ty] = sameUtm ? [eCenter, nCenter] : projectCoords(utmCrs, tileCrs, eCenter, nCenter);

			const boaRed = dnToBoaReflectance(sampleBandDn(windows.red.sampled, tx, ty), calibrations.RED);
			const boaGreen = dnToBoaReflectance(sampleBandDn(windows.green.sampled, tx, ty), calibrations.GREEN);
			const boaBlue = dnToBoaReflectance(sampleBandDn(windows.blue.sampled, tx, ty), calibrations.BLUE);

			if (!Number.isNaN(boaRed) && !Number.isNaN(boaGreen) && !Number.isNaN(boaBlue)) {
				buffers.red[idx] = boaRed;
				buffers.green[idx] = boaGreen;
				buffers.blue[idx] = boaBlue;
				buffers.validCount++;
			}
		}
	}
}

// Converte reflectância em bytes (esticando o contraste por percentis de cada banda) e monta o PNG com o contorno da AOI
async function encodePreviewPng(buffers: PreviewColorBuffers, viewport: PreviewGridViewport): Promise<Buffer> {
	const pixelCount = viewport.width * viewport.height;
	const [rMin, rMax] = computePercentileStretch(buffers.red);
	const [gMin, gMax] = computePercentileStretch(buffers.green);
	const [bMin, bMax] = computePercentileStretch(buffers.blue);

	const rgba = Buffer.alloc(pixelCount * 4);
	for (let i = 0; i < pixelCount; i++) {
		const offset = i * 4;
		rgba[offset] = stretchChannelToByte(buffers.red[i]!, rMin, rMax);
		rgba[offset + 1] = stretchChannelToByte(buffers.green[i]!, gMin, gMax);
		rgba[offset + 2] = stretchChannelToByte(buffers.blue[i]!, bMin, bMax);
		rgba[offset + 3] = 255;
	}

	return sharp(rgba, { raw: { width: viewport.width, height: viewport.height, channels: 4 } })
		.resize(SCENE_PREVIEW_WIDTH, SCENE_PREVIEW_HEIGHT, { kernel: 'lanczos3' })
		.composite([{ input: buildAoiOverlaySvg(viewport) }])
		.png()
		.toBuffer();
}

// Receita: 1. janela UTM centrada na AOI, 2. para cada item, ler RGB e preencher os pixels vazios,
// 3. se cobriu o mínimo de pixels, esticar o contraste e gerar o PNG. Sem cobertura suficiente devolve null.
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
	const buffers: PreviewColorBuffers = {
		red: new Float32Array(pixelCount).fill(Number.NaN),
		green: new Float32Array(pixelCount).fill(Number.NaN),
		blue: new Float32Array(pixelCount).fill(Number.NaN),
		validCount: 0,
	};
	const ctx: PreviewReadContext = {
		viewport,
		utmSrid: params.utmSrid,
		provider: params.provider,
		boundaryPointsUtm: viewportBoundaryPointsUtm(viewport),
		safeFetchOptions: { timeoutMs: 12_000, maxAttempts: 2, ...params.safeFetchOptions },
	};

	for (const item of params.items) {
		if (buffers.validCount >= pixelCount) {
			break;
		}
		const windows = await readItemColorWindows(item, ctx);
		if (windows) {
			paintItemIntoBuffers(buffers, ctx, item, windows);
		}
	}

	if (buffers.validCount < Math.ceil(pixelCount * MIN_VALID_PIXEL_COVERAGE)) {
		return null;
	}

	return { contentType: 'image/png', buffer: await encodePreviewPng(buffers, viewport) };
}
