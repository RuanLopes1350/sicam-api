// Passo 2: imagens avulsas do pacote (cena limpa, máscara da AOI, marcações do NDVI e alta resolução).
// Todas usam a mesma moldura, por isso cada PNG acompanha um world file (.pgw) igual.
import { env } from '../../config/env.js';
import { createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import {
	buildSceneFrame,
	buildWorldFile,
	EXPORT_MIN_LONG_SIDE_PX,
	type FeatureForImage,
	renderAoiMaskScenePng,
	renderCleanScenePng,
	renderNdviMarkingsScenePng,
	renderNdviMarkingsTransparentPng,
	type SceneFrame,
} from '../../utils/geo/cartography/seriesImages.js';
import type { CartographyRunBundle } from '../../repository/cartographyRepository.js';
import type { SceneDecisions } from '../cbersImageService.js';
import { buildHighResImages } from '../seriesHighResImages.js';
import { sceneDateOfYear } from '../seriesPackageFormat.js';
import type { FileCollector } from './packageFiles.js';
import type { Bbox, LoadedSeries, Rings } from './packageTypes.js';
import { sharpImageJpeg, type SharpYearImage, unionBbox } from './sharpImages.js';

export type FocusMode = 'aoi' | 'contexto';

export interface SceneImageSet {
	frame: SceneFrame;
	// Extensão do raster (grade canônica), em UTM
	gridBbox: Bbox;
	aoiRings: Rings;
	damageRings: Rings | undefined;
	worldFile: string;
	cleanByYear: Map<number, Buffer>;
	// Imagem nítida (CBERS de 2 m) de cada ano que a tem; preenchida por addHighResolutionImages
	sharpByYear: Map<number, SharpYearImage>;
	// Verdadeiro quando se espera imagem nítida: ano sem ela aparece com a de 10 m, com aviso de baixa resolução.
	// Falso quando a alta resolução foi desligada de propósito.
	requireSharp: boolean;
}

// Foco no lote (AOI + margem) ou, no modo "contexto", o raster inteiro
export function focusBoundsFor(first: CartographyRunBundle, focus: FocusMode): Bbox | null {
	return focus === 'aoi' ? first.aoiBoundsUtm : null;
}

// Moldura comum das imagens avulsas. O aquecimento do cache usa esta mesma conta para pedir ao INPE exatamente o recorte
// que o pacote vai pedir depois.
export async function computeSceneFrame(
	data: LoadedSeries,
	settings: { upscale: number; focus: FocusMode },
): Promise<{ frame: SceneFrame; gridBbox: Bbox }> {
	const { first, years, rasterByYear } = data;
	const grid = createCanonicalGrid(first.aoiGeoJson, first.utmSrid);
	const gridBbox: Bbox = [grid.e0, grid.n0, grid.e1, grid.n1];
	const frame = await buildSceneFrame(
		rasterByYear.get(years[0]!)!,
		gridBbox,
		first.utmSrid,
		settings.upscale,
		focusBoundsFor(first, settings.focus),
		0.25,
		150,
		settings.upscale > 1 ? EXPORT_MIN_LONG_SIDE_PX : 0,
	);
	return { frame, gridBbox };
}

// Moldura comum, cena limpa e máscara da AOI de cada ano
export async function renderSceneImages(
	data: LoadedSeries,
	settings: { upscale: number; focus: FocusMode },
	files: FileCollector,
): Promise<SceneImageSet> {
	const { first, years, rasterByYear } = data;
	const { frame, gridBbox } = await computeSceneFrame(data, settings);
	const aoiRings = first.aoiGeoJson.coordinates as Rings;
	const damageRings = first.damage?.geoJson.coordinates.flat() as Rings | undefined;
	const worldFile = buildWorldFile(frame);

	const cleanByYear = new Map<number, Buffer>();
	for (const year of years) {
		const clean = await renderCleanScenePng(rasterByYear.get(year)!, frame);
		cleanByYear.set(year, clean);
		const base = `anos/${year}/${year}`;
		files.addPngWithWorldFile(`${base}_cena_limpa.png`, clean, worldFile);
		files.addPngWithWorldFile(`${base}_mascara_aoi.png`, await renderAoiMaskScenePng(clean, aoiRings, frame), worldFile);
	}
	return { frame, gridBbox, aoiRings, damageRings, worldFile, cleanByYear, sharpByYear: new Map(), requireSharp: false };
}

// Imagens de alta resolução (CBERS-4A ou Wayback), uma por ano, na mesma moldura
export async function addHighResolutionImages(
	data: LoadedSeries,
	images: SceneImageSet,
	files: FileCollector,
	useHighRes: boolean,
	// Moldura das pranchas de verificação: a imagem de 2 m é baixada uma vez cobrindo esta e a das imagens avulsas
	sheetMapBboxUtm: Bbox,
	onYear?: (year: number, position: number, total: number) => Promise<void>,
	decisions?: SceneDecisions,
) {
	const { first, years, epochs } = data;
	const highRes = await buildHighResImages({
		years: useHighRes ? years : [],
		dateOfYear: (year) => sceneDateOfYear(epochs, year),
		frame: images.frame,
		fetchBboxUtm: unionBbox(images.frame.bboxUtm, sheetMapBboxUtm),
		utmSrid: first.utmSrid,
		aoiRings: images.aoiRings,
		aoiCenterLonLat: first.aoiCenterLonLat,
		useWayback: useHighRes && env.ENABLE_WAYBACK_HIRES,
		decisions,
		onYear,
	});
	for (const file of highRes.files) {
		files.add(file.path, file.buffer, file.mimeType);
	}
	for (const [year, image] of highRes.images) {
		images.sharpByYear.set(year, image);
	}
	images.requireSharp = useHighRes && env.ENABLE_CBERS_IMAGERY;
	return highRes;
}

// Marcações do NDVI de cada comparação: uma sobre a imagem de 2 m do ano final (sem ela, sobre a cena de 10 m do
// cálculo) e outra transparente
export async function addComparisonMarkings(data: LoadedSeries, images: SceneImageSet, files: FileCollector): Promise<void> {
	for (const comparison of data.comparisons) {
		const features: FeatureForImage[] = comparison.bundle.activeFeatures.map((feature) => ({
			featureClass: feature.featureClass,
			geomRings4674: feature.geomGeoJson.coordinates as Rings,
		}));
		const { from, to } = comparison;
		const base = `comparacoes/${from.year}-${to.year}/${from.year}-${to.year}`;
		const sharpImage = images.sharpByYear.get(to.year);
		const background = sharpImage ? await sharpImageJpeg(sharpImage, images.frame) : null;
		// A imagem de 2 m pode ter mais pixels que a moldura (quando se pede o pixel nativo): o desenho e o world file a seguem
		const frame = background ? { ...images.frame, widthPx: background.widthPx, heightPx: background.heightPx } : images.frame;
		const withBackground = await renderNdviMarkingsScenePng(background?.jpeg ?? images.cleanByYear.get(to.year)!, images.aoiRings, features, frame);
		files.addPngWithWorldFile(`${base}_marcacoes_ndvi.png`, withBackground, buildWorldFile(frame));
		const transparent = await renderNdviMarkingsTransparentPng(features, images.frame);
		files.addPngWithWorldFile(`${base}_marcacoes_ndvi_transparente.png`, transparent, images.worldFile);
	}
}
