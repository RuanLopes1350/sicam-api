// Passo 4b: pranchas de resumo, de cada ano e de cada comparação.
import sharp from 'sharp';
import { renderMapPanelSvg } from '../../utils/geo/cartography/utmGridSvg.js';
import { composePrintFramePngDataUri } from '../../utils/geo/cartography/rasterFrameComposer.js';
import type { LockedCartographicFrame } from '../../utils/geo/cartography/scaleAndLayout.js';
import { summarizeAutomaticAreas } from '../../utils/geo/cartography/automaticAreaSummary.js';
import { countFeaturesNotReviewed } from '../../utils/geo/cartography/areaStatements.js';
import { buildComparisonSheet, buildSummarySheet, buildYearSheet, type SheetCommon } from '../../utils/geo/cartography/seriesPlates.js';
import {
	epochDateLabel,
	isoDayOrDash,
	numberOrNull,
	roleLabelOrNull,
	ROLE_LABEL,
	sensorLabel,
	STRATEGY_LABEL,
} from '../seriesPackageFormat.js';
import type { CartographyRunBundle } from '../../repository/cartographyRepository.js';
import type { LoadedSeries, Sheet } from './packageTypes.js';
import type { SceneImageSet } from './sceneImages.js';

// Quadro de áreas automáticas (as da máquina, antes de qualquer ajuste do analista), usado no resumo e na carta principal
export function buildAutomaticAreas(data: LoadedSeries) {
	const { series, epochByYear, years, first, comparisons } = data;
	const referenceYear = years[years.length - 1]!;
	return summarizeAutomaticAreas({
		unreviewedCount: countFeaturesNotReviewed(comparisons.flatMap((comparison) => comparison.bundle.activeFeatures)),
		plan: series.planSummary,
		referenceDate: epochDateLabel(epochByYear.get(referenceYear)?.acquiredAt, referenceYear),
		lotAreaHa: first.aoiAreaHa,
		dateOfYear: (year) => epochDateLabel(epochByYear.get(year)?.acquiredAt, year),
		comparisons: comparisons.map((comparison) => ({
			fromYear: comparison.from.year,
			toYear: comparison.to.year,
			fromDate: epochDateLabel(comparison.from.acquiredAt, comparison.from.year),
			toDate: epochDateLabel(comparison.to.acquiredAt, comparison.to.year),
			deforestationHa: numberOrNull(comparison.run.deforestationHa),
		})),
	});
}

// Resumo da série (não vira PNG avulso)
export function buildSummarySheetEntry(
	data: LoadedSeries,
	common: SheetCommon,
	automaticAreas: ReturnType<typeof buildAutomaticAreas>,
	outcomeLabel: string,
	imageNotes: readonly string[],
): Sheet {
	const { series, epochs, comparisons } = data;
	const plan = series.planSummary;
	const selectedEpochs = epochs.filter((epoch) => epoch.status === 'selected').sort((a, b) => b.year - a.year);
	const html = buildSummarySheet(common, {
		status: series.status,
		strategy: STRATEGY_LABEL[series.strategy],
		referenceYear: series.referenceYear,
		presetName: series.presetName,
		engineVersion: series.engineVersion,
		planNotes: plan?.notes ?? [],
		planOutcomeLabel: outcomeLabel,
		epochs: selectedEpochs.map((epoch) => ({
			year: epoch.year,
			role: roleLabelOrNull(epoch.role, ROLE_LABEL) ?? '-',
			acquiredAt: isoDayOrDash(epoch.acquiredAt),
			sensor: epoch.provider === 'inpe_bdc' ? 'Sentinel-2 (INPE)' : 'Sentinel-2 (AWS)',
			forestCoverPct: numberOrNull(epoch.forestCoverPct),
			inClearedPct: numberOrNull(epoch.forestInClearedPct),
		})),
		comparisons: comparisons.map((comparison) => ({
			label: `${comparison.from.year} → ${comparison.to.year}`,
			deforestationHa: numberOrNull(comparison.run.deforestationHa),
			degradationHa: numberOrNull(comparison.run.degradationHa),
			regrowthHa: numberOrNull(comparison.run.regrowthHa),
		})),
		anchor: plan?.anchor ?? null,
		automaticAreas,
		imageNotes,
	});
	return { html, pngPath: null };
}

// Mapa da prancha de verificação: foto do ano com a grade UTM, a AOI e as feições em vetor.
// A foto vai em JPEG (qualidade 93), que é a parte pesada do PDF.
// A foto do ano (recorte na moldura da prancha, em JPEG) é a parte cara e não depende das feições:
// a prancha do ano e a da comparação que termina nele usam a mesma. Fica guardada por conjunto de imagens.
const photoCache = new WeakMap<SceneImageSet, Map<number, Promise<string>>>();

function verificationPhotoDataUri(data: LoadedSeries, images: SceneImageSet, lockedFrame: LockedCartographicFrame, year: number): Promise<string> {
	let byYear = photoCache.get(images);
	if (!byYear) {
		byYear = new Map();
		photoCache.set(images, byYear);
	}
	let photo = byYear.get(year);
	if (!photo) {
		photo = renderVerificationPhoto(data, images, lockedFrame, year);
		byYear.set(year, photo);
	}
	return photo;
}

async function renderVerificationPhoto(data: LoadedSeries, images: SceneImageSet, lockedFrame: LockedCartographicFrame, year: number): Promise<string> {
	// Prefere a imagem de 2 m; sem ela, a cena Sentinel-2 da análise
	const sharpImage = images.sharpByYear.get(year);
	const pngDataUri = await composePrintFramePngDataUri({
		sourcePngBuffer: sharpImage ? sharpImage.png : data.rasterByYear.get(year)!,
		gridBboxUtm: sharpImage ? sharpImage.bboxUtm : images.gridBbox,
		mapBboxUtm: lockedFrame.mapBboxUtm,
		targetWidthPx: lockedFrame.layout.mapInnerWidthPx,
		targetHeightPx: lockedFrame.layout.mapInnerHeightPx,
		// O PNG é decodificado logo abaixo para virar JPEG: comprimir mais só gasta tempo
		compressionLevel: 1,
	});
	const png = Buffer.from(pngDataUri.slice(pngDataUri.indexOf(',') + 1), 'base64');
	const jpg = await sharp(png).flatten({ background: '#F1F5F9' }).jpeg({ quality: 93, mozjpeg: true }).toBuffer();
	return `data:image/jpeg;base64,${jpg.toString('base64')}`;
}

async function renderVerificationPanel(
	data: LoadedSeries,
	images: SceneImageSet,
	lockedFrame: LockedCartographicFrame,
	year: number,
	features: CartographyRunBundle['activeFeatures'],
): Promise<string> {
	const { first } = data;
	return renderMapPanelSvg({
		panelKey: 't1',
		frame: lockedFrame,
		utmSrid: first.utmSrid,
		rgbDataUri: await verificationPhotoDataUri(data, images, lockedFrame, year),
		aoiGeoJson: first.aoiGeoJson,
		features,
		damageGeoJson: first.damage?.geoJson,
		referencePoint: first.referencePoint?.lonLat,
	});
}

// Imagem de 2 m mostrada no mapa do ano, ou undefined quando o mapa usa a própria cena do cálculo
function shownImageOf(images: SceneImageSet, year: number) {
	const sharpImage = images.sharpByYear.get(year);
	return sharpImage ? { sensor: sharpImage.sensor, acquiredAt: sharpImage.acquiredAt } : undefined;
}

// Uma prancha de verificação por ano e uma por comparação
export async function buildVerificationSheets(
	data: LoadedSeries,
	images: SceneImageSet,
	common: SheetCommon,
	lockedFrame: LockedCartographicFrame,
): Promise<Sheet[]> {
	const sheets: Sheet[] = [];
	// Com imagem de 2 m exigida, ano sem ela não tem prancha (a Sentinel-2 ampliada sairia borrada)
	const hasImage = (year: number) => !images.requireSharp || images.sharpByYear.has(year);
	// As fotos de todos os anos são preparadas ao mesmo tempo (o sharp usa vários núcleos); as pranchas depois só montam o texto
	await Promise.all(data.years.filter(hasImage).map((year) => verificationPhotoDataUri(data, images, lockedFrame, year)));
	for (const year of data.years.filter(hasImage)) {
		const epoch = data.epochByYear.get(year);
		const html = buildYearSheet(
			common,
			{
				year,
				sensor: sensorLabel(epoch?.provider ?? null),
				acquiredAt: isoDayOrDash(epoch?.acquiredAt),
				cloudPct: numberOrNull(epoch?.aoiCloudPct),
				forestCoverPct: numberOrNull(epoch?.forestCoverPct),
				role: roleLabelOrNull(epoch?.role, ROLE_LABEL),
				shownImage: shownImageOf(images, year),
			},
			await renderVerificationPanel(data, images, lockedFrame, year, []),
		);
		sheets.push({ html, pngPath: `anos/${year}/${year}_verificacao.png` });
	}
	for (const { run, bundle, from, to } of data.comparisons.filter((comparison) => hasImage(comparison.to.year))) {
		const html = buildComparisonSheet(
			common,
			{
				fromYear: from.year,
				toYear: to.year,
				fromDate: isoDayOrDash(from.acquiredAt),
				toDate: isoDayOrDash(to.acquiredAt),
				deforestationHa: numberOrNull(run.deforestationHa),
				degradationHa: numberOrNull(run.degradationHa),
				regrowthHa: numberOrNull(run.regrowthHa),
				cloudMaskedHa: numberOrNull(run.cloudMaskedHa),
				featureClasses: [...new Set(bundle.activeFeatures.map((feature) => feature.featureClass))],
			},
			await renderVerificationPanel(data, images, lockedFrame, to.year, bundle.activeFeatures),
		);
		sheets.push({ html, pngPath: `comparacoes/${from.year}-${to.year}/${from.year}-${to.year}_verificacao.png` });
	}
	return sheets;
}
