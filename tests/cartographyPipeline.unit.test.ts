import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cartographyRepository from '../src/repository/cartographyRepository.js';
import { storageRepository } from '../src/repository/storageRepository.js';
import { buildCartographicPlateHtml } from '../src/utils/geo/cartography/plateTemplateHtml.js';
import { renderRunCartographicPlatePdf } from '../src/utils/geo/cartography/cartographyPipeline.js';
import { renderMapPanelSvg } from '../src/utils/geo/cartography/utmGridSvg.js';
import { composeCloudHatchOverlayDataUri, composePrintFramePngDataUri } from '../src/utils/geo/cartography/rasterFrameComposer.js';
import { composeWaybackUtmFramePngDataUri } from '../src/utils/geo/cartography/waybackPlateComposer.js';
import { discoverLocalWaybackVintages, fetchWaybackCatalog, selectBestWaybackPair } from '../src/utils/geo/waybackClient.js';

// Tudo que desenha, lê arquivo ou fala com a internet é de mentira: aqui só se testa a ordem e as escolhas do orquestrador
vi.mock('../src/repository/cartographyRepository.js', () => ({ default: { findCartographyRunBundle: vi.fn() } }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: { getPrivateObjectBytes: vi.fn() } }));
vi.mock('../src/service/brandingService.js', () => ({ default: { loadBrandInfo: vi.fn(async () => ({ name: 'marca' })) } }));
vi.mock('../src/utils/geo/core/canonicalGrid.js', () => ({ createCanonicalGrid: vi.fn(() => ({ e0: 1, n0: 2, e1: 3, n1: 4 })) }));
vi.mock('../src/utils/geo/waybackClient.js', () => ({
	discoverLocalWaybackVintages: vi.fn(),
	fetchWaybackCatalog: vi.fn(),
	selectBestWaybackPair: vi.fn(),
}));
vi.mock('../src/utils/geo/cartography/insetMapSvg.js', () => ({ renderIbgeInsetMapSvg: vi.fn(() => '<inset/>') }));
vi.mock('../src/utils/geo/cartography/pdfRenderer.js', () => ({
	renderHtmlToCartographicPdf: vi.fn(async () => ({
		pdfBuffer: Buffer.from('pdf'), pdfSha256: 'a', pdfSizeBytes: 3, pngBuffer: Buffer.from('png'), pngSha256: 'b', pngSizeBytes: 3, blockedRequests: ['x'],
	})),
}));
vi.mock('../src/utils/geo/cartography/plateTemplateHtml.js', () => ({ buildCartographicPlateHtml: vi.fn(async () => '<html/>') }));
vi.mock('../src/utils/geo/cartography/rasterFrameComposer.js', () => ({
	composePrintFramePngDataUri: vi.fn(async () => 'data:sentinel'),
	composeCloudHatchOverlayDataUri: vi.fn(async () => 'data:nuvem'),
}));
vi.mock('../src/utils/geo/cartography/scaleAndLayout.js', () => ({
	MIN_HIRES_SCALE_DENOMINATOR: 5000,
	computeLockedCartographicFrame: vi.fn((_bounds: unknown, _paper: string, scale?: number) => ({
		scaleDenominator: scale ?? 25000,
		mapBboxUtm: [0, 0, 1, 1],
		layout: { mapInnerWidthPx: 100, mapInnerHeightPx: 80, footerBlocksMm: [10, 60, 20] },
	})),
}));
vi.mock('../src/utils/geo/cartography/utmGridSvg.js', () => ({ renderMapPanelSvg: vi.fn(() => '<svg/>') }));
vi.mock('../src/utils/geo/cartography/waybackPlateComposer.js', () => ({ composeWaybackUtmFramePngDataUri: vi.fn(async () => 'data:wayback') }));

const raster = (name: string) => ({ storageKey: `${name}.png`, storageBucket: 'b' });
const bundle = (overrides: object = {}) =>
	({
		aoiGeoJson: {}, utmSrid: 31980, aoiBoundsUtm: [0, 0, 1, 1], aoiCenterLonLat: [-63, -9],
		t0AcquiredAt: '2020-01-01', t1AcquiredAt: '2024-01-01',
		rastersByType: { t0_rgb: raster('t0'), t1_rgb: raster('t1'), delta_ndvi_mask: raster('mask') },
		activeFeatures: [], damage: undefined, referencePoint: undefined, stateUf: 'RO',
		ibgeInset: { stateName: 'Rondônia', stateGeom: null, municipalities: [] }, primaryMunicipalityIbge: '1', primaryMunicipalityName: 'X',
		...overrides,
	}) as never;
const vintage = (releaseNum: number, resolutionM: number | null = 0.5) => ({
	releaseNum, itemId: `i${releaseNum}`, itemTitle: 't', releaseDate: '2020-01-01', captureDate: null, effectiveDate: `2020-0${releaseNum}`,
	resolutionM, providerLabel: null, maxZoom: 19, tileUrlTemplate: 'url',
});
const base = { runId: 'r1', paperFormat: 'A3' as const, issuer: { fullName: 'A', registrationCode: '1' }, datasetFingerprintSha256: 'f' };

beforeEach(() => {
	vi.mocked(storageRepository.getPrivateObjectBytes).mockResolvedValue({ buffer: Buffer.from('png') } as never);
});
afterEach(() => vi.clearAllMocks());

describe('montagem da carta em PDF', () => {
	it('falha quando a execução não existe ou ainda não tem as imagens RGB', async () => {
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValueOnce(null);
		await expect(renderRunCartographicPlatePdf(base)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

		await expect(renderRunCartographicPlatePdf({ ...base, preloadedBundle: bundle({ rastersByType: { t0_rgb: raster('t0') } }) })).rejects.toMatchObject({
			errorCode: 'ERR_RUN_NOT_REVIEWABLE',
		});
	});

	it('sem Wayback, usa as imagens Sentinel guardadas, a máscara e a data de emissão informada', async () => {
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValue(bundle());

		const result = await renderRunCartographicPlatePdf({ ...base, paperFormat: 'A4', enableWayback: false, emittedAt: new Date('2024-05-01') });

		expect(result).toMatchObject({ cartographicScale: 25000, paperFormat: 'A4', blockedRequests: ['x'], pdfSha256: 'a' });
		expect(storageRepository.getPrivateObjectBytes).toHaveBeenCalledTimes(3);
		expect(composeCloudHatchOverlayDataUri).toHaveBeenCalledTimes(2);
		expect(vi.mocked(buildCartographicPlateHtml).mock.calls[0]![0]).toMatchObject({ visualBasemapSource: null, emittedAt: new Date('2024-05-01') });
	});

	it('usa as imagens já carregadas na memória e não busca nada no storage; sem máscara não desenha nuvem', async () => {
		const preloaded = { t0_rgb: Buffer.from('a'), t1_rgb: Buffer.from('b'), delta_ndvi_mask: Buffer.from('c') };

		await renderRunCartographicPlatePdf({ ...base, enableWayback: false, preloadedBundle: bundle(), preloadedRasterBuffers: preloaded });
		expect(storageRepository.getPrivateObjectBytes).not.toHaveBeenCalled();

		vi.mocked(composeCloudHatchOverlayDataUri).mockClear();
		await renderRunCartographicPlatePdf({
			...base, enableWayback: false, preloadedBundle: bundle({ rastersByType: { t0_rgb: raster('t0'), t1_rgb: raster('t1') } }),
		});
		expect(composeCloudHatchOverlayDataUri).not.toHaveBeenCalled();
		expect(vi.mocked(composePrintFramePngDataUri)).toHaveBeenCalled();
	});

	it('com Wayback, usa o par automático e identifica a resolução quando ela é conhecida', async () => {
		vi.mocked(discoverLocalWaybackVintages).mockResolvedValue({ vintages: [vintage(1), vintage(2, null)], maxZoom: 19 } as never);
		vi.mocked(selectBestWaybackPair).mockReturnValue({ selectedT0: vintage(1), selectedT1: vintage(2, null) } as never);

		await renderRunCartographicPlatePdf({ ...base, enableWayback: true, preloadedBundle: bundle() });

		expect(composeWaybackUtmFramePngDataUri).toHaveBeenCalledTimes(2);
		expect(storageRepository.getPrivateObjectBytes).toHaveBeenCalledTimes(1);
		expect(vi.mocked(buildCartographicPlateHtml).mock.calls[0]![0]).toMatchObject({
			visualBasemapSource: { t0Label: 'Esri Wayback (2020-01 · 0,50 m/px)', t1Label: 'Esri Wayback (2020-02)', isHiRes: true },
		});
	});

	it('respeita a versão pedida: local, global ou, se não existir, a automática', async () => {
		vi.mocked(discoverLocalWaybackVintages).mockResolvedValue({ vintages: [vintage(1), vintage(2)], maxZoom: 17 } as never);
		vi.mocked(selectBestWaybackPair).mockReturnValue({ selectedT0: vintage(1), selectedT1: vintage(2) } as never);
		vi.mocked(fetchWaybackCatalog).mockResolvedValue([{ releaseNum: 9, itemId: 'g', itemTitle: 'global', releaseDate: '2019-01-01', tileUrlTemplate: 'u' }] as never);

		await renderRunCartographicPlatePdf({ ...base, enableWayback: true, preloadedBundle: bundle(), t0WaybackReleaseNum: 2, t1WaybackReleaseNum: 9 });
		const [local, global] = vi.mocked(composeWaybackUtmFramePngDataUri).mock.calls.map((call) => call[0]);
		expect(local).toMatchObject({ releaseNum: 2, maxZoom: 19 });
		expect(global).toMatchObject({ releaseNum: 9, maxZoom: 17 });

		vi.mocked(composeWaybackUtmFramePngDataUri).mockClear();
		await renderRunCartographicPlatePdf({ ...base, enableWayback: true, preloadedBundle: bundle(), t0WaybackReleaseNum: 77 });
		expect(vi.mocked(composeWaybackUtmFramePngDataUri).mock.calls[0]![0]).toMatchObject({ releaseNum: 1 });
	});

	it('sem par de imagens Wayback ou com falha na internet, cai para o Sentinel', async () => {
		vi.mocked(discoverLocalWaybackVintages).mockResolvedValue({ vintages: [], maxZoom: 17 } as never);
		vi.mocked(selectBestWaybackPair).mockReturnValue({ selectedT0: null, selectedT1: null } as never);

		await renderRunCartographicPlatePdf({ ...base, enableWayback: true, preloadedBundle: bundle() });
		expect(composeWaybackUtmFramePngDataUri).not.toHaveBeenCalled();
		expect(storageRepository.getPrivateObjectBytes).toHaveBeenCalledTimes(3);

		vi.mocked(discoverLocalWaybackVintages).mockRejectedValue(new Error('sem internet'));
		await renderRunCartographicPlatePdf({ ...base, enableWayback: true, preloadedBundle: bundle() });
		expect(composePrintFramePngDataUri).toHaveBeenCalled();
	});

	it('desenha o dano e o ponto de referência quando a execução tem os dois', async () => {
		const extras = { damage: { geoJson: { type: 'dano' } }, referencePoint: { lonLat: [-63, -9] } };

		await renderRunCartographicPlatePdf({ ...base, enableWayback: false, preloadedBundle: bundle(extras) });

		const panels = vi.mocked(renderMapPanelSvg).mock.calls.map((call) => call[0]);
		expect(panels[0]).toMatchObject({ damageGeoJson: { type: 'dano' }, referencePoint: [-63, -9] });
	});

	it('sem a opção explícita, o Wayback fica desligado no ambiente de teste', async () => {
		await renderRunCartographicPlatePdf({ ...base, preloadedBundle: bundle() });

		expect(discoverLocalWaybackVintages).not.toHaveBeenCalled();
	});
});
