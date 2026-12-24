import { BaseClient, BaseResponse, fromCustomClient } from 'geotiff';
import { assertSafeWhitelistedUrl, safeExternalFetch, type SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import type { AoiPolygonGeoJson } from '../validation/caseValidation.js';
import {
	ensureProjDefinitions,
	isEquivalentUtmZone,
	projectCoords,
} from './projRegistry.js';
import { type RangeCache, sharedRangeCache } from './rangeCache.js';
import { resolveGeoTiffCrs } from './tileCrs.js';

export class FetchBackedGeoTiffResponse extends BaseResponse {
	private readonly res: Response;

	constructor(res: Response) {
		super();
		this.res = res;
	}

	override get ok(): boolean {
		return this.res.ok;
	}

	override get status(): number {
		return this.res.status;
	}

	override getHeader(headerName: string): string | undefined {
		return this.res.headers.get(headerName) ?? undefined;
	}

	override async getData(): Promise<ArrayBuffer> {
		return this.res.arrayBuffer();
	}
}

// Os pedidos que caem dentro deste começo do arquivo (o cabeçalho) são atendidos por um download só. Sem isso,
// cada abertura faz de 6 a 12 pedidinhos, um depois do outro
export const HEADER_BYTES = 64 * 1024;

// Cliente geotiff.js blindado que passa 100% dos Range requests pela camada Anti-SSRF
export class AntiSsrfGeoTiffClient extends BaseClient {
	private readonly safeOptions: SafeFetchOptions;
	private readonly cache: RangeCache | null;

	// Com um servidor de mentira (`fetchFn`) não se usa o cache compartilhado
	constructor(url: string, safeOptions: SafeFetchOptions = {}, cache = safeOptions.fetchFn ? null : sharedRangeCache) {
		super(url);
		this.safeOptions = safeOptions;
		this.cache = cache;
	}

	override async request(options: RequestInit = {}): Promise<BaseResponse> {
		const headers = options.headers as Record<string, string> | undefined;
		const range = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range ?? '');
		if (!this.cache || !range) {
			return this.download(options);
		}
		assertSafeWhitelistedUrl(this.url, this.safeOptions.allowedHosts);

		const [start, end] = [Number(range[1]), Number(range[2])];
		const inHeader = end < HEADER_BYTES;
		const from = inHeader ? 0 : start;
		const to = inHeader ? HEADER_BYTES - 1 : end;
		const part = await this.cache.load(`${this.url} ${from}-${to}`, async () => {
			// Sem o `signal` de quem pediu primeiro: outros podem estar esperando o mesmo download
			const response = await this.download({ headers: { ...headers, Range: `bytes=${from}-${to}` } });
			const fileSize = Number(response.getHeader('content-range')?.split('/')[1]);
			return response.status === 206 && fileSize ? { bytes: new Uint8Array(await response.getData()), fileSize } : null;
		});
		if (!part) {
			return this.download(options);
		}

		const stop = Math.min(end + 1, part.fileSize);
		const body = new Uint8Array(part.bytes.subarray(start - from, stop - from));
		const contentRange = { 'content-range': `bytes ${start}-${stop - 1}/${part.fileSize}` };
		return new FetchBackedGeoTiffResponse(new Response(body, { status: 206, headers: contentRange }));
	}

	private async download(options: RequestInit): Promise<BaseResponse> {
		return new FetchBackedGeoTiffResponse(await safeExternalFetch(this.url, options, this.safeOptions));
	}
}

export interface MetricGridSpec {
	e0: number;
	n0: number;
	e1: number;
	n1: number;
	width: number;
	height: number;
	cellSizeM: number;
	utmSrid: number;
}

// Spec Seção 4.1: Rasterização exata de polígono via Scanline Polygon Fill
export function rasterizePolygonScanline(
	ringUtm: ReadonlyArray<[number, number]>,
	grid: MetricGridSpec,
): Uint8Array {
	const { e0, n1, width, height, cellSizeM } = grid;
	const mask = new Uint8Array(width * height);

	if (ringUtm.length < 4) {
		return mask;
	}

	const polyCols = new Float64Array(ringUtm.length);
	const polyRows = new Float64Array(ringUtm.length);
	for (let i = 0; i < ringUtm.length; i++) {
		const [e, n] = ringUtm[i]!;
		polyCols[i] = (e - e0) / cellSizeM;
		polyRows[i] = (n1 - n) / cellSizeM;
	}

	const intersections: number[] = [];
	const edgeCount = ringUtm.length - 1;

	for (let r = 0; r < height; r++) {
		const scanY = r + 0.5;
		intersections.length = 0;

		for (let i = 0; i < edgeCount; i++) {
			const x1 = polyCols[i]!;
			const y1 = polyRows[i]!;
			const x2 = polyCols[i + 1]!;
			const y2 = polyRows[i + 1]!;

			if ((y1 <= scanY && y2 > scanY) || (y2 <= scanY && y1 > scanY)) {
				const t = (scanY - y1) / (y2 - y1);
				intersections.push(x1 + t * (x2 - x1));
			}
		}

		intersections.sort((a, b) => a - b);

		const rowOffset = r * width;
		for (let k = 0; k + 1 < intersections.length; k += 2) {
			const cStart = Math.max(0, Math.ceil(intersections[k]! - 0.5));
			const cEnd = Math.min(width - 1, Math.floor(intersections[k + 1]! - 0.5));
			for (let c = cStart; c <= cEnd; c++) {
				mask[rowOffset + c] = 1;
			}
		}
	}

	return mask;
}

// Spec Seção 4.2: Classificação oficial dos códigos ESA da banda SCL
export function classifySclPixel(sclValue: number, nodataValue = 0): 'nodata' | 'clean' | 'cloud' {
	if (!Number.isFinite(sclValue) || sclValue === nodataValue || sclValue === 0) {
		return 'nodata';
	}
	// 2 = Dark/Topo Shadow, 4 = Vegetation, 5 = Bare Soil, 6 = Water, 7 = Unclassified -> Válidos
	if (sclValue === 2 || sclValue === 4 || sclValue === 5 || sclValue === 6 || sclValue === 7) {
		return 'clean';
	}
	// 1 = Saturated/Defective, 3 = Cloud Shadow, 8 = Cloud Medium, 9 = Cloud High, 10 = Cirrus, 11 = Snow
	return 'cloud';
}

export interface SclTileInput {
	href: string;
	projEpsg?: number | null;
	isInpeBdc?: boolean;
}

export interface AoiSclEvaluationResult {
	aoiCloudPct: number;
	aoiCoveragePct: number;
}

// A banda SCL tem resolução nativa de 20 m
const SCL_NATIVE_CELL_M = 20;
// Em AOIs grandes a grade de busca é limitada a cerca de 240 x 240 células, para a resposta ser rápida
const MAX_GRID_CELLS_PER_SIDE = 240;

// Estado de cada pixel dentro da AOI depois de juntar os tiles
const STATE_NO_DATA = 0;
const STATE_CLOUD = 1;
const STATE_CLEAN = 2;

// Passo 1: projeta o anel da AOI para UTM e monta uma grade métrica que o cobre (células de 20 m ou múltiplos)
function buildAoiGrid(ring4674: ReadonlyArray<[number, number]>, utmSrid: number) {
	const utmCrs = `EPSG:${utmSrid}`;
	let eMin = Number.POSITIVE_INFINITY;
	let nMin = Number.POSITIVE_INFINITY;
	let eMax = Number.NEGATIVE_INFINITY;
	let nMax = Number.NEGATIVE_INFINITY;

	const ringUtm: [number, number][] = [];
	for (const [lon, lat] of ring4674) {
		const [e, n] = projectCoords('EPSG:4674', utmCrs, lon, lat);
		ringUtm.push([e, n]);
		eMin = Math.min(eMin, e);
		nMin = Math.min(nMin, n);
		eMax = Math.max(eMax, e);
		nMax = Math.max(nMax, n);
	}

	const spanMax = Math.max(eMax - eMin, nMax - nMin, SCL_NATIVE_CELL_M);
	const cellSizeM =
		Math.max(SCL_NATIVE_CELL_M, Math.ceil(spanMax / MAX_GRID_CELLS_PER_SIDE / SCL_NATIVE_CELL_M) * SCL_NATIVE_CELL_M);

	const e0 = Math.floor(eMin / cellSizeM) * cellSizeM;
	const e1 = Math.ceil(eMax / cellSizeM) * cellSizeM;
	const n0 = Math.floor(nMin / cellSizeM) * cellSizeM;
	const n1 = Math.ceil(nMax / cellSizeM) * cellSizeM;

	const grid: MetricGridSpec = {
		e0,
		n0,
		e1,
		n1,
		width: Math.max(1, Math.round((e1 - e0) / cellSizeM)),
		height: Math.max(1, Math.round((n1 - n0) / cellSizeM)),
		cellSizeM,
		utmSrid,
	};
	return { grid, ringUtm };
}

// 4 cantos + 4 pontos médios das arestas da grade (Spec Seção 2.3 - curvatura em Albers)
function gridBoundaryPoints(grid: MetricGridSpec): Array<[number, number]> {
	const { e0, n0, e1, n1 } = grid;
	const eMid = (e0 + e1) / 2;
	const nMid = (n0 + n1) / 2;
	return [
		[e0, n0],
		[e1, n0],
		[e1, n1],
		[e0, n1],
		[eMid, n0],
		[e1, nMid],
		[eMid, n1],
		[e0, nMid],
	];
}

interface SclTileReading {
	band: ArrayLike<number>;
	// Janela lida no tile, em pixels do tile
	px0: number;
	py0: number;
	winWidth: number;
	winHeight: number;
	originX: number;
	originY: number;
	resX: number;
	resY: number;
	nodataVal: number;
	tileCrs: string;
	sameUtm: boolean;
}

// Passo 2 (por tile): abre o GeoTIFF e lê só a janela que cobre a AOI (HTTP Range). Devolve null se o tile não cruza a AOI.
async function readSclWindow(
	tile: SclTileInput,
	grid: MetricGridSpec,
	safeFetchOptions: SafeFetchOptions | undefined,
): Promise<SclTileReading | null> {
	const utmCrs = `EPSG:${grid.utmSrid}`;
	const client = new AntiSsrfGeoTiffClient(tile.href, safeFetchOptions);
	const tiff = await fromCustomClient(client, { maxRanges: 0, allowFullFile: false });
	const image = await tiff.getImage(0);

	const imgWidth = image.getWidth();
	const imgHeight = image.getHeight();
	const origin = image.getOrigin();
	const resolution = image.getResolution();
	const originX = origin[0]!;
	const originY = origin[1]!;
	const resX = resolution[0]!; // positivo (Leste)
	const resY = resolution[1]!; // negativo em GeoTIFF Norte-para-cima (ex: -20)
	const nodataVal = image.getGDALNoData() ?? 0;

	const tileCrs = resolveGeoTiffCrs(image, tile.projEpsg, tile.isInpeBdc === true);
	const sameUtm = isEquivalentUtmZone(grid.utmSrid, tileCrs);

	let xMin = Number.POSITIVE_INFINITY;
	let yMin = Number.POSITIVE_INFINITY;
	let xMax = Number.NEGATIVE_INFINITY;
	let yMax = Number.NEGATIVE_INFINITY;
	for (const [pe, pn] of gridBoundaryPoints(grid)) {
		const [tx, ty] = sameUtm ? [pe, pn] : projectCoords(utmCrs, tileCrs, pe, pn);
		xMin = Math.min(xMin, tx);
		yMin = Math.min(yMin, ty);
		xMax = Math.max(xMax, tx);
		yMax = Math.max(yMax, ty);
	}

	// Converte a caixa projetada para janela de pixels, com margem de 2 px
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

	const rasters = await image.readRasters({ window: [px0, py0, px1, py1], samples: [0], interleave: false });
	const band = rasters[0];
	if (!band) {
		return null;
	}
	return {
		band: band as ArrayLike<number>,
		px0,
		py0,
		winWidth: px1 - px0,
		winHeight: py1 - py0,
		originX,
		originY,
		resX,
		resY,
		nodataVal,
		tileCrs,
		sameUtm,
	};
}

// Passo 3 (por tile): classifica cada célula da AOI com o pixel SCL do tile e junta ao estado já conhecido.
// Pixel limpo de um tile nunca é trocado por nuvem de outro (Spec 2.3, faixa de sobreposição).
function mergeTileIntoState(
	state: Uint8Array,
	aoiMask: Uint8Array,
	grid: MetricGridSpec,
	reading: SclTileReading,
): void {
	const { e0, n1, width, height, cellSizeM } = grid;
	const utmCrs = `EPSG:${grid.utmSrid}`;

	for (let r = 0; r < height; r++) {
		const nCenter = n1 - (r + 0.5) * cellSizeM;
		const rowBase = r * width;

		for (let c = 0; c < width; c++) {
			const idx = rowBase + c;
			if (aoiMask[idx] !== 1 || state[idx] === STATE_CLEAN) continue;

			const eCenter = e0 + (c + 0.5) * cellSizeM;
			const [tx, ty] = reading.sameUtm
				? [eCenter, nCenter]
				: projectCoords(utmCrs, reading.tileCrs, eCenter, nCenter);

			const localCol = Math.floor((tx - reading.originX) / reading.resX) - reading.px0;
			const localRow = Math.floor((ty - reading.originY) / reading.resY) - reading.py0;
			if (localCol < 0 || localCol >= reading.winWidth || localRow < 0 || localRow >= reading.winHeight) {
				continue;
			}

			const rawVal = Number(reading.band[localRow * reading.winWidth + localCol]);
			const pixelClass = classifySclPixel(rawVal, reading.nodataVal);
			if (pixelClass === 'clean') {
				state[idx] = STATE_CLEAN;
			} else if (pixelClass === 'cloud' && state[idx] === STATE_NO_DATA) {
				state[idx] = STATE_CLOUD;
			}
		}
	}
}

// RF-12 & Spec Seção 2.3: Lê apenas a janela recortada da banda SCL via HTTP Range e calcula % nuvem real na AOI.
// Receita: 1. grade métrica da AOI, 2. máscara da AOI, 3. para cada tile, ler a janela e juntar, 4. contar.
export async function computeAoiSclMetrics(params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	sclTiles: ReadonlyArray<SclTileInput>;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<AoiSclEvaluationResult> {
	ensureProjDefinitions();

	const ring4674 = params.aoiGeoJson.coordinates[0];
	if (!ring4674 || ring4674.length < 4 || params.sclTiles.length === 0) {
		return { aoiCloudPct: 100, aoiCoveragePct: 0 };
	}

	const { grid, ringUtm } = buildAoiGrid(ring4674, params.utmSrid);
	const { width, height } = grid;

	const aoiMask = rasterizePolygonScanline(ringUtm, grid);
	let totalAoiPixels = aoiMask.reduce((sum, value) => sum + (value === 1 ? 1 : 0), 0);

	// Para quadrantes muito pequenos onde nenhum centro de célula de 20 m caiu dentro do polígono, avalia o centro da grade
	if (totalAoiPixels === 0) {
		aoiMask[Math.floor(height / 2) * width + Math.floor(width / 2)] = 1;
		totalAoiPixels = 1;
	}

	const state = new Uint8Array(width * height);
	for (const tile of params.sclTiles) {
		const reading = await readSclWindow(tile, grid, params.safeFetchOptions);
		if (reading) {
			mergeTileIntoState(state, aoiMask, grid, reading);
		}
	}

	let cleanPixels = 0;
	let cloudPixels = 0;
	for (let i = 0; i < aoiMask.length; i++) {
		if (aoiMask[i] !== 1) continue;
		if (state[i] === STATE_CLEAN) cleanPixels++;
		else if (state[i] === STATE_CLOUD) cloudPixels++;
	}

	const coveredPixels = cleanPixels + cloudPixels;
	const aoiCoveragePct = Math.min(100, Number(((coveredPixels / totalAoiPixels) * 100).toFixed(2)));
	const aoiCloudPct =
		coveredPixels > 0 ? Math.min(100, Number(((cloudPixels / coveredPixels) * 100).toFixed(2))) : 100;

	return { aoiCloudPct, aoiCoveragePct };
}
