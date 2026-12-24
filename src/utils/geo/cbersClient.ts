// CBERS-4A fusionada (INPE): imagem colorida de 2 m, usada só como fundo de mapa, nunca na análise por NDVI.
// A busca usa o catálogo STAC público do INPE; o arquivo (GeoTIFF na nuvem) é lido em pedaços.
import { fromCustomClient, type GeoTIFF, type GeoTIFFImage } from 'geotiff';
import sharp from 'sharp';
import { safeExternalFetch, type SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { DomainError } from '../helpers/domainError.js';
import { estimateCloudPct, NO_DATA_RGB, stretchContrast } from './cbersFusion.js';
import { projectCoords } from './projRegistry.js';
import { CBERS_RETRY_OPTIONS, LimitedGeoTiffClient } from './cbersHttp.js';

export const CBERS_STAC_URL = 'https://data.inpe.br/bdc/stac/v1';
export const CBERS_COLLECTION = 'CB4A-WPM-PCA-FUSED-1';
// Antes de 2023 o INPE só publica as bandas separadas (pancromática de 2 m e cores de 8 m): o SICAM faz a fusão
export const CBERS_L4_COLLECTION = 'CB4A-WPM-L4-DN-1';
export const CBERS_PIXEL_M = 2;
export const CBERS_SOURCE_LABEL = 'CBERS-4A/WPM 2 m (INPE)';
export const CBERS_FUSED_BY_SICAM_LABEL = 'CBERS-4A/WPM 2 m (INPE), fusão feita pelo SICAM';
export const CBERS_WHITELISTED_HOSTS: ReadonlySet<string> = new Set(['data.inpe.br']);

export interface CbersL4Bands {
	pan: string;
	red: string;
	green: string;
	blue: string;
}

export interface CbersScene {
	id: string;
	// aaaa-mm-dd
	acquiredAt: string;
	imageHref: string;
	// Só nas cenas que precisam de fusão (coleção L4)
	l4Bands?: CbersL4Bands;
}

export interface CbersFrameRequest {
	utmSrid: number;
	bboxUtm: [number, number, number, number];
	widthPx: number;
	heightPx: number;
}

export interface CbersFrame {
	png: Buffer;
	// Percentual da moldura que a cena realmente cobre
	validPct: number;
	// Estimativa do percentual da moldura com cara de nuvem
	cloudPct: number;
	// Só na imagem pronta do INPE: tão apagada que não mostra o lote
	lowContrast?: boolean;
	// Cena L4 que não cobre a moldura: veio só com as cores de 8 m, sem a pancromática
	colorOnly?: boolean;
}

export function cbersFetchOptions(extra?: SafeFetchOptions): SafeFetchOptions {
	return { timeoutMs: 30_000, ...extra, allowedHosts: CBERS_WHITELISTED_HOSTS };
}

interface StacFeature {
	id: string;
	properties: { datetime?: string };
	assets: Record<string, { href?: string } | undefined>;
}

// Cena pronta (coleção fusionada) ou com as quatro bandas da fusão (coleção L4); sem isso a cena não serve
function sceneFromFeature(feature: StacFeature, collection: string): CbersScene | null {
	const datetime = feature.properties.datetime;
	if (!datetime) {
		return null;
	}
	const acquiredAt = datetime.slice(0, 10);
	if (collection !== CBERS_L4_COLLECTION) {
		const imageHref = feature.assets.tci?.href;
		return imageHref ? { id: feature.id, acquiredAt, imageHref } : null;
	}
	// Bandas do WPM: 0 pancromática, 1 azul, 2 verde, 3 vermelho
	const pan = feature.assets.BAND0?.href;
	const blue = feature.assets.BAND1?.href;
	const green = feature.assets.BAND2?.href;
	const red = feature.assets.BAND3?.href;
	return pan && blue && green && red ? { id: feature.id, acquiredAt, imageHref: pan, l4Bands: { pan, red, green, blue } } : null;
}

export async function searchCbersScenes(params: {
	bbox: [number, number, number, number];
	fromDate: string;
	toDate: string;
	collection?: string;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<CbersScene[]> {
	const collection = params.collection ?? CBERS_COLLECTION;
	const response = await safeExternalFetch(
		`${CBERS_STAC_URL}/search`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: 'application/geo+json, application/json' },
			body: JSON.stringify({
				collections: [collection],
				bbox: params.bbox,
				datetime: `${params.fromDate}T00:00:00Z/${params.toDate}T23:59:59Z`,
				limit: 50,
			}),
		},
		cbersFetchOptions(params.safeFetchOptions),
	);
	if (!response.ok) {
		throw new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', `Catálogo CBERS respondeu HTTP ${response.status}.`);
	}

	const body = (await response.json()) as { features?: StacFeature[] };
	const scenes: CbersScene[] = [];
	for (const feature of body.features ?? []) {
		const scene = sceneFromFeature(feature, collection);
		if (scene) {
			scenes.push(scene);
		}
	}
	return scenes;
}

export interface Georeference {
	crs: string;
	originX: number;
	originY: number;
	// Tamanho do pixel no nível escolhido (o Y é negativo)
	pixelX: number;
	pixelY: number;
	image: GeoTIFFImage;
}

// Escolhe a visão reduzida mais grosseira que ainda tem detalhe suficiente, para baixar menos dados
export async function openBestLevel(tiff: GeoTIFF, targetPixelM: number): Promise<Georeference> {
	const full = await tiff.getImage(0);
	const keys = full.getGeoKeys();
	const epsg = keys?.ProjectedCSTypeGeoKey;
	if (typeof epsg !== 'number') {
		throw new DomainError('ERR_STAC_ITEM_INVALID', 'Imagem CBERS sem referencial projetado.');
	}
	const [originX, originY] = full.getOrigin();
	const [fullPixelX, fullPixelY] = full.getResolution();

	let image = full;
	let factor = 1;
	const levels = await tiff.getImageCount();
	for (let level = 1; level < levels; level++) {
		const candidate = await tiff.getImage(level);
		const candidateFactor = full.getWidth() / candidate.getWidth();
		if (fullPixelX! * candidateFactor > targetPixelM) {
			break;
		}
		image = candidate;
		factor = candidateFactor;
	}

	return {
		crs: `EPSG:${epsg}`,
		originX: originX!,
		originY: originY!,
		pixelX: fullPixelX! * factor,
		pixelY: fullPixelY! * factor,
		image,
	};
}

// Posição, no arquivo, dos quatro cantos da moldura: [noroeste, nordeste, sudoeste, sudeste] em pixels
export function frameCornersInImage(request: CbersFrameRequest, geo: Georeference): Array<[number, number]> {
	const [west, south, east, north] = request.bboxUtm;
	const corners: Array<[number, number]> = [
		[west, north],
		[east, north],
		[west, south],
		[east, south],
	];
	return corners.map(([e, n]) => {
		const [x, y] = projectCoords(`EPSG:${request.utmSrid}`, geo.crs, e, n);
		return [(x - geo.originX) / geo.pixelX, (y - geo.originY) / geo.pixelY];
	});
}

export function interpolate(a: number, b: number, fraction: number): number {
	return a + (b - a) * fraction;
}

export async function readCbersFrame(
	scene: Pick<CbersScene, 'imageHref'>,
	request: CbersFrameRequest,
	safeFetchOptions?: SafeFetchOptions,
): Promise<CbersFrame> {
	const client = new LimitedGeoTiffClient(scene.imageHref, cbersFetchOptions({ ...CBERS_RETRY_OPTIONS, ...safeFetchOptions }));
	const tiff = await fromCustomClient(client, { maxRanges: 0, allowFullFile: false });
	const targetPixelM = (request.bboxUtm[2] - request.bboxUtm[0]) / request.widthPx;
	const geo = await openBestLevel(tiff, targetPixelM);
	client.mergeReads = !geo.image.isTiled;

	const corners = frameCornersInImage(request, geo);
	const columns = corners.map(([column]) => column);
	const rows = corners.map(([, row]) => row);
	const left = Math.max(0, Math.floor(Math.min(...columns)));
	const top = Math.max(0, Math.floor(Math.min(...rows)));
	const right = Math.min(geo.image.getWidth(), Math.ceil(Math.max(...columns)) + 1);
	const bottom = Math.min(geo.image.getHeight(), Math.ceil(Math.max(...rows)) + 1);

	const output = Buffer.alloc(request.widthPx * request.heightPx * 3);
	let validPixels = 0;
	const hasOverlap = left < right && top < bottom;
	const source = hasOverlap
		? await geo.image.readRasters({ window: [left, top, right, bottom], samples: [0, 1, 2], interleave: true })
		: null;
	const sourceWidth = right - left;
	const sourceHeight = bottom - top;

	// Os lados da moldura são retas quase perfeitas no referencial da cena (poucos km), então basta interpolar
	const [northWest, northEast, southWest, southEast] = corners as [
		[number, number],
		[number, number],
		[number, number],
		[number, number],
	];
	for (let y = 0; y < request.heightPx; y++) {
		const down = (y + 0.5) / request.heightPx;
		for (let x = 0; x < request.widthPx; x++) {
			const across = (x + 0.5) / request.widthPx;
			const column = Math.floor(
				interpolate(interpolate(northWest[0], northEast[0], across), interpolate(southWest[0], southEast[0], across), down),
			);
			const row = Math.floor(
				interpolate(interpolate(northWest[1], northEast[1], across), interpolate(southWest[1], southEast[1], across), down),
			);

			const sourceX = column - left;
			const sourceY = row - top;
			const inside = sourceX >= 0 && sourceX < sourceWidth && sourceY >= 0 && sourceY < sourceHeight;
			const from = (sourceY * sourceWidth + sourceX) * 3;
			const red = inside && source ? Number(source[from]) : 0;
			const green = inside && source ? Number(source[from + 1]) : 0;
			const blue = inside && source ? Number(source[from + 2]) : 0;

			const to = (y * request.widthPx + x) * 3;
			// Preto puro é o "sem dado" do mosaico
			if (red === 0 && green === 0 && blue === 0) {
				output.set(NO_DATA_RGB, to);
			} else {
				output.set([red, green, blue], to);
				validPixels++;
			}
		}
	}

	// A nuvem do quadro é medida nos valores originais, antes do contraste
	const cloudPct = estimateCloudPct(output);
	const lowContrast = !stretchContrast(output);
	const png = await sharp(output, { raw: { width: request.widthPx, height: request.heightPx, channels: 3 } })
		.png()
		.toBuffer();
	return { png, validPct: (validPixels / (request.widthPx * request.heightPx)) * 100, cloudPct, lowContrast };
}
