import { fromCustomClient, type GeoTIFFImage, type TypedArray } from 'geotiff';
import type { StacProvider } from '../../../config/db/schema/enums.js';
import type { SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import { isEquivalentUtmZone, projectCoords } from '../projRegistry.js';
import { AntiSsrfGeoTiffClient, classifySclPixel } from '../sclAnalyzer.js';
import type { StacItemRaw } from '../stacClient.js';
import { resolveGeoTiffCrs } from '../tileCrs.js';
import { type CanonicalGrid, colToCenterE, rowToCenterN } from './canonicalGrid.js';
import { createLatticeRowProjector } from './gridProjector.js';
import {
	dnToBoaReflectance,
	type OpticalBandName,
	type RadiometricCalibration,
	resolveBandAsset,
	resolveOpticalRadiometry,
	type SwirBandName,
} from './radiometry.js';

export interface TileRadiometryAudit {
	itemId: string;
	tileCrs: string;
	calibrations: Record<OpticalBandName, RadiometricCalibration>;
}

export type TileReadStatus = 'used' | 'outside_window' | 'optical_unreadable' | 'read_error';

export interface TileReadReport {
	itemId: string;
	status: TileReadStatus;
	detail?: string;
}

export interface CanonicalSceneBands {
	blue: Float32Array;
	green: Float32Array;
	red: Float32Array;
	nir: Float32Array;
	// Infravermelho de ondas curtas (20 m, repetido nos pixels de 10 m). Só existe quando a leitura pediu `withSwir`.
	swir1?: Float32Array;
	swir2?: Float32Array;
	scl: Uint8Array;
	radiometryAudit: TileRadiometryAudit[];
	tileReports: TileReadReport[];
}

interface SampledRasterWindow {
	data: TypedArray;
	originX: number;
	originY: number;
	resX: number;
	resY: number;
	px0: number;
	py0: number;
	winWidth: number;
	winHeight: number;
	nodata: number;
}

function computeProjectedPixelWindow(
	image: GeoTIFFImage,
	utmCrs: string,
	tileCrs: string,
	sameUtm: boolean,
	boundaryPointsUtm: ReadonlyArray<[number, number]>,
): { px0: number; py0: number; px1: number; py1: number } | null {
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

	for (const [pe, pn] of boundaryPointsUtm) {
		const [tx, ty] = sameUtm ? [pe, pn] : projectCoords(utmCrs, tileCrs, pe, pn);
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

	return { px0, py0, px1, py1 };
}

export async function readBandWindow(params: {
	href: string;
	utmCrs: string;
	sirgasUtmSrid: number;
	boundaryPointsUtm: ReadonlyArray<[number, number]>;
	item: StacItemRaw;
	provider: StacProvider;
	safeFetchOptions: SafeFetchOptions;
}): Promise<{ sampled: SampledRasterWindow; tileCrs: string } | null> {
	const client = new AntiSsrfGeoTiffClient(params.href, params.safeFetchOptions);
	const tiff = await fromCustomClient(client, { maxRanges: 0, allowFullFile: false });
	const image = await tiff.getImage(0);

	const tileCrs = resolveGeoTiffCrs(image, params.item.properties['proj:epsg'], params.provider === 'inpe_bdc');
	const sameUtm = isEquivalentUtmZone(params.sirgasUtmSrid, tileCrs);

	const win = computeProjectedPixelWindow(
		image,
		params.utmCrs,
		tileCrs,
		sameUtm,
		params.boundaryPointsUtm,
	);
	if (!win) {
		return null;
	}

	const rasters = await image.readRasters({
		window: [win.px0, win.py0, win.px1, win.py1],
		samples: [0],
		interleave: false,
		signal: AbortSignal.timeout(25_000),
	});

	const data = rasters[0];
	if (!data) {
		return null;
	}

	const origin = image.getOrigin();
	const resolution = image.getResolution();

	return {
		tileCrs,
		sampled: {
			data,
			originX: origin[0]!,
			originY: origin[1]!,
			resX: resolution[0]!,
			resY: resolution[1]!,
			px0: win.px0,
			py0: win.py0,
			winWidth: win.px1 - win.px0,
			winHeight: win.py1 - win.py0,
			nodata: image.getGDALNoData() ?? 0,
		},
	};
}

export function sampleNearestValue(win: SampledRasterWindow, tx: number, ty: number): number {
	const colInImg = Math.floor((tx - win.originX) / win.resX);
	const rowInImg = Math.floor((ty - win.originY) / win.resY);
	const localCol = colInImg - win.px0;
	const localRow = rowInImg - win.py0;

	if (localCol < 0 || localCol >= win.winWidth || localRow < 0 || localRow >= win.winHeight) {
		return Number.NaN;
	}

	return Number(win.data[localRow * win.winWidth + localCol]);
}

// 4 cantos + 4 pontos médios das arestas da grade: base para saber qual janela do tile precisa ser lida
function gridBoundaryPointsUtm(grid: CanonicalGrid): Array<[number, number]> {
	const eMid = (grid.e0 + grid.e1) / 2;
	const nMid = (grid.n0 + grid.n1) / 2;
	return [
		[grid.e0, grid.n0],
		[grid.e1, grid.n0],
		[grid.e1, grid.n1],
		[grid.e0, grid.n1],
		[eMid, grid.n0],
		[grid.e1, nMid],
		[eMid, grid.n1],
		[grid.e0, nMid],
	];
}

// Resultado da mesclagem de todos os tiles: bandas em reflectância, SCL e, por pixel, a "qualidade" já guardada.
// Precedência de mosaico (qualityRank): 0 = sem dado, 1 = obstruído por nuvem ou sombra, 2 = pixel válido e limpo.
interface SceneArrays {
	blue: Float32Array;
	green: Float32Array;
	red: Float32Array;
	nir: Float32Array;
	// Nulo quando as bandas SWIR não foram pedidas
	swir: { swir1: Float32Array; swir2: Float32Array } | null;
	scl: Uint8Array;
	qualityRank: Uint8Array;
}

function createEmptySceneArrays(pixelCount: number, withSwir: boolean): SceneArrays {
	return {
		blue: new Float32Array(pixelCount).fill(Number.NaN),
		green: new Float32Array(pixelCount).fill(Number.NaN),
		red: new Float32Array(pixelCount).fill(Number.NaN),
		nir: new Float32Array(pixelCount).fill(Number.NaN),
		swir: withSwir
			? { swir1: new Float32Array(pixelCount).fill(Number.NaN), swir2: new Float32Array(pixelCount).fill(Number.NaN) }
			: null,
		scl: new Uint8Array(pixelCount).fill(0),
		qualityRank: new Uint8Array(pixelCount),
	};
}

type BandRead = Awaited<ReturnType<typeof readBandWindow>>;

// Janelas já lidas de um tile. Azul e verde ficam nulas quando só RED e NIR foram pedidos.
interface TileWindows {
	scl: SampledRasterWindow;
	blue: SampledRasterWindow | null;
	green: SampledRasterWindow | null;
	red: SampledRasterWindow;
	nir: SampledRasterWindow;
	// Nulo quando as bandas SWIR não foram pedidas
	swir: {
		swir1: SampledRasterWindow;
		swir2: SampledRasterWindow;
		calibrations: Record<SwirBandName, RadiometricCalibration>;
	} | null;
	tileCrs: string;
}

interface TileReadContext {
	grid: CanonicalGrid;
	provider: StacProvider;
	utmCrs: string;
	boundaryPointsUtm: ReadonlyArray<[number, number]>;
	safeFetchOptions: SafeFetchOptions;
	needsVisible: boolean;
	withSwir: boolean;
}

// Lê as janelas de um tile. Começa pela SCL: se ela não cruza a grade, nem baixa as bandas ópticas.
// Devolve o motivo (`status`) quando o tile não pode ser usado.
async function readTileWindows(
	item: StacItemRaw,
	ctx: TileReadContext,
): Promise<{ windows: TileWindows } | { status: 'outside_window' | 'optical_unreadable' }> {
	const { grid, provider, utmCrs, boundaryPointsUtm, safeFetchOptions, needsVisible, withSwir } = ctx;
	const readBand = (href: string): Promise<BandRead> =>
		readBandWindow({
			href,
			utmCrs,
			sirgasUtmSrid: grid.utmSrid,
			boundaryPointsUtm,
			item,
			provider,
			safeFetchOptions,
		});

	// Resolve os assets antes de ler qualquer coisa: item sem algum deles falha logo, como read_error.
	// Os assets de SWIR só são exigidos quando o chamador pediu essas bandas.
	const assets = {
		scl: resolveBandAsset(item, provider, 'SCL'),
		blue: resolveBandAsset(item, provider, 'BLUE'),
		green: resolveBandAsset(item, provider, 'GREEN'),
		red: resolveBandAsset(item, provider, 'RED'),
		nir: resolveBandAsset(item, provider, 'NIR'),
		swir1: withSwir ? resolveBandAsset(item, provider, 'SWIR1') : null,
		swir2: withSwir ? resolveBandAsset(item, provider, 'SWIR2') : null,
	};

	const sclRead = await readBand(assets.scl.href);
	if (!sclRead) {
		return { status: 'outside_window' };
	}

	// Limite de concorrência estrito: 4 bandas ópticas paralelas por job (Spec Seção 2.2)
	const [blueRead, greenRead, redRead, nirRead] = await Promise.all([
		needsVisible ? readBand(assets.blue.href) : Promise.resolve(null),
		needsVisible ? readBand(assets.green.href) : Promise.resolve(null),
		readBand(assets.red.href),
		readBand(assets.nir.href),
	]);

	if ((needsVisible && (!blueRead || !greenRead)) || !redRead || !nirRead) {
		return { status: 'optical_unreadable' };
	}

	// As duas bandas SWIR vêm depois das outras quatro, para manter o limite de leituras paralelas
	const [swir1Read, swir2Read] = await Promise.all([
		assets.swir1 ? readBand(assets.swir1.href) : Promise.resolve(null),
		assets.swir2 ? readBand(assets.swir2.href) : Promise.resolve(null),
	]);
	if (withSwir && (!swir1Read || !swir2Read)) {
		return { status: 'optical_unreadable' };
	}
	const swir =
		swir1Read && swir2Read
			? {
					swir1: swir1Read.sampled,
					swir2: swir2Read.sampled,
					calibrations: {
						SWIR1: resolveOpticalRadiometry(item, provider, 'SWIR1'),
						SWIR2: resolveOpticalRadiometry(item, provider, 'SWIR2'),
					},
				}
			: null;

	return {
		windows: {
			scl: sclRead.sampled,
			blue: blueRead?.sampled ?? null,
			green: greenRead?.sampled ?? null,
			red: redRead.sampled,
			nir: nirRead.sampled,
			swir,
			tileCrs: redRead.tileCrs,
		},
	};
}

// Cola um tile na cena: para cada pixel da grade ainda sem pixel limpo, lê as bandas do tile e guarda se melhorar a qualidade
function mosaicTileIntoScene(
	scene: SceneArrays,
	grid: CanonicalGrid,
	windows: TileWindows,
	calibrations: Record<OpticalBandName, RadiometricCalibration>,
): void {
	const utmCrs = `EPSG:${grid.utmSrid}`;
	const sameUtm = isEquivalentUtmZone(grid.utmSrid, windows.tileCrs);

	// Reprojeção fora do fuso da AOI: malha de controle esparsa + interpolação bilinear por linha
	const rowProjector = sameUtm ? null : createLatticeRowProjector(grid, utmCrs, windows.tileCrs);
	const txRow = new Float64Array(grid.width);
	const tyRow = new Float64Array(grid.width);

	for (let r = 0; r < grid.height; r++) {
		const nCenter = rowToCenterN(grid, r);
		const rowOffset = r * grid.width;
		rowProjector?.fillRow(r, txRow, tyRow);

		for (let c = 0; c < grid.width; c++) {
			const idx = rowOffset + c;
			if (scene.qualityRank[idx] === 2) {
				continue;
			}

			const tx = rowProjector ? txRow[c]! : colToCenterE(grid, c);
			const ty = rowProjector ? tyRow[c]! : nCenter;

			// Pixel fora da imagem, valor zero ou valor "sem dado" do arquivo: nada a aproveitar aqui
			const rawScl = sampleNearestValue(windows.scl, tx, ty);
			const sclClass = classifySclPixel(rawScl, windows.scl.nodata);
			if (sclClass === 'nodata') {
				continue;
			}

			const boaBlue = dnToBoaReflectance(
				windows.blue ? sampleNearestValue(windows.blue, tx, ty) : Number.NaN,
				calibrations.BLUE,
			);
			const boaGreen = dnToBoaReflectance(
				windows.green ? sampleNearestValue(windows.green, tx, ty) : Number.NaN,
				calibrations.GREEN,
			);
			const boaRed = dnToBoaReflectance(sampleNearestValue(windows.red, tx, ty), calibrations.RED);
			const boaNir = dnToBoaReflectance(sampleNearestValue(windows.nir, tx, ty), calibrations.NIR);

			const hasValidOptical = !Number.isNaN(boaRed) && !Number.isNaN(boaNir);
			const candidateRank = sclClass === 'clean' && hasValidOptical ? 2 : 1;

			if (candidateRank > scene.qualityRank[idx]!) {
				scene.qualityRank[idx] = candidateRank;
				scene.scl[idx] = Math.trunc(rawScl) & 0xff;
				scene.blue[idx] = boaBlue;
				scene.green[idx] = boaGreen;
				scene.red[idx] = boaRed;
				scene.nir[idx] = boaNir;
				// O SWIR acompanha o pixel escolhido: vem do mesmo tile e passa pela mesma regra de qualidade
				if (scene.swir && windows.swir) {
					const { swir1, swir2, calibrations: swirCalibrations } = windows.swir;
					scene.swir.swir1[idx] = dnToBoaReflectance(sampleNearestValue(swir1, tx, ty), swirCalibrations.SWIR1);
					scene.swir.swir2[idx] = dnToBoaReflectance(sampleNearestValue(swir2, tx, ty), swirCalibrations.SWIR2);
				}
			}
		}
	}
}

// Spec Parte I - Seção 2.2 e 2.3: Leitura COG via HTTP Range (4 bandas paralelas) + Mosaico Multi-Tile.
// Para cada tile: lê as janelas, registra o resultado no relatório e, se deu certo, cola o tile na cena.
export async function readCanonicalSceneBands(params: {
	grid: CanonicalGrid;
	provider: StacProvider;
	items: ReadonlyArray<StacItemRaw>;
	safeFetchOptions?: SafeFetchOptions;
	// 'red_nir': lê só RED, NIR e SCL (suficiente para NDVI; ~40% menos requisições). BLUE/GREEN ficam NaN.
	opticalBands?: 'all' | 'red_nir';
	// true: lê também o SWIR (B11 e B12, 20 m). Fica desligado na análise normal; só o treino do modelo usa.
	withSwir?: boolean;
}): Promise<CanonicalSceneBands> {
	const { grid, provider, items } = params;
	const ctx: TileReadContext = {
		grid,
		provider,
		utmCrs: `EPSG:${grid.utmSrid}`,
		boundaryPointsUtm: gridBoundaryPointsUtm(grid),
		safeFetchOptions: { timeoutMs: 25_000, ...params.safeFetchOptions },
		needsVisible: (params.opticalBands ?? 'all') === 'all',
		withSwir: params.withSwir === true,
	};

	const scene = createEmptySceneArrays(grid.pixelCount, ctx.withSwir);
	const radiometryAudit: TileRadiometryAudit[] = [];
	const tileReports: TileReadReport[] = [];

	for (const item of items) {
		try {
			const calibrations: Record<OpticalBandName, RadiometricCalibration> = {
				BLUE: resolveOpticalRadiometry(item, provider, 'BLUE'),
				GREEN: resolveOpticalRadiometry(item, provider, 'GREEN'),
				RED: resolveOpticalRadiometry(item, provider, 'RED'),
				NIR: resolveOpticalRadiometry(item, provider, 'NIR'),
			};

			const result = await readTileWindows(item, ctx);
			if ('status' in result) {
				tileReports.push({ itemId: item.id, status: result.status });
				continue;
			}

			radiometryAudit.push({ itemId: item.id, tileCrs: result.windows.tileCrs, calibrations });
			tileReports.push({ itemId: item.id, status: 'used' });
			mosaicTileIntoScene(scene, grid, result.windows, calibrations);
		} catch (err) {
			tileReports.push({
				itemId: item.id,
				status: 'read_error',
				detail: err instanceof Error ? err.message.slice(0, 300) : 'erro desconhecido',
			});
		}
	}

	return {
		blue: scene.blue,
		green: scene.green,
		red: scene.red,
		nir: scene.nir,
		// As chaves de SWIR só existem no resultado quando foram pedidas (os testes e o resto do código não as veem)
		...scene.swir,
		scl: scene.scl,
		radiometryAudit,
		tileReports,
	};
}
