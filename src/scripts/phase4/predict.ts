// Classifica um recorte guardado em disco com os limiares dados, sem rede, e devolve o desmatamento que o método
// atual (NDVI) apontaria nele. É o "predicted" do ReferenceCase.
import type { AlgorithmParams } from '../../config/presets.js';
import { buildCanonicalAoiMask, createCanonicalGrid } from '../../utils/geo/core/canonicalGrid.js';
import { extractChangeFeatures } from '../../utils/geo/core/geoCorePipeline.js';
import { classifyMultitemporalNdvi } from '../../utils/geo/core/ndviClassifier.js';
import type { ChipMeta, SceneBandsLite } from './chipCache.js';
import { chipPolygon4674 } from './chips.js';

export interface ChipPrediction {
	// Desmatamento apontado, em SIRGAS 2000; sem nada apontado, um MultiPolygon vazio
	predicted: { type: 'MultiPolygon'; coordinates: number[][][][] };
	// Ano da cena T1 (o do evento que o método viu)
	predictedYear: number;
	// Hectares apontados (soma das feições de desmatamento)
	predictedHa: number;
}

export async function predictChip(
	meta: ChipMeta,
	t0: SceneBandsLite,
	t1: SceneBandsLite,
	algorithmParams: AlgorithmParams,
): Promise<ChipPrediction> {
	const aoi = chipPolygon4674(meta.chip.center, meta.chip.sideM, meta.chip.utmSrid);
	const grid = createCanonicalGrid(aoi as never, meta.chip.utmSrid);
	const aoiMask = buildCanonicalAoiMask(grid);
	const rawClassification = classifyMultitemporalNdvi({ t0, t1, aoiMask, algorithmParams });
	const changes = await extractChangeFeatures({ grid, aoiMask, t0, t1, rawClassification, algorithmParams });

	const deforestation = changes.features.filter((feature) => feature.featureClass === 'deforestation');
	return {
		predicted: { type: 'MultiPolygon', coordinates: deforestation.map((feature) => feature.geomGeoJson.coordinates as number[][][]) },
		predictedYear: Number(meta.t1.acquiredAt.slice(0, 4)),
		predictedHa: deforestation.reduce((sum, feature) => sum + feature.approxAreaHa, 0),
	};
}
