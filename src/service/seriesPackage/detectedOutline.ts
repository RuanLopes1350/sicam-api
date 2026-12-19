// Contorno do desmatamento detectado que a carta principal desenha no mapa.
// É o mesmo período do número em destaque (ver pickSuppressedComparison), então o desenho e o valor combinam.
import { pickSuppressedComparison } from '../../utils/geo/cartography/automaticAreaSummary.js';
import type { LoadedSeries, Rings } from './packageTypes.js';

// Anéis (lon/lat SIRGAS 2000) das marcações de desmatamento do período escolhido; indefinido quando não há nenhuma.
// Só entram marcações ativas: as descartadas como ruído não aparecem, e as ajustadas à mão usam o contorno do analista.
export function buildDetectedRings(data: LoadedSeries): Rings | undefined {
	const periods = data.comparisons.map((comparison) => ({
		fromYear: comparison.from.year,
		toYear: comparison.to.year,
		comparison,
	}));
	const chosen = pickSuppressedComparison(data.series.planSummary, periods);
	if (!chosen) {
		return undefined;
	}

	const rings = chosen.comparison.bundle.activeFeatures
		.filter((feature) => feature.featureClass === 'deforestation')
		.flatMap((feature) => feature.geomGeoJson.coordinates as unknown as Rings);
	return rings.length > 0 ? rings : undefined;
}
