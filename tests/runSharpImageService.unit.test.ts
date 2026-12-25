import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import cartographyRepository from '../src/repository/cartographyRepository.js';
import seriesImageReviewRepository from '../src/repository/seriesImageReviewRepository.js';
import cbersImageService from '../src/service/cbersImageService.js';
import { computeSceneFrame } from '../src/service/seriesPackage/sceneImages.js';
import { unionBbox } from '../src/service/seriesPackage/sharpImages.js';
import { getRunSharpImage, packageFetchBbox, type SharpImageDependencies } from '../src/service/runSharpImageService.js';
import { computeLockedCartographicFrame, MIN_SERIES_SCALE_DENOMINATOR } from '../src/utils/geo/cartography/scaleAndLayout.js';
import { createCanonicalGrid } from '../src/utils/geo/core/canonicalGrid.js';
import { projectCoords } from '../src/utils/geo/projRegistry.js';
import type { AoiPolygonGeoJson } from '../src/utils/validation/caseValidation.js';

const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const SRID = 31980;

// Lote retangular fictício, com os limites em UTM e o desenho em graus, como o banco entrega
function lot(widthM: number, heightM: number) {
	const [west, south] = [812_000, 8_593_000];
	const bounds: [number, number, number, number] = [west, south, west + widthM, south + heightM];
	const corners = [[bounds[0], bounds[1]], [bounds[2], bounds[1]], [bounds[2], bounds[3]], [bounds[0], bounds[3]], [bounds[0], bounds[1]]] as const;
	const ring = corners.map(([e, n]) => projectCoords(`EPSG:${SRID}`, 'EPSG:4674', e, n) as [number, number]);
	const geo: AoiPolygonGeoJson = { type: 'Polygon', coordinates: [ring] };
	return { geo, bounds };
}

function dependencies(overrides: { seriesId?: string | null; found?: object | null; run?: null } = {}) {
	const { geo, bounds } = lot(600, 400);
	const run = { seriesId: overrides.seriesId ?? null, t1AcquiredAt: new Date('2023-07-12T14:20:00Z'), utmSrid: SRID, aoiGeoJson: geo, aoiBoundsUtm: bounds };
	return {
		findRun: vi.fn(async () => (overrides.run === null ? null : run)),
		listReviews: vi.fn(async () => [{ sceneId: 'boa', decision: 'approved' }, { sceneId: 'ruim', decision: 'rejected' }, { sceneId: 'duvida', decision: null }]),
		cbers: { findImage: vi.fn(async () => overrides.found ?? null) },
		bounds,
		geo,
	} as unknown as SharpImageDependencies & { findRun: ReturnType<typeof vi.fn>; listReviews: ReturnType<typeof vi.fn>; cbers: { findImage: ReturnType<typeof vi.fn> } };
}

const foundImage = async (fusedBySicam: boolean) => ({
	png: await sharp({ create: { width: 30, height: 20, channels: 3, background: { r: 30, g: 90, b: 40 } } }).png().toBuffer(),
	acquiredAt: '2023-07-09',
	sceneId: 'cena',
	fusedBySicam,
});

describe('imagem de 2 m para o ajuste de vértices', () => {
	it.each([
		['lote pequeno', 280, 390],
		['lote grande', 4_300, 2_100],
		['lote comprido', 3_000, 180],
	])('pede o mesmo recorte que o pacote da série (%s)', async (_name, widthM, heightM) => {
		const { geo, bounds } = lot(widthM, heightM);
		const grid = createCanonicalGrid(geo, SRID);
		const raster = await sharp({ create: { width: grid.width, height: grid.height, channels: 3, background: '#000' } }).png().toBuffer();

		const data = { first: { aoiGeoJson: geo, utmSrid: SRID, aoiBoundsUtm: bounds }, years: [2023], rasterByYear: new Map([[2023, raster]]) };
		const { frame } = await computeSceneFrame(data as never, { upscale: 4, focus: 'aoi' });
		const sheet = computeLockedCartographicFrame(bounds, 'A4', MIN_SERIES_SCALE_DENOMINATOR);

		expect(packageFetchBbox(geo, SRID, bounds)).toEqual(unionBbox(frame.bboxUtm, sheet.mapBboxUtm));
	});

	it('entrega a imagem da data mais recente, com os cantos no mapa e sem as cenas recusadas na série', async () => {
		const deps = dependencies({ seriesId: 'serie', found: await foundImage(true) });

		const { image } = await getRunSharpImage({ runId: RUN_ID }, deps);

		expect(image!.acquiredAt).toBe('2023-07-09');
		expect(image!.sensor).toContain('fusão');
		expect(image!.imageDataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
		const [topLeft, topRight, bottomRight, bottomLeft] = image!.coordinates as unknown as [number[], number[], number[], number[]];
		expect(topLeft[0]!).toBeLessThan(topRight[0]!);
		expect(topLeft[1]!).toBeGreaterThan(bottomLeft[1]!);
		expect(bottomRight[0]!).toBeGreaterThan(bottomLeft[0]!);
		expect(deps.listReviews).toHaveBeenCalledWith('serie');
		expect(deps.cbers.findImage).toHaveBeenCalledWith(
			expect.objectContaining({ choice: 'auto', targetDate: '2023-07-12', decisions: { approved: new Set(['boa']), rejected: new Set(['ruim']) } }),
		);
	});

	it('execução fora de série não consulta respostas do analista e cita a imagem pronta do INPE', async () => {
		const deps = dependencies({ found: await foundImage(false) });

		const { image } = await getRunSharpImage({ runId: RUN_ID }, deps);

		expect(image!.sensor).not.toContain('fusão');
		expect(deps.listReviews).not.toHaveBeenCalled();
	});

	it('sem imagem limpa daquela data devolve nulo', async () => {
		await expect(getRunSharpImage({ runId: RUN_ID }, dependencies())).resolves.toEqual({ image: null });
	});

	it('sem dependências informadas, usa o banco e o CBERS da aplicação', async () => {
		const run = await dependencies({ seriesId: 'serie' }).findRun(RUN_ID);
		const findRun = vi.spyOn(cartographyRepository, 'findRunImageContext').mockResolvedValue(run);
		const listReviews = vi.spyOn(seriesImageReviewRepository, 'listBySeries').mockResolvedValue([]);
		const findImage = vi.spyOn(cbersImageService, 'findImage').mockResolvedValue(null);

		await expect(getRunSharpImage({ runId: RUN_ID })).resolves.toEqual({ image: null });

		expect(findRun).toHaveBeenCalledWith(RUN_ID);
		expect(listReviews).toHaveBeenCalledWith('serie');
		expect(findImage).toHaveBeenCalled();
		vi.restoreAllMocks();
	});

	it('execução inexistente ou identificador inválido são recusados', async () => {
		await expect(getRunSharpImage({ runId: RUN_ID }, dependencies({ run: null }))).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		await expect(getRunSharpImage({ runId: 'x' }, dependencies())).rejects.toThrow();
	});
});
