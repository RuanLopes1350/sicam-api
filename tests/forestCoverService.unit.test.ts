import { describe, expect, it, vi } from 'vitest';
import { measureForestCover } from '../src/service/forestCoverService.js';
import { readCanonicalSceneBands } from '../src/utils/geo/core/cogBandReader.js';
import { computeForestCover } from '../src/utils/geo/core/forestCover.js';

vi.mock('../src/utils/geo/core/canonicalGrid.js', () => ({
	createCanonicalGrid: vi.fn(() => ({ id: 'grade' })),
	buildCanonicalAoiMask: vi.fn(() => 'mascara-da-aoi'),
}));
vi.mock('../src/utils/geo/core/cogBandReader.js', () => ({ readCanonicalSceneBands: vi.fn(async () => 'bandas') }));
vi.mock('../src/utils/geo/core/forestCover.js', () => ({ computeForestCover: vi.fn(() => ({ forestCoverPct: 80 })) }));

describe('medição da cobertura de mata', () => {
	it('lê as bandas vermelha e infravermelha da cena e calcula a cobertura com o NDVI mínimo do preset', async () => {
		const result = await measureForestCover({
			aoiGeoJson: {} as never,
			utmSrid: 31980,
			provider: 'aws_earth_search',
			sceneMetadata: { items: [{ raw: { id: 'a' } }, { raw: { id: 'b' } }] } as never,
			algorithmParams: { ndviForestMin: 0.6 } as never,
		});

		expect(result).toEqual({ forestCoverPct: 80 });
		expect(readCanonicalSceneBands).toHaveBeenCalledWith(
			expect.objectContaining({ items: [{ id: 'a' }, { id: 'b' }], opticalBands: 'red_nir' }),
		);
		expect(computeForestCover).toHaveBeenCalledWith({ scene: 'bandas', aoiMask: 'mascara-da-aoi', ndviForestMin: 0.6 });
	});
});
