// CBERS-4A WPM em bandas separadas (coleção L4 do INPE, 2020 a 2022): a pancromática de 2 m e as cores de 8 m
// são lidas só no pedaço da moldura e fundidas aqui (ver cbersFusion.ts). Esses arquivos não têm blocos nem
// versões reduzidas (uma linha por faixa), e o servidor do INPE recusa muitas requisições ao mesmo tempo,
// por isso as leituras passam por um limitador.
import { fromCustomClient } from 'geotiff';
import sharp from 'sharp';
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { DomainError } from '../helpers/domainError.js';
import {
	type CbersFrame,
	type CbersFrameRequest,
	type CbersScene,
	cbersFetchOptions,
	frameCornersInImage,
	type Georeference,
	interpolate,
	openBestLevel,
} from './cbersClient.js';
import { estimateCloudPctFromDn, fuseDetailInjection } from './cbersFusion.js';
import { AntiSsrfGeoTiffClient } from './sclAnalyzer.js';

// Requisições simultâneas ao INPE em arquivos sem blocos. O servidor responde 429 (muitas requisições) em picos;
// por isso o limite é baixo e cada requisição tenta mais vezes, com espera maior, do que o padrão.
const MAX_PARALLEL_REQUESTS = 3;
const RETRY_OPTIONS: SafeFetchOptions = { maxAttempts: 6, baseBackoffMs: 1000 };
// Cena com mais nuvem que isso nem baixa a pancromática, que é a parte pesada
const DEFAULT_MAX_CLOUD_PCT = 10;
// Margem em pixels de 8 m ao redor da janela, para a interpolação das cores
const COLOR_MARGIN_PX = 2;

let activeRequests = 0;
const waitingRequests: Array<() => void> = [];

async function withRequestSlot<T>(task: () => Promise<T>): Promise<T> {
	while (activeRequests >= MAX_PARALLEL_REQUESTS) {
		await new Promise<void>((resolve) => waitingRequests.push(resolve));
	}
	activeRequests++;
	try {
		return await task();
	} finally {
		activeRequests--;
		waitingRequests.shift()?.();
	}
}

class LimitedGeoTiffClient extends AntiSsrfGeoTiffClient {
	override async request(options: RequestInit = {}) {
		return withRequestSlot(() => super.request(options));
	}
}

interface BandWindow {
	data: ArrayLike<number>;
	left: number;
	top: number;
	width: number;
	height: number;
}

async function openBand(href: string, request: CbersFrameRequest, safeFetchOptions: SafeFetchOptions | undefined): Promise<Georeference> {
	const client = new LimitedGeoTiffClient(href, cbersFetchOptions({ ...RETRY_OPTIONS, ...safeFetchOptions }));
	const tiff = await fromCustomClient(client, { maxRanges: 0, allowFullFile: false });
	const targetPixelM = (request.bboxUtm[2] - request.bboxUtm[0]) / request.widthPx;
	return openBestLevel(tiff, targetPixelM);
}

// Janela do arquivo que contém a moldura, com a margem pedida; null quando a moldura está fora da cena
function windowFor(request: CbersFrameRequest, geo: Georeference, margin: number): [number, number, number, number] | null {
	const corners = frameCornersInImage(request, geo);
	const columns = corners.map(([column]) => column);
	const rows = corners.map(([, row]) => row);
	const left = Math.max(0, Math.floor(Math.min(...columns)) - margin);
	const top = Math.max(0, Math.floor(Math.min(...rows)) - margin);
	const right = Math.min(geo.image.getWidth(), Math.ceil(Math.max(...columns)) + 1 + margin);
	const bottom = Math.min(geo.image.getHeight(), Math.ceil(Math.max(...rows)) + 1 + margin);
	return left < right && top < bottom ? [left, top, right, bottom] : null;
}

async function readWindow(band: Georeference, window: [number, number, number, number]): Promise<BandWindow> {
	const data = (await band.image.readRasters({ window, samples: [0], interleave: true })) as ArrayLike<number>;
	return { data, left: window[0], top: window[1], width: window[2] - window[0], height: window[3] - window[1] };
}

// Valor da janela na posição (coluna, linha) em pixels do arquivo, com interpolação bilinear
function bilinear(window: BandWindow, column: number, row: number): number {
	const x = Math.min(window.width - 1, Math.max(0, column - window.left));
	const y = Math.min(window.height - 1, Math.max(0, row - window.top));
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const x1 = Math.min(window.width - 1, x0 + 1);
	const y1 = Math.min(window.height - 1, y0 + 1);
	const fx = x - x0;
	const fy = y - y0;
	const at = (cx: number, cy: number) => Number(window.data[cy * window.width + cx]);
	const top = interpolate(at(x0, y0), at(x1, y0), fx);
	const bottom = interpolate(at(x0, y1), at(x1, y1), fx);
	// Um vizinho sem dado zera o pixel todo, em vez de escurecer a borda da cena
	return at(x0, y0) === 0 || at(x1, y0) === 0 || at(x0, y1) === 0 || at(x1, y1) === 0 ? 0 : interpolate(top, bottom, fy);
}

interface OutputGrids {
	pan: Float32Array;
	red: Float32Array;
	green: Float32Array;
	blue: Float32Array;
}

// Para cada pixel da moldura, acha a posição na pancromática e nas cores e guarda os valores lidos
function sampleGrids(
	request: CbersFrameRequest,
	panGeo: Georeference,
	colorGeo: Georeference,
	windows: { pan: BandWindow | null; red: BandWindow; green: BandWindow; blue: BandWindow },
): OutputGrids {
	const total = request.widthPx * request.heightPx;
	const grids: OutputGrids = {
		pan: new Float32Array(total),
		red: new Float32Array(total),
		green: new Float32Array(total),
		blue: new Float32Array(total),
	};
	const [northWest, northEast, southWest, southEast] = frameCornersInImage(request, panGeo) as [
		[number, number],
		[number, number],
		[number, number],
		[number, number],
	];
	const scale = panGeo.pixelX / colorGeo.pixelX;

	for (let y = 0; y < request.heightPx; y++) {
		const down = (y + 0.5) / request.heightPx;
		for (let x = 0; x < request.widthPx; x++) {
			const across = (x + 0.5) / request.widthPx;
			const column = interpolate(interpolate(northWest[0], northEast[0], across), interpolate(southWest[0], southEast[0], across), down);
			const row = interpolate(interpolate(northWest[1], northEast[1], across), interpolate(southWest[1], southEast[1], across), down);
			const index = y * request.widthPx + x;

			// Mesma origem nas duas grades: a posição nas cores é a da pancromática vezes a razão dos pixels, menos meio pixel
			const colorColumn = column * scale - 0.5;
			const colorRow = row * scale - 0.5;
			grids.red[index] = bilinear(windows.red, colorColumn, colorRow);
			grids.green[index] = bilinear(windows.green, colorColumn, colorRow);
			grids.blue[index] = bilinear(windows.blue, colorColumn, colorRow);

			if (windows.pan) {
				const panColumn = Math.floor(column) - windows.pan.left;
				const panRow = Math.floor(row) - windows.pan.top;
				const inside = panColumn >= 0 && panColumn < windows.pan.width && panRow >= 0 && panRow < windows.pan.height;
				grids.pan[index] = inside ? Number(windows.pan.data[panRow * windows.pan.width + panColumn]) : 0;
			} else {
				// Sem a pancromática, a própria intensidade das cores faz o papel dela (só ajusta o contraste)
				grids.pan[index] = (grids.red[index]! + grids.green[index]! + grids.blue[index]!) / 3;
			}
		}
	}
	return grids;
}

function toFrame(request: CbersFrameRequest, grids: OutputGrids): Promise<CbersFrame> {
	const fused = fuseDetailInjection({ width: request.widthPx, height: request.heightPx, ...grids });
	return sharp(fused.rgb, { raw: { width: request.widthPx, height: request.heightPx, channels: 3 } })
		.png()
		.toBuffer()
		.then((png) => ({
			png,
			validPct: (fused.validPixels / (request.widthPx * request.heightPx)) * 100,
			cloudPct: estimateCloudPctFromDn(grids.red, grids.green, grids.blue),
		}));
}

// Fusão da cena na moldura pedida. Primeiro lê só as cores (rápido) e mede a nuvem; se a cena estiver
// nublada, devolve a imagem só com as cores, sem baixar a pancromática (cloudPct alto faz o chamador descartá-la).
export async function readCbersL4Frame(
	scene: Pick<CbersScene, 'l4Bands'>,
	request: CbersFrameRequest,
	options: { maxCloudPct?: number; safeFetchOptions?: SafeFetchOptions } = {},
): Promise<CbersFrame> {
	const bands = scene.l4Bands;
	if (!bands) {
		throw new DomainError('ERR_STAC_ITEM_INVALID', 'Cena CBERS sem as bandas para a fusão.');
	}
	const fetchOptions = options.safeFetchOptions;
	const [pan, red, green, blue] = await Promise.all([
		openBand(bands.pan, request, fetchOptions),
		openBand(bands.red, request, fetchOptions),
		openBand(bands.green, request, fetchOptions),
		openBand(bands.blue, request, fetchOptions),
	]);
	if (red.pixelX !== green.pixelX || red.pixelX !== blue.pixelX || red.originX !== pan.originX) {
		throw new DomainError('ERR_STAC_ITEM_INVALID', 'Bandas da cena CBERS não têm a mesma grade.');
	}

	const panWindowBounds = windowFor(request, pan, 0);
	const colorWindowBounds = windowFor(request, red, COLOR_MARGIN_PX);
	if (!panWindowBounds || !colorWindowBounds) {
		return toFrame(request, sampleGrids(request, pan, red, emptyWindows()));
	}

	const [redWindow, greenWindow, blueWindow] = await Promise.all([
		readWindow(red, colorWindowBounds),
		readWindow(green, colorWindowBounds),
		readWindow(blue, colorWindowBounds),
	]);
	const colorOnly = await toFrame(request, sampleGrids(request, pan, red, { pan: null, red: redWindow, green: greenWindow, blue: blueWindow }));
	if (colorOnly.cloudPct > (options.maxCloudPct ?? DEFAULT_MAX_CLOUD_PCT)) {
		return colorOnly;
	}

	const panWindow = await readWindow(pan, panWindowBounds);
	return toFrame(request, sampleGrids(request, pan, red, { pan: panWindow, red: redWindow, green: greenWindow, blue: blueWindow }));
}

// Moldura fora da cena: tudo sem dado
function emptyWindows() {
	const empty: BandWindow = { data: [0], left: 0, top: 0, width: 1, height: 1 };
	return { pan: empty, red: empty, green: empty, blue: empty };
}
