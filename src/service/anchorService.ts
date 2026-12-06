import sharp from 'sharp';
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import type { AlgorithmParams } from '../config/presets.js';
import type { SeriesAnchorSummary } from '../config/db/schema/series.js';
import {
	classifyAgainstAnchor,
	daysFromCutoff,
	pixelsToHa,
} from '../utils/geo/core/anchorClassification.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../utils/geo/core/canonicalGrid.js';
import { readLandsatForest } from '../utils/geo/core/landsatForest.js';
import { getLandsatSasToken, type LandsatScene, searchLandsatScenes } from '../utils/geo/landsatClient.js';
import type { AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';

// Mínimo da AOI observada (sem nuvem/sombra) na cena Landsat para servir de âncora
export const ANCHOR_MIN_VALID_PCT = 60;
const ANCHOR_MAX_SCENE_ATTEMPTS = 4;
const ANCHOR_MAX_SCENE_CLOUD_PCT = 70;

// `rgbPng`: cena Landsat da âncora em cor verdadeira (grade canônica), para o quadro temporal
export type AnchorMeasurement = SeriesAnchorSummary & { rgbPng?: Buffer };

export type AnchorMeasurer = (params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	bbox: [number, number, number, number];
	anchorYear: number;
	referenceMask: Uint8Array;
	// Data da cena de referência (Sentinel-2): o controle Landsat é buscado perto dela
	referenceDate: string | null;
	algorithmParams: AlgorithmParams;
}) => Promise<AnchorMeasurement>;

// Cenas candidatas ordenadas pela proximidade do marco legal (22/07), descartando as muito nubladas
export function rankAnchorScenes(scenes: readonly LandsatScene[], anchorYear: number): LandsatScene[] {
	return scenes
		.filter((s) => s.sceneCloudPct <= ANCHOR_MAX_SCENE_CLOUD_PCT)
		.sort(
			(a, b) =>
				Math.abs(daysFromCutoff(a.acquiredAt, anchorYear)) - Math.abs(daysFromCutoff(b.acquiredAt, anchorYear)) ||
				a.sceneCloudPct - b.sceneCloudPct,
		);
}

const CONTROL_WINDOW_DAYS = 45;

async function measureBestScene(params: {
	scenes: readonly LandsatScene[];
	targetIso: string;
	grid: ReturnType<typeof createCanonicalGrid>;
	aoiMask: Uint8Array;
	token: string;
	ndviForestMin: number;
	renderRgb?: boolean;
}) {
	const target = Date.parse(params.targetIso);
	const ranked = params.scenes
		.filter((s) => s.sceneCloudPct <= ANCHOR_MAX_SCENE_CLOUD_PCT)
		.sort(
			(a, b) =>
				Math.abs(Date.parse(a.acquiredAt) - target) - Math.abs(Date.parse(b.acquiredAt) - target) ||
				a.sceneCloudPct - b.sceneCloudPct,
		)
		.slice(0, ANCHOR_MAX_SCENE_ATTEMPTS);
	for (const scene of ranked) {
		const t0 = Date.now();
		const result = await readLandsatForest({
			grid: params.grid,
			aoiMask: params.aoiMask,
			scene,
			token: params.token,
			ndviForestMin: params.ndviForestMin,
			renderRgb: params.renderRgb,
		});
		logger.info(
			{ sceneId: scene.id, validPct: result.validPct, forestCoverPct: result.forestCoverPct, ms: Date.now() - t0 },
			'Cena Landsat medida.',
		);
		if (result.validPct >= ANCHOR_MIN_VALID_PCT) return { scene, result };
	}
	return null;
}

export const measureAnchor: AnchorMeasurer = async ({
	aoiGeoJson,
	utmSrid,
	bbox,
	anchorYear,
	referenceMask,
	referenceDate,
	algorithmParams,
}) => {
	const scenes = await searchLandsatScenes({
		bbox,
		fromDate: `${anchorYear}-06-01`,
		toDate: `${anchorYear}-09-15`,
	});
	if (scenes.length === 0) {
		throw new Error(`Nenhuma cena Landsat em ${anchorYear} (jun-set) para a AOI.`);
	}
	const grid = createCanonicalGrid(aoiGeoJson, utmSrid, env.GEO_MAX_PIXELS_GUARD);
	const aoiMask = buildCanonicalAoiMask(grid);
	const token = await getLandsatSasToken();
	const ndviForestMin = algorithmParams.ndviForestMin;

	const anchor = await measureBestScene({
		scenes,
		targetIso: `${anchorYear}-07-22T00:00:00Z`,
		grid,
		aoiMask,
		token,
		ndviForestMin,
		renderRgb: true,
	});
	if (!anchor) {
		throw new Error(`Nenhuma cena Landsat de ${anchorYear} com ao menos ${ANCHOR_MIN_VALID_PCT}% da AOI observável.`);
	}

	// Controle: Landsat perto da data da referência (mesmo sensor da âncora → cancela o viés de sensor)
	let control: Awaited<ReturnType<typeof measureBestScene>> = null;
	if (referenceDate) {
		const ref = new Date(referenceDate);
		const day = 86_400_000;
		const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
		try {
			const controlScenes = await searchLandsatScenes({
				bbox,
				fromDate: iso(ref.getTime() - CONTROL_WINDOW_DAYS * day),
				toDate: iso(ref.getTime() + CONTROL_WINDOW_DAYS * day),
			});
			control = await measureBestScene({ scenes: controlScenes, targetIso: referenceDate, grid, aoiMask, token, ndviForestMin });
		} catch (err) {
			logger.warn({ err }, 'Landsat de controle indisponível; âncora segue sem pareamento.');
		}
	}

	const split = classifyAgainstAnchor(referenceMask, anchor.result.forestMask, control?.result.forestMask);
	const rgbPng = anchor.result.rgb
		? await sharp(Buffer.from(anchor.result.rgb), { raw: { width: grid.width, height: grid.height, channels: 3 } })
				.png({ compressionLevel: 9 })
				.toBuffer()
		: undefined;
	return {
		rgbPng,
		year: anchorYear,
		sensor: anchor.scene.platform,
		sceneId: anchor.scene.id,
		acquiredAt: anchor.scene.acquiredAt.slice(0, 10),
		daysFromCutoff: daysFromCutoff(anchor.scene.acquiredAt, anchorYear),
		validPct: anchor.result.validPct,
		forestCoverPct: anchor.result.forestCoverPct,
		clearedNowHa: pixelsToHa(split.clearedNowPx, grid.pixelSizeM),
		consolidatedHa: pixelsToHa(split.consolidatedPx, grid.pixelSizeM),
		afterCutoffHa: pixelsToHa(split.afterCutoffPx, grid.pixelSizeM),
		ambiguousHa: pixelsToHa(split.ambiguousPx, grid.pixelSizeM),
		undeterminedHa: pixelsToHa(split.undeterminedPx, grid.pixelSizeM),
		paired: control !== null,
		controlSceneId: control?.scene.id ?? null,
	};
};
