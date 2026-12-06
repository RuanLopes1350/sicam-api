import type { StacProvider } from '../config/db/schema/enums.js';
import { env } from '../config/env.js';
import type { AlgorithmParams } from '../config/presets.js';
import type { StoredRunStacMetadata } from '../repository/runRepository.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../utils/geo/core/canonicalGrid.js';
import { readCanonicalSceneBands } from '../utils/geo/core/cogBandReader.js';
import { computeForestCover, type ForestCoverResult } from '../utils/geo/core/forestCover.js';
import type { AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';

export type ForestCoverMeasurer = (params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	provider: StacProvider;
	sceneMetadata: StoredRunStacMetadata;
	algorithmParams: AlgorithmParams;
}) => Promise<ForestCoverResult>;

// Lê as bandas da cena escolhida na grade canônica da AOI e mede a cobertura de mata.
export const measureForestCover: ForestCoverMeasurer = async ({
	aoiGeoJson,
	utmSrid,
	provider,
	sceneMetadata,
	algorithmParams,
}) => {
	const grid = createCanonicalGrid(aoiGeoJson, utmSrid, env.GEO_MAX_PIXELS_GUARD);
	const aoiMask = buildCanonicalAoiMask(grid);
	const bands = await readCanonicalSceneBands({
		grid,
		provider,
		items: sceneMetadata.items.map((item) => item.raw),
		opticalBands: 'red_nir',
	});
	return computeForestCover({ scene: bands, aoiMask, ndviForestMin: algorithmParams.ndviForestMin });
};
