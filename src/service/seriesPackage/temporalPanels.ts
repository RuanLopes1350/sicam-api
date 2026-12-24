// Passo 3: quadro temporal. Um painel por ano da série e um por âncora Landsat (1998 e 2008), todos na mesma moldura.
import { logger } from '../../config/loggerConfig.js';
import type { SeriesAnchorSummary } from '../../config/db/schema/series.js';
import { storageRepository } from '../../repository/storageRepository.js';
import { toBrazilianDate } from '../../utils/geo/cartography/areaStatements.js';
import { formatAreaPtBr } from '../../utils/geo/cartography/scaleAndLayout.js';
import {
	buildSceneFrame,
	buildWorldFile,
	EXPORT_MIN_LONG_SIDE_PX,
	renderAoiMaskScenePng,
	renderCleanScenePng,
	type SceneFrame,
} from '../../utils/geo/cartography/seriesImages.js';
import { renderTemporalPanelSvg } from '../../utils/geo/cartography/seriesTemporalPanel.js';
import { epochDateLabel, anchorPanelTitle, numberOrNull, sensorLabel, sha256, toJpegBuffer, toJpegDataUri } from '../seriesPackageFormat.js';
import type { FileCollector } from './packageFiles.js';
import type { LoadedSeries } from './packageTypes.js';
import { focusBoundsFor, type FocusMode, type SceneImageSet } from './sceneImages.js';
import { cropSharpImage } from './sharpImages.js';

export interface TemporalPanels {
	// Moldura dos painéis (a das imagens avulsas, ou uma de 2x quando aquela é nativa)
	panelFrame: SceneFrame;
	// Painéis prontos (SVG), em ordem: âncoras primeiro, depois os anos
	items: Array<{ year: number; svg: string }>;
	// Miniatura JPEG de cada ano, reaproveitada no mapa principal
	jpgByYear: Map<number, Buffer>;
}

// Painel de uma âncora Landsat. Falha (cena ausente, hash divergente) omite só esse painel.
async function buildAnchorPanel(
	anchor: SeriesAnchorSummary,
	data: LoadedSeries,
	images: SceneImageSet,
	panelFrame: SceneFrame,
	focus: FocusMode,
	files: FileCollector,
): Promise<{ year: number; svg: string }> {
	const { first } = data;
	const object = await storageRepository.getPrivateObjectBytes(anchor.rgbStorageKey!);
	if (anchor.rgbSha256 && sha256(object.buffer) !== anchor.rgbSha256) {
		throw new Error('Divergência de integridade na cena da âncora.');
	}
	const factor = Math.max(1, Math.round(panelFrame.widthPx / Math.max(1, panelFrame.crop.width)));
	const anchorFrame = await buildSceneFrame(object.buffer, images.gridBbox, first.utmSrid, factor, focusBoundsFor(first, focus));
	const clean = await renderCleanScenePng(object.buffer, anchorFrame);
	const base = `anos/${anchor.year}/${anchor.year}`;
	const worldFile = buildWorldFile(anchorFrame);
	files.addPngWithWorldFile(`${base}_cena_limpa.png`, clean, worldFile);
	files.addPngWithWorldFile(`${base}_mascara_aoi.png`, await renderAoiMaskScenePng(clean, images.aoiRings, anchorFrame), worldFile);
	return {
		year: anchor.year,
		svg: renderTemporalPanelSvg({
			jpegDataUri: await toJpegDataUri(clean),
			widthPx: anchorFrame.widthPx,
			heightPx: anchorFrame.heightPx,
			bboxUtm: anchorFrame.bboxUtm,
			utmSrid: first.utmSrid,
			aoiRings4674: images.aoiRings,
			damageRings4674: images.damageRings,
			label: `${anchor.sensor.replace(/^landsat-?/i, 'Landsat ')} 30 m · ${toBrazilianDate(anchor.acquiredAt)}`,
			subLabel: `${anchorPanelTitle(anchor.year)} · ${formatAreaPtBr(anchor.forestCoverPct, 0)}% mata`,
			nameForClip: `t${anchor.year}`,
		}),
	};
}

export async function buildTemporalPanels(
	data: LoadedSeries,
	images: SceneImageSet,
	anchors: readonly SeriesAnchorSummary[],
	focus: FocusMode,
	files: FileCollector,
): Promise<TemporalPanels> {
	const { first, years, rasterByYear, epochByYear } = data;
	const { frame, aoiRings, damageRings, cleanByYear } = images;
	const panelFrame =
		frame.upscale >= 2
			? frame
			: await buildSceneFrame(rasterByYear.get(years[0]!)!, images.gridBbox, first.utmSrid, 2, focusBoundsFor(first, focus), 0.25, 150, EXPORT_MIN_LONG_SIDE_PX);
	const items: TemporalPanels['items'] = [];
	const jpgByYear = new Map<number, Buffer>();

	// Séries antigas não guardaram a miniatura da âncora: seguem sem o painel. A âncora é Landsat (30 m), de baixa
	// resolução, mas é a prova visual de como o lote estava: aparece assim mesmo.
	for (const anchor of anchors.filter((item) => item.rgbStorageKey)) {
		try {
			items.push(await buildAnchorPanel(anchor, data, images, panelFrame, focus, files));
		} catch (err) {
			logger.warn({ err, seriesId: data.seriesId, year: anchor.year }, 'Painel da âncora omitido do quadro temporal.');
		}
	}

	for (const year of years) {
		const epoch = epochByYear.get(year);
		const forestCoverPct = numberOrNull(epoch?.forestCoverPct);
		const sharpImage = images.sharpByYear.get(year);
		const analysisDate = epochDateLabel(epoch?.acquiredAt, year);

		// Com imagem de 2 m, o quadro mostra ela; a Sentinel-2 (10 m) só alimenta o cálculo da mata
		let jpg: Buffer;
		let shown = { widthPx: panelFrame.widthPx, heightPx: panelFrame.heightPx };
		let label = `${sensorLabel(epoch?.provider ?? null).split(' ')[0]} · ${analysisDate}`;
		let subLabel = forestCoverPct === null ? undefined : `Mata na AOI ${formatAreaPtBr(forestCoverPct, 0)}%`;
		if (sharpImage) {
			const cropped = await cropSharpImage(sharpImage, panelFrame.bboxUtm);
			jpg = await toJpegBuffer(cropped.png);
			shown = { widthPx: cropped.widthPx, heightPx: cropped.heightPx };
			label = `${sharpImage.sensor.split(' ')[0]} · ${toBrazilianDate(sharpImage.acquiredAt)}`;
			subLabel = forestCoverPct === null ? undefined : `Mata na AOI ${formatAreaPtBr(forestCoverPct, 0)}% (Sentinel-2, ${analysisDate})`;
		} else {
			if (images.requireSharp) {
				label = `${sensorLabel(epoch?.provider ?? null).split(' ')[0]} 10 m · ${analysisDate}`;
				subLabel = forestCoverPct === null ? 'Baixa resolução' : `Baixa resolução · Mata na AOI ${formatAreaPtBr(forestCoverPct, 0)}%`;
			}
			const clean = frame.upscale >= 2 ? cleanByYear.get(year)! : await renderCleanScenePng(rasterByYear.get(year)!, panelFrame);
			jpg = await toJpegBuffer(clean);
		}
		jpgByYear.set(year, jpg);
		items.push({
			year,
			svg: renderTemporalPanelSvg({
				jpegDataUri: `data:image/jpeg;base64,${jpg.toString('base64')}`,
				widthPx: shown.widthPx,
				heightPx: shown.heightPx,
				bboxUtm: panelFrame.bboxUtm,
				utmSrid: first.utmSrid,
				aoiRings4674: aoiRings,
				damageRings4674: damageRings,
				label,
				subLabel,
				nameForClip: `t${year}`,
			}),
		});
	}
	return { panelFrame, items, jpgByYear };
}
