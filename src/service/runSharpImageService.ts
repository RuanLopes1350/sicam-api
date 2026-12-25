// Imagem de 2 m da data mais recente de uma análise, para o analista ajustar os vértices sobre o que existia na época.
// Pede ao INPE o mesmo recorte que o pacote da série pede, então aproveita o que o aquecimento já baixou.
import cartographyRepository from '../repository/cartographyRepository.js';
import seriesImageReviewRepository from '../repository/seriesImageReviewRepository.js';
import { computeLockedCartographicFrame, MIN_SERIES_SCALE_DENOMINATOR } from '../utils/geo/cartography/scaleAndLayout.js';
import { focusCrop } from '../utils/geo/cartography/seriesImages.js';
import { CBERS_FUSED_BY_SICAM_LABEL, CBERS_SOURCE_LABEL } from '../utils/geo/cbersClient.js';
import { createCanonicalGrid } from '../utils/geo/core/canonicalGrid.js';
import { projectCoords } from '../utils/geo/projRegistry.js';
import { DomainError } from '../utils/helpers/domainError.js';
import type { AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';
import { RunIdParamsSchema } from '../utils/validation/runValidation.js';
import cbersImageService, { buildCbersFrameRequest, sceneDecisionsOf } from './cbersImageService.js';
import type { Bbox } from './seriesPackage/packageTypes.js';
import { unionBbox } from './seriesPackage/sharpImages.js';
import { toJpegDataUri } from './seriesPackageFormat.js';

export interface SharpImageDependencies {
	findRun: (runId: string) => ReturnType<typeof cartographyRepository.findRunImageContext>;
	listReviews: (seriesId: string) => Promise<ReadonlyArray<{ sceneId: string; decision: string | null }>>;
	cbers: Pick<typeof cbersImageService, 'findImage'>;
}

const DEFAULT_DEPENDENCIES: SharpImageDependencies = {
	findRun: (runId) => cartographyRepository.findRunImageContext(runId),
	listReviews: (seriesId) => seriesImageReviewRepository.listBySeries(seriesId),
	cbers: cbersImageService,
};

// A mesma moldura que o pacote da série baixa: a das imagens avulsas (lote com folga) junto com a das pranchas
export function packageFetchBbox(aoiGeoJson: AoiPolygonGeoJson, utmSrid: number, aoiBoundsUtm: Bbox): Bbox {
	const grid = createCanonicalGrid(aoiGeoJson, utmSrid);
	const { bboxUtm } = focusCrop([grid.e0, grid.n0, grid.e1, grid.n1], grid.width, grid.height, aoiBoundsUtm);
	const sheet = computeLockedCartographicFrame(aoiBoundsUtm, 'A4', MIN_SERIES_SCALE_DENOMINATOR);
	return unionBbox(bboxUtm, sheet.mapBboxUtm);
}

export async function getRunSharpImage(rawParams: unknown, deps: SharpImageDependencies = DEFAULT_DEPENDENCIES) {
	const { runId } = RunIdParamsSchema.parse(rawParams);
	const run = await deps.findRun(runId);
	if (!run) {
		throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execução analítica não encontrada.');
	}

	const bbox = packageFetchBbox(run.aoiGeoJson, run.utmSrid, run.aoiBoundsUtm);
	// Cena recusada na série não volta como fundo
	const reviews = run.seriesId ? await deps.listReviews(run.seriesId) : [];
	const found = await deps.cbers.findImage({
		choice: 'auto',
		request: buildCbersFrameRequest(run.utmSrid, bbox),
		targetDate: run.t1AcquiredAt.toISOString().slice(0, 10),
		lotRings: run.aoiGeoJson.coordinates as Array<Array<[number, number]>>,
		decisions: sceneDecisionsOf(reviews),
	});
	if (!found) {
		return { image: null };
	}

	const [west, south, east, north] = bbox;
	const corner = (e: number, n: number) => projectCoords(`EPSG:${run.utmSrid}`, 'EPSG:4674', e, n) as [number, number];
	return {
		image: {
			acquiredAt: found.acquiredAt,
			sensor: found.fusedBySicam ? CBERS_FUSED_BY_SICAM_LABEL : CBERS_SOURCE_LABEL,
			// Superior esquerdo, superior direito, inferior direito e inferior esquerdo (a ordem que o mapa pede)
			coordinates: [corner(west, north), corner(east, north), corner(east, south), corner(west, south)],
			imageDataUri: await toJpegDataUri(found.png),
		},
	};
}
