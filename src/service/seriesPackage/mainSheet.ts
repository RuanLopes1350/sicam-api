// Passo 4c: carta principal (1ª folha): mapa da referência, croqui de acesso, mapa do estado, legenda e resultado.
import sharp from 'sharp';
import cartographyRepository from '../../repository/cartographyRepository.js';
import { toBrazilianDate } from '../../utils/geo/cartography/areaStatements.js';
import { accessSketchBboxUtm, renderAccessSketchSvg } from '../../utils/geo/cartography/accessSketch.js';
import { buildMainSheet, type SheetCommon } from '../../utils/geo/cartography/seriesPlates.js';
import { renderTemporalPanelSvg } from '../../utils/geo/cartography/seriesTemporalPanel.js';
import { CBERS_FUSED_BY_SICAM_LABEL, CBERS_SOURCE_LABEL } from '../../utils/geo/cbersClient.js';
import { fetchOsmRoads } from '../../utils/geo/osmRoadsClient.js';
import { projectCoords } from '../../utils/geo/projRegistry.js';
import cbersImageService, { buildCbersFrameRequest, type SceneDecisions } from '../cbersImageService.js';
import { epochDateLabel, sceneDateOfYear, sensorLabel } from '../seriesPackageFormat.js';
import { buildDetectedRings } from './detectedOutline.js';
import type { FileCollector } from './packageFiles.js';
import type { Bbox, LoadedSeries, Sheet } from './packageTypes.js';
import type { SceneImageSet } from './sceneImages.js';
import type { TemporalPanels } from './temporalPanels.js';
import { sharpImageJpeg, type JpegImage, type SharpYearImage } from './sharpImages.js';
import type { buildAutomaticAreas } from './seriesSheets.js';

// Caixa em graus (oeste, sul, leste, norte) de uma caixa UTM
function utmBboxToGeographic(utmSrid: number, bbox: Bbox): Bbox {
	const [lonA, latA] = projectCoords(`EPSG:${utmSrid}`, 'EPSG:4674', bbox[0], bbox[1]);
	const [lonB, latB] = projectCoords(`EPSG:${utmSrid}`, 'EPSG:4674', bbox[2], bbox[3]);
	return [Math.min(lonA, lonB), Math.min(latA, latB), Math.max(lonA, lonB), Math.max(latA, latB)];
}

interface MainImage extends JpegImage {
	acquiredAt: string;
	sensor: string;
}

type MapFrame = { bboxUtm: Bbox; widthPx: number; heightPx: number };

async function cropOf(image: SharpYearImage, frame: MapFrame): Promise<MainImage> {
	const ready = await sharpImageJpeg(image, frame);
	return { ...ready, acquiredAt: image.acquiredAt, sensor: image.sensor };
}

// Quando o ano de referência não tem imagem de 2 m limpa, o mapa usa a imagem de 2 m mais recente da série
// (a data dela aparece na carta). Só se não houver nenhuma é que o chamador cai para a Sentinel-2.
async function latestSharpImage(images: SceneImageSet, frame: MapFrame): Promise<MainImage | null> {
	const latestYear = Math.max(...images.sharpByYear.keys());
	const latest = images.sharpByYear.get(latestYear);
	return latest ? cropOf(latest, frame) : null;
}

// Imagem de fundo do mapa principal. Na escolha automática reaproveita a de 2 m já baixada para o ano de
// referência; com uma cena escolhida pelo analista, busca essa cena.
async function findMainImage(
	requestedChoice: string,
	images: SceneImageSet,
	referenceYear: number,
	frame: MapFrame & { utmSrid: number; targetDate: string },
	decisions?: SceneDecisions,
): Promise<MainImage | null> {
	// Com imagem de 2 m exigida, o fundo "Sentinel-2" (10 m, borrado) não é oferecido: vale a escolha automática
	const choice = requestedChoice === 'sentinel' && images.requireSharp ? 'auto' : requestedChoice;
	const downloaded = choice === 'auto' ? images.sharpByYear.get(referenceYear) : undefined;
	if (downloaded) {
		return cropOf(downloaded, frame);
	}
	const found = await cbersImageService.findImage({
		choice,
		request: buildCbersFrameRequest(frame.utmSrid, frame.bboxUtm),
		targetDate: frame.targetDate,
		lotRings: images.aoiRings,
		// Cena recusada pelo analista não volta como fundo do mapa
		decisions,
	});
	if (!found) {
		return choice === 'sentinel' ? null : latestSharpImage(images, frame);
	}
	const chosen: SharpYearImage = {
		png: found.png,
		bboxUtm: frame.bboxUtm,
		widthPx: found.widthPx,
		heightPx: found.heightPx,
		acquiredAt: found.acquiredAt,
		sensor: found.fusedBySicam ? CBERS_FUSED_BY_SICAM_LABEL : CBERS_SOURCE_LABEL,
		sceneId: found.sceneId,
		cloudPct: found.cloudPct,
	};
	return cropOf(chosen, frame);
}

export async function buildMainSheetEntry(params: {
	data: LoadedSeries;
	images: SceneImageSet;
	panels: TemporalPanels;
	common: SheetCommon;
	automaticAreas: ReturnType<typeof buildAutomaticAreas>;
	outcomeLabel: string;
	mainImageChoice: string;
	imageDecisions?: SceneDecisions;
	files: FileCollector;
}): Promise<Sheet> {
	const { data, images, panels, common, automaticAreas, outcomeLabel, files } = params;
	const { first, years, epochs, epochByYear } = data;
	const { panelFrame } = panels;

	// Croqui de acesso (OpenStreetMap): falha de rede não derruba a exportação
	const sketchBbox = accessSketchBboxUtm(first.aoiBoundsUtm);
	const roads = await fetchOsmRoads(utmBboxToGeographic(first.utmSrid, sketchBbox));
	const boundaries = await cartographyRepository.findMunicipalBoundaryLines(utmBboxToGeographic(first.utmSrid, panelFrame.bboxUtm));
	const sketchInput = { roads, bboxUtm: sketchBbox, utmSrid: first.utmSrid, aoiRings4674: images.aoiRings };
	const sketchPng = await sharp(Buffer.from(renderAccessSketchSvg({ ...sketchInput, widthMm: 180, heightMm: 180 })), { density: 200 })
		.png({ compressionLevel: 6 })
		.toBuffer();
	files.add('croqui_acesso.png', sketchPng);

	// Fundo do mapa principal: CBERS de 2 m quando há cena; senão a Sentinel-2 do ano de referência.
	// Todo ano da série já teve a miniatura guardada ao montar o quadro temporal.
	const referenceYear = years[years.length - 1]!;
	const referenceEpoch = epochByYear.get(referenceYear);
	const cbersImage = await findMainImage(params.mainImageChoice, images, referenceYear, {
		utmSrid: first.utmSrid,
		bboxUtm: panelFrame.bboxUtm,
		widthPx: panelFrame.widthPx,
		heightPx: panelFrame.heightPx,
		targetDate: sceneDateOfYear(epochs, referenceYear),
	}, params.imageDecisions);
	const background = cbersImage
		? {
				jpeg: cbersImage.jpeg,
				widthPx: cbersImage.widthPx,
				heightPx: cbersImage.heightPx,
				sensor: cbersImage.sensor,
				date: toBrazilianDate(cbersImage.acquiredAt),
				subLabel: 'Imagem principal',
			}
		: {
				jpeg: panels.jpgByYear.get(referenceYear)!,
				widthPx: panelFrame.widthPx,
				heightPx: panelFrame.heightPx,
				sensor: sensorLabel(referenceEpoch?.provider ?? null),
				date: epochDateLabel(referenceEpoch?.acquiredAt, referenceYear),
				subLabel: 'Ano de referência',
			};
	const detectedRings = buildDetectedRings(data);
	const mapSvg = renderTemporalPanelSvg({
		jpegDataUri: `data:image/jpeg;base64,${background.jpeg.toString('base64')}`,
		widthPx: background.widthPx,
		heightPx: background.heightPx,
		bboxUtm: panelFrame.bboxUtm,
		utmSrid: first.utmSrid,
		aoiRings4674: images.aoiRings,
		damageRings4674: images.damageRings,
		detectedRings4674: detectedRings,
		label: `${background.sensor.split(' ')[0]} · ${background.date}`,
		subLabel: background.subLabel,
		nameForClip: 'main',
		roads,
		boundaries,
		outlineColor: '#E11D48',
		refPoint: first.referencePoint?.lonLat ?? first.aoiCenterLonLat,
	});
	const html = buildMainSheet(common, {
		mapSvg,
		sketchSvg: renderAccessSketchSvg({ ...sketchInput, widthMm: 76, heightMm: 76 }),
		roadsAvailable: roads !== null,
		referenceLabel: `Imagem do mapa: ${background.sensor}, ${background.date}. Coordenadas geográficas SIRGAS 2000; grade UTM nas folhas por ano.`,
		outcomeLabel,
		automaticAreas,
		detectedOutlineShown: detectedRings !== undefined,
	});
	return { html, pngPath: 'carta_principal.png' };
}
