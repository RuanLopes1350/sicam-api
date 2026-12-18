import sharp from 'sharp';
import { WAYBACK_WHITELISTED_HOSTS } from '../../../config/presets.js';
import { safeExternalFetch, type SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import { projectCoords } from '../projRegistry.js';
import {
	buildWaybackTileUrl,
	lonLatToWebMercatorPixel,
	lonLatToWebMercatorTile,
	runWithConcurrency,
} from '../waybackClient.js';

const CONTROL_GRID_DIVS = 16;
const CONTROL_GRID_STEPS = CONTROL_GRID_DIVS + 1;

function sampleBilinearChannel(
	mosaic: Uint8Array,
	mosaicW: number,
	mosaicH: number,
	fx: number,
	fy: number,
	channelOffset: number,
): number {
	const x0 = Math.max(0, Math.min(mosaicW - 1, Math.floor(fx)));
	const y0 = Math.max(0, Math.min(mosaicH - 1, Math.floor(fy)));
	const x1 = Math.min(mosaicW - 1, x0 + 1);
	const y1 = Math.min(mosaicH - 1, y0 + 1);
	const wx = fx - x0;
	const wy = fy - y0;

	const i00 = (y0 * mosaicW + x0) * 4 + channelOffset;
	const i10 = (y0 * mosaicW + x1) * 4 + channelOffset;
	const i01 = (y1 * mosaicW + x0) * 4 + channelOffset;
	const i11 = (y1 * mosaicW + x1) * 4 + channelOffset;

	const top = mosaic[i00]! * (1 - wx) + mosaic[i10]! * wx;
	const bottom = mosaic[i01]! * (1 - wx) + mosaic[i11]! * wx;
	return Math.round(top * (1 - wy) + bottom * wy);
}

// Monta recorte 300 DPI reprojetado de Web Mercator (tiles Esri Wayback ~0,3m-1m)
// diretamente para a janela exata em UTM SIRGAS 2000 com interpolação bilinear de malha 17x17,
// garantindo encaixe milimétrico com a grade UTM e os polígonos PostGIS no PDF offline.
export async function composeWaybackUtmFramePngDataUri(
	params: Parameters<typeof composeWaybackUtmFramePng>[0],
): Promise<string> {
	const png = await composeWaybackUtmFramePng(params);
	return `data:image/png;base64,${png.buffer.toString('base64')}`;
}

const TILE_SIZE = 256;
const MIN_TILE_ZOOM = 10;
const MAX_TILE_ZOOM = 20;
const DEFAULT_MAX_TILES = 36;
const TILE_DOWNLOAD_CONCURRENCY = 8;

type UtmBbox = [number, number, number, number];

interface TileWindow {
	zoom: number;
	txMin: number;
	txMax: number;
	tyMin: number;
	tyMax: number;
}

interface Mosaic {
	rgba: Uint8Array;
	width: number;
	height: number;
}

// Passo 1: caixa em graus que cobre a janela UTM. Usa os 4 cantos e os 4 pontos médios das bordas,
// porque a janela UTM fica "torta" em graus (convergência meridiana).
function lonLatBoundsOfUtmFrame(mapBboxUtm: UtmBbox, utmCrs: string) {
	const [e0, n0, e1, n1] = mapBboxUtm;
	const samplePoints: Array<[number, number]> = [
		[e0, n0],
		[(e0 + e1) / 2, n0],
		[e1, n0],
		[e1, (n0 + n1) / 2],
		[e1, n1],
		[(e0 + e1) / 2, n1],
		[e0, n1],
		[e0, (n0 + n1) / 2],
	];

	let minLon = Number.POSITIVE_INFINITY;
	let minLat = Number.POSITIVE_INFINITY;
	let maxLon = Number.NEGATIVE_INFINITY;
	let maxLat = Number.NEGATIVE_INFINITY;
	for (const [e, n] of samplePoints) {
		const [lon, lat] = projectCoords(utmCrs, 'EPSG:4674', e, n);
		minLon = Math.min(minLon, lon);
		minLat = Math.min(minLat, lat);
		maxLon = Math.max(maxLon, lon);
		maxLat = Math.max(maxLat, lat);
	}
	return { minLon, minLat, maxLon, maxLat };
}

// Passo 2: o maior zoom (mais nítido) em que a janela cabe no limite de tiles. Se nem o zoom mínimo cabe, usa o mínimo.
function chooseTileWindow(
	bounds: ReturnType<typeof lonLatBoundsOfUtmFrame>,
	maxZoom: number,
	maxTiles: number,
): TileWindow {
	const clampedMaxZoom = Math.max(MIN_TILE_ZOOM, Math.min(MAX_TILE_ZOOM, Math.trunc(maxZoom)));
	let chosen: TileWindow = { zoom: MIN_TILE_ZOOM, txMin: 0, txMax: 0, tyMin: 0, tyMax: 0 };

	for (let zoom = clampedMaxZoom; zoom >= MIN_TILE_ZOOM; zoom--) {
		const northWest = lonLatToWebMercatorTile(bounds.minLon, bounds.maxLat, zoom);
		const southEast = lonLatToWebMercatorTile(bounds.maxLon, bounds.minLat, zoom);
		chosen = { zoom, txMin: northWest.tx, txMax: southEast.tx, tyMin: northWest.ty, tyMax: southEast.ty };
		const tileCount = (chosen.txMax - chosen.txMin + 1) * (chosen.tyMax - chosen.tyMin + 1);
		if (tileCount <= maxTiles) {
			break;
		}
	}
	return chosen;
}

// Passo 3: baixa cada tile (só dos servidores permitidos) e cola na posição certa de um mosaico único
async function downloadMosaic(
	releaseNum: number,
	tiles: TileWindow,
	safeFetchOptions: SafeFetchOptions | undefined,
): Promise<Mosaic> {
	const width = (tiles.txMax - tiles.txMin + 1) * TILE_SIZE;
	const height = (tiles.tyMax - tiles.tyMin + 1) * TILE_SIZE;
	const rgba = new Uint8Array(width * height * 4);

	const tileList: Array<{ tx: number; ty: number }> = [];
	for (let ty = tiles.tyMin; ty <= tiles.tyMax; ty++) {
		for (let tx = tiles.txMin; tx <= tiles.txMax; tx++) {
			tileList.push({ tx, ty });
		}
	}

	await runWithConcurrency(tileList, TILE_DOWNLOAD_CONCURRENCY, async ({ tx, ty }) => {
		const tileUrl = buildWaybackTileUrl(releaseNum, tiles.zoom, ty, tx);
		const response = await safeExternalFetch(
			tileUrl,
			{ method: 'GET' },
			{
				timeoutMs: 12_000,
				maxAttempts: 2,
				...safeFetchOptions,
				allowedHosts: WAYBACK_WHITELISTED_HOSTS,
			},
		);
		if (!response.ok) {
			throw new Error(`Tile Wayback indisponível (${tileUrl}: HTTP ${response.status}).`);
		}

		const tileBytes = Buffer.from(await response.arrayBuffer());
		const { data } = await sharp(tileBytes)
			.resize(TILE_SIZE, TILE_SIZE, { fit: 'fill' })
			.ensureAlpha(1)
			.raw()
			.toBuffer({ resolveWithObject: true });

		// Copia o tile linha por linha para o lugar dele no mosaico
		const originX = (tx - tiles.txMin) * TILE_SIZE;
		const originY = (ty - tiles.tyMin) * TILE_SIZE;
		const rowBytes = TILE_SIZE * 4;
		for (let row = 0; row < TILE_SIZE; row++) {
			const sourceStart = row * rowBytes;
			const targetStart = ((originY + row) * width + originX) * 4;
			rgba.set(data.subarray(sourceStart, sourceStart + rowBytes), targetStart);
		}
	});

	return { rgba, width, height };
}

// Passo 4: malha 17x17 de pontos da janela UTM, cada um com sua posição (em pixels) dentro do mosaico.
// É a malha que corrige a convergência meridiana entre UTM e Web Mercator.
function buildControlGrid(mapBboxUtm: UtmBbox, utmCrs: string, tiles: TileWindow) {
	const [e0, n0, e1, n1] = mapBboxUtm;
	const pxX = new Float64Array(CONTROL_GRID_STEPS * CONTROL_GRID_STEPS);
	const pxY = new Float64Array(CONTROL_GRID_STEPS * CONTROL_GRID_STEPS);
	const originX = tiles.txMin * TILE_SIZE;
	const originY = tiles.tyMin * TILE_SIZE;

	for (let gy = 0; gy < CONTROL_GRID_STEPS; gy++) {
		const northing = n1 - (gy / CONTROL_GRID_DIVS) * (n1 - n0);
		for (let gx = 0; gx < CONTROL_GRID_STEPS; gx++) {
			const easting = e0 + (gx / CONTROL_GRID_DIVS) * (e1 - e0);
			const [lon, lat] = projectCoords(utmCrs, 'EPSG:4674', easting, northing);
			const pixel = lonLatToWebMercatorPixel(lon, lat, tiles.zoom);
			const index = gy * CONTROL_GRID_STEPS + gx;
			pxX[index] = pixel.pxX - originX;
			pxY[index] = pixel.pxY - originY;
		}
	}
	return { pxX, pxY };
}

// Passo 5: para cada pixel da imagem final, acha o ponto correspondente no mosaico (interpolando a malha)
// e lê a cor com interpolação bilinear.
function warpMosaicToUtmFrame(
	mosaic: Mosaic,
	grid: ReturnType<typeof buildControlGrid>,
	targetWidthPx: number,
	targetHeightPx: number,
): Uint8Array {
	const out = new Uint8Array(targetWidthPx * targetHeightPx * 4);
	const maxSampleX = mosaic.width - 1.0001;
	const maxSampleY = mosaic.height - 1.0001;

	for (let oy = 0; oy < targetHeightPx; oy++) {
		const vNorm = ((oy + 0.5) / targetHeightPx) * CONTROL_GRID_DIVS;
		const cellY = Math.min(CONTROL_GRID_DIVS - 1, Math.max(0, Math.floor(vNorm)));
		const fy = vNorm - cellY;
		const row0 = cellY * CONTROL_GRID_STEPS;
		const row1 = (cellY + 1) * CONTROL_GRID_STEPS;

		for (let ox = 0; ox < targetWidthPx; ox++) {
			const uNorm = ((ox + 0.5) / targetWidthPx) * CONTROL_GRID_DIVS;
			const cellX = Math.min(CONTROL_GRID_DIVS - 1, Math.max(0, Math.floor(uNorm)));
			const fx = uNorm - cellX;

			// Quatro cantos da célula da malha que contém este pixel
			const topLeft = row0 + cellX;
			const topRight = row0 + cellX + 1;
			const bottomLeft = row1 + cellX;
			const bottomRight = row1 + cellX + 1;

			const mosaicX =
				(grid.pxX[topLeft]! * (1 - fx) + grid.pxX[topRight]! * fx) * (1 - fy) +
				(grid.pxX[bottomLeft]! * (1 - fx) + grid.pxX[bottomRight]! * fx) * fy;
			const mosaicY =
				(grid.pxY[topLeft]! * (1 - fx) + grid.pxY[topRight]! * fx) * (1 - fy) +
				(grid.pxY[bottomLeft]! * (1 - fx) + grid.pxY[bottomRight]! * fx) * fy;

			const sampleX = Math.max(0, Math.min(maxSampleX, mosaicX));
			const sampleY = Math.max(0, Math.min(maxSampleY, mosaicY));

			const outOffset = (oy * targetWidthPx + ox) * 4;
			for (let channel = 0; channel < 3; channel++) {
				out[outOffset + channel] = sampleBilinearChannel(
					mosaic.rgba,
					mosaic.width,
					mosaic.height,
					sampleX,
					sampleY,
					channel,
				);
			}
			out[outOffset + 3] = 255;
		}
	}
	return out;
}

// Receita: 1. caixa em graus, 2. zoom e tiles, 3. mosaico, 4. malha de controle, 5. reprojeção, 6. PNG com leve nitidez
export async function composeWaybackUtmFramePng(params: {
	releaseNum: number;
	// Orçamento de tiles do mosaico (padrão 36 para pranchas A4; imagens avulsas usam mais)
	maxTiles?: number;
	maxZoom: number;
	utmSrid: number;
	mapBboxUtm: [number, number, number, number];
	targetWidthPx: number;
	targetHeightPx: number;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<{ buffer: Buffer; zoom: number }> {
	const { releaseNum, maxZoom, utmSrid, mapBboxUtm, targetWidthPx, targetHeightPx, safeFetchOptions } =
		params;
	const utmCrs = `EPSG:${utmSrid}`;

	const bounds = lonLatBoundsOfUtmFrame(mapBboxUtm, utmCrs);
	const tiles = chooseTileWindow(bounds, maxZoom, params.maxTiles ?? DEFAULT_MAX_TILES);
	const mosaic = await downloadMosaic(releaseNum, tiles, safeFetchOptions);
	const grid = buildControlGrid(mapBboxUtm, utmCrs, tiles);
	const rgba = warpMosaicToUtmFrame(mosaic, grid, targetWidthPx, targetHeightPx);

	const buffer = await sharp(rgba, { raw: { width: targetWidthPx, height: targetHeightPx, channels: 4 } })
		.sharpen({ sigma: 0.65, m1: 0.6, m2: 1.4 })
		.png({ compressionLevel: 6 })
		.toBuffer();

	return { buffer, zoom: tiles.zoom };
}
