// Contornos comparados na conferência: o corte da análise e o candidato, calculados sobre as mesmas cenas.
import type { ContourVariant, ContourVariants } from '../config/db/schema/assessments.js';
import type { StacProvider } from '../config/db/schema/enums.js';
import type { AlgorithmParams } from '../config/presets.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../utils/geo/core/canonicalGrid.js';
import { readCanonicalSceneBands } from '../utils/geo/core/cogBandReader.js';
import { extractChangeFeatures } from '../utils/geo/core/geoCorePipeline.js';
import { classifyMultitemporalNdvi } from '../utils/geo/core/ndviClassifier.js';
import type { StacItemRaw } from '../utils/geo/stacClient.js';
import type { AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';

// NDVI máximo de chão aberto que está em teste contra o padrão de 0,42
export const CANDIDATE_CLEARED_CUTOFF = 0.5;

export interface VariantInput {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	algorithmParams: AlgorithmParams;
	t0Provider: StacProvider;
	t0Items: StacItemRaw[];
	t1Provider: StacProvider;
	t1Items: StacItemRaw[];
}

export async function computeContourVariants(
	input: VariantInput,
	readBands: typeof readCanonicalSceneBands = readCanonicalSceneBands,
): Promise<ContourVariants> {
	const grid = createCanonicalGrid(input.aoiGeoJson, input.utmSrid);
	const aoiMask = buildCanonicalAoiMask(grid);
	const read = (provider: StacProvider, items: StacItemRaw[]) =>
		readBands({ grid, provider, items, opticalBands: 'red_nir' });
	const [t0, t1] = await Promise.all([read(input.t0Provider, input.t0Items), read(input.t1Provider, input.t1Items)]);

	const variant = async (cutoff: number): Promise<ContourVariant> => {
		const algorithmParams = { ...input.algorithmParams, ndviClearedMax: cutoff };
		const rawClassification = classifyMultitemporalNdvi({ t0, t1, aoiMask, algorithmParams });
		const { features } = await extractChangeFeatures({ grid, aoiMask, t0, t1, rawClassification, algorithmParams });
		const cleared = features.filter((feature) => feature.featureClass === 'deforestation');
		return {
			cutoff,
			areaHa: Number(cleared.reduce((sum, feature) => sum + feature.approxAreaHa, 0).toFixed(4)),
			geometry: { type: 'MultiPolygon', coordinates: cleared.map((feature) => feature.geomGeoJson.coordinates) },
		};
	};

	return {
		current: await variant(input.algorithmParams.ndviClearedMax),
		candidate: await variant(CANDIDATE_CLEARED_CUTOFF),
	};
}
