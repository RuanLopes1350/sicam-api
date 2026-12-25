// Imagens avulsas de alta resolução do pacote da série, uma por ano, todas na mesma moldura.
// Ordem de preferência: CBERS-4A de 2 m (INPE); quando não houver, Esri Wayback.
import sharp from 'sharp';
import { logger } from '../config/loggerConfig.js';
import { CBERS_FUSED_BY_SICAM_LABEL, CBERS_SOURCE_LABEL } from '../utils/geo/cbersClient.js';
import { buildWorldFile, renderAoiMaskScenePng, type SceneFrame, renderNdviMarkingsScenePng } from '../utils/geo/cartography/seriesImages.js';
import { composeWaybackUtmFramePng } from '../utils/geo/cartography/waybackPlateComposer.js';
import { discoverLocalWaybackVintages, type WaybackVintageItem } from '../utils/geo/waybackClient.js';
import cbersImageService, { buildCbersFrameRequest, type CbersImageService, type SceneDecisions } from './cbersImageService.js';
import type { Bbox } from './seriesPackage/packageTypes.js';
import { cropSharpImageToFrame, pixelSizeOf, WAYBACK_SOURCE_LABEL, type SharpYearImage } from './seriesPackage/sharpImages.js';

// Lado maior de até 4096 px (~0,6 m/px numa moldura de 2,5 km)
const MAX_SIDE_PX = 4096;
// Só aceita uma imagem Wayback a até 150 dias da cena usada na análise (mais que isso seria de outro ano)
const MAX_GAP_DAYS = 150;
const DAY_MS = 86_400_000;

export interface PackageFile {
	path: string;
	buffer: Buffer;
	mimeType: string;
}

export interface HighResResult {
	files: PackageFile[];
	items: Array<Record<string, unknown>>;
	notes: string[];
	// Imagem nítida de cada ano (CBERS de 2 m ou, na falta, Wayback), usada no quadro temporal e nas pranchas
	images: Map<number, SharpYearImage>;
	// Cenas em dúvida de nuvem, esperando o analista aprovar ou recusar
	pendingReviews: PendingImageReview[];
	// Anos sem imagem porque uma consulta falhou (diferente de não existir imagem)
	failedYears: number[];
}

export interface PendingImageReview {
	year: number;
	sceneId: string;
	acquiredAt: string;
	cloudPct: number;
	thumbnailPng: Buffer;
}

export interface HighResInput {
	years: number[];
	// Data da cena usada na análise em cada ano (aaaa-mm-dd)
	dateOfYear: (year: number) => string;
	frame: SceneFrame;
	// Moldura baixada do INPE: cobre a das imagens avulsas e a da prancha; sem ela, vale a das imagens avulsas
	fetchBboxUtm?: Bbox;
	utmSrid: number;
	aoiRings: ReadonlyArray<ReadonlyArray<[number, number]>>;
	aoiCenterLonLat: [number, number];
	useWayback: boolean;
	// Respostas do analista sobre as cenas em dúvida
	decisions?: SceneDecisions;
	// Avisa que a imagem de um ano começou a ser buscada (posição a partir de 1), para mostrar o andamento
	onYear?: (year: number, position: number, total: number) => Promise<void>;
}

export interface HighResDependencies {
	cbers: CbersImageService;
	discoverWayback: typeof discoverLocalWaybackVintages;
	composeWayback: typeof composeWaybackUtmFramePng;
}

const DEFAULT_DEPENDENCIES: HighResDependencies = {
	cbers: cbersImageService,
	discoverWayback: discoverLocalWaybackVintages,
	composeWayback: composeWaybackUtmFramePng,
};

// JPEG q92: fotografia de satélite em PNG passaria de 25 MB por ano sem ganho de nitidez.
// Sem mozjpeg: ele deixa o arquivo uns 20% menor, mas leva seis vezes mais tempo.
function toJpeg(png: Buffer): Promise<Buffer> {
	return sharp(png).jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer();
}

// Imagem, imagem com a máscara da AOI e os arquivos de georreferenciamento (.jgw) das duas
async function buildYearFiles(year: number, png: Buffer, frame: SceneFrame, aoiRings: HighResInput['aoiRings']) {
	const base = `anos/${year}/${year}_alta_resolucao`;
	const worldFile = Buffer.from(buildWorldFile(frame));
	// As duas imagens são codificadas ao mesmo tempo (o sharp usa vários núcleos)
	const [clean, masked] = await Promise.all([toJpeg(png), renderAoiMaskScenePng(png, aoiRings, frame, 1).then(toJpeg)]);

	const files: PackageFile[] = [
		{ path: `${base}.jpg`, buffer: clean, mimeType: 'image/jpeg' },
		{ path: `${base}.jgw`, buffer: worldFile, mimeType: 'text/plain' },
		{ path: `${base}_mascara_aoi.jpg`, buffer: masked, mimeType: 'image/jpeg' },
		{ path: `${base}_mascara_aoi.jgw`, buffer: worldFile, mimeType: 'text/plain' },
	];
	return { mainFile: `${base}.jpg`, files, yearJpeg: { jpeg: clean, widthPx: frame.widthPx, heightPx: frame.heightPx } };
}

// Tamanho do pixel no arquivo entregue (menor que o da foto quando ela foi ampliada)
function filePixelSizeM(frame: SceneFrame): number {
	return Number(((frame.bboxUtm[2] - frame.bboxUtm[0]) / frame.widthPx).toFixed(3));
}

// Miniatura do lote, sem escurecer o entorno, para o analista julgar a nuvem. Amplia antes de desenhar o contorno.
async function buildReviewThumbnail(png: Buffer, frame: SceneFrame, aoiRings: HighResInput['aoiRings']): Promise<Buffer> {
	const { data, info } = await sharp(png).resize({ width: 480, height: 480, fit: 'inside' }).png().toBuffer({ resolveWithObject: true });
	return renderNdviMarkingsScenePng(data, aoiRings, [], { ...frame, widthPx: info.width, heightPx: info.height });
}

// Só baixa (e guarda no cache) a imagem de 2 m de cada ano, sem montar arquivo nenhum. É o aquecimento do cache: quando
// o pacote for gerado, os recortes já estão guardados. Devolve quantos anos tinham imagem. Falha de um ano não para os outros.
export async function prefetchCbersImages(
	input: Pick<HighResInput, 'years' | 'dateOfYear' | 'utmSrid'> & Partial<Pick<HighResInput, 'aoiRings'>> & { fetchBboxUtm: Bbox },
	deps: Pick<HighResDependencies, 'cbers'> = DEFAULT_DEPENDENCIES,
): Promise<number> {
	const request = buildCbersFrameRequest(input.utmSrid, input.fetchBboxUtm);
	let found = 0;
	for (const year of input.years) {
		try {
			const image = await deps.cbers.findImage({ choice: 'auto', request, targetDate: input.dateOfYear(year), lotRings: input.aoiRings });
			if (image) {
				found++;
			}
		} catch (error) {
			logger.warn({ err: error, year }, 'Aquecimento da imagem de 2 m falhou para um ano; o pacote tenta de novo.');
		}
	}
	return found;
}

async function addFromCbers(year: number, input: HighResInput, deps: HighResDependencies, result: HighResResult): Promise<boolean> {
	const fetchBbox = input.fetchBboxUtm ?? input.frame.bboxUtm;
	const request = buildCbersFrameRequest(input.utmSrid, fetchBbox);
	const image = await deps.cbers.findImage({ choice: 'auto', request, targetDate: input.dateOfYear(year), lotRings: input.aoiRings, decisions: input.decisions });
	if (!image) {
		return false;
	}

	const source = image.fusedBySicam ? CBERS_FUSED_BY_SICAM_LABEL : CBERS_SOURCE_LABEL;
	const sharpImage: SharpYearImage = {
		png: image.png,
		bboxUtm: fetchBbox,
		widthPx: image.widthPx,
		heightPx: image.heightPx,
		sensor: source,
		acquiredAt: image.acquiredAt,
		sceneId: image.sceneId,
		cloudPct: image.cloudPct,
	};
	result.images.set(year, sharpImage);

	// Os arquivos avulsos cobrem só a moldura das imagens avulsas
	const cropped = await cropSharpImageToFrame(sharpImage, input.frame);
	const frame = { ...input.frame, widthPx: cropped.widthPx, heightPx: cropped.heightPx };
	if (image.needsReview) {
		result.pendingReviews.push({
			year,
			sceneId: image.sceneId,
			acquiredAt: image.acquiredAt,
			cloudPct: Number(image.lotCloudPct!.toFixed(1)),
			thumbnailPng: await buildReviewThumbnail(cropped.png, frame, input.aoiRings),
		});
	}
	const { mainFile, files, yearJpeg } = await buildYearFiles(year, cropped.png, frame, input.aoiRings);
	sharpImage.yearJpeg = yearJpeg;
	result.files.push(...files);
	result.items.push({
		year,
		file: mainFile,
		source,
		sceneId: image.sceneId,
		acquiredAt: image.acquiredAt,
		widthPx: cropped.widthPx,
		heightPx: cropped.heightPx,
		pixelSizeM: filePixelSizeM(frame),
		// Resolução da foto: a ampliação não cria detalhe, e quem recebe o pacote precisa saber
		nativePixelSizeM: Number(pixelSizeOf(sharpImage).toFixed(3)),
		cloudPctEstimate: Number(image.cloudPct.toFixed(1)),
		fusedBySicam: image.fusedBySicam,
	});
	return true;
}

function vintageTime(vintage: WaybackVintageItem): number {
	const effective = Date.parse(vintage.effectiveDate);
	return Number.isFinite(effective) ? effective : Date.parse(vintage.releaseDate);
}

// Data da foto da safra (não a da publicação): a da captura, senão a efetiva, senão a de lançamento
function vintagePhotoDate(vintage: WaybackVintageItem): string {
	const valid = [vintage.captureDate, vintage.effectiveDate, vintage.releaseDate].find((date) => date && Number.isFinite(Date.parse(date)));
	return (valid as string).slice(0, 10);
}

function closestVintage(vintages: readonly WaybackVintageItem[], targetMs: number) {
	let best: WaybackVintageItem | null = null;
	let gapMs = Number.POSITIVE_INFINITY;
	for (const vintage of vintages) {
		const gap = Math.abs(vintageTime(vintage) - targetMs);
		if (gap < gapMs) {
			best = vintage;
			gapMs = gap;
		}
	}
	return best && gapMs <= MAX_GAP_DAYS * DAY_MS ? { vintage: best, gapMs } : null;
}

async function addFromWayback(
	year: number,
	vintages: readonly WaybackVintageItem[],
	input: HighResInput,
	deps: HighResDependencies,
	result: HighResResult,
): Promise<void> {
	const match = closestVintage(vintages, Date.parse(input.dateOfYear(year)));
	if (!match) {
		result.notes.push(`${year}: sem imagem de alta resolução com data próxima (menos de ${MAX_GAP_DAYS} dias).`);
		return;
	}

	// Como o CBERS, baixa uma vez a moldura que cobre as imagens avulsas e a prancha; cada uso recorta a sua parte
	const fetchBbox = input.fetchBboxUtm ?? input.frame.bboxUtm;
	const [west, south, east, north] = fetchBbox;
	const longSideM = Math.max(east - west, north - south);
	const pixelSizeM = Math.max(0.3, longSideM / MAX_SIDE_PX);
	const widthPx = Math.max(64, Math.round((east - west) / pixelSizeM));
	const heightPx = Math.max(64, Math.round((north - south) / pixelSizeM));

	// Se o zoom 18 não vier completo, tenta o 17
	let composed: { buffer: Buffer; zoom: number } | null = null;
	for (const zoom of [18, 17]) {
		try {
			composed = await deps.composeWayback({
				releaseNum: match.vintage.releaseNum,
				maxZoom: zoom,
				maxTiles: 900,
				utmSrid: input.utmSrid,
				mapBboxUtm: fetchBbox,
				targetWidthPx: widthPx,
				targetHeightPx: heightPx,
			});
			break;
		} catch (error) {
			logger.warn({ err: error, year, zoom }, 'Falha ao baixar tiles do Wayback.');
		}
	}
	if (!composed) {
		result.notes.push(`${year}: falha ao baixar os tiles de alta resolução.`);
		result.failedYears.push(year);
		return;
	}

	const captureDate = vintagePhotoDate(match.vintage);
	const sharpImage: SharpYearImage = {
		png: composed.buffer,
		bboxUtm: fetchBbox,
		widthPx,
		heightPx,
		sensor: WAYBACK_SOURCE_LABEL,
		acquiredAt: captureDate,
		sceneId: `wayback-${match.vintage.releaseNum}`,
		cloudPct: 0,
	};
	result.images.set(year, sharpImage);

	const cropped = await cropSharpImageToFrame(sharpImage, input.frame);
	const frame = { ...input.frame, widthPx: cropped.widthPx, heightPx: cropped.heightPx };
	const { mainFile, files, yearJpeg } = await buildYearFiles(year, cropped.png, frame, input.aoiRings);
	sharpImage.yearJpeg = yearJpeg;
	result.files.push(...files);
	result.items.push({
		year,
		file: mainFile,
		source: 'Esri Wayback (World Imagery)',
		widthPx: cropped.widthPx,
		heightPx: cropped.heightPx,
		pixelSizeM: filePixelSizeM(frame),
		tileZoom: composed.zoom,
		wayback: {
			releaseNum: match.vintage.releaseNum,
			captureDate: match.vintage.captureDate,
			effectiveDate: match.vintage.effectiveDate,
			sourceResolutionM: match.vintage.resolutionM,
			provider: match.vintage.providerLabel,
		},
		gapDaysToSentinel: Math.round(match.gapMs / DAY_MS),
	});
	result.notes.push(
		`${year}: sem imagem CBERS de 2 m limpa sobre o lote (o satélite não cobria o período ou a cena tinha nuvem); usada a imagem do Esri Wayback (${match.vintage.providerLabel}, fonte de ${match.vintage.resolutionM} m, foto de ${captureDate}).`,
	);
}

export async function buildHighResImages(
	input: HighResInput,
	deps: HighResDependencies = DEFAULT_DEPENDENCIES,
): Promise<HighResResult> {
	const result: HighResResult = { files: [], items: [], notes: [], images: new Map(), pendingReviews: [], failedYears: [] };
	// O catálogo do Wayback só é consultado se algum ano ficar sem CBERS
	let vintages: readonly WaybackVintageItem[] | null = null;
	let waybackDown = false;
	let waybackIncomplete = false;

	for (const [index, year] of input.years.entries()) {
		await input.onYear?.(year, index + 1, input.years.length);
		const started = Date.now();
		const found = await addFromCbers(year, input, deps, result);
		logger.info({ year, found, ms: Date.now() - started }, 'Imagem de 2 m do ano buscada.');
		if (found) {
			continue;
		}
		if (!input.useWayback || waybackDown) {
			if (waybackDown) {
				result.failedYears.push(year);
			}
			result.notes.push(`${year}: sem imagem CBERS de 2 m limpa sobre o lote e o Wayback ${waybackDown ? 'está fora do ar' : 'está desligado'}.`);
			continue;
		}
		try {
			if (!vintages) {
				const [lon, lat] = input.aoiCenterLonLat;
				const discovery = await deps.discoverWayback({ lon, lat });
				vintages = discovery.vintages;
				waybackIncomplete = discovery.incomplete === true;
			}
			await addFromWayback(year, vintages, input, deps, result);
			if (waybackIncomplete && !result.images.has(year)) {
				if (!result.failedYears.includes(year)) {
					result.failedYears.push(year);
				}
				result.notes.push(`${year}: a consulta das datas do Wayback falhou para algumas fotos; gere o pacote de novo.`);
			}
		} catch (error) {
			result.notes.push(`${year}: sem imagem CBERS de 2 m limpa sobre o lote e o catálogo Wayback está fora do ar.`);
			result.failedYears.push(year);
			logger.warn({ err: error }, 'Alta resolução Wayback indisponível na exportação da série.');
			// Os próximos anos ainda procuram o CBERS; só o Wayback deixa de ser tentado
			waybackDown = true;
		}
	}
	return result;
}
