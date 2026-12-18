import type { PaperFormat, RasterType } from '../../../config/db/schema/enums.js';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/loggerConfig.js';
import cartographyRepository, {
	type CartographyRunBundle,
} from '../../../repository/cartographyRepository.js';
import { storageRepository } from '../../../repository/storageRepository.js';
import type { SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import { DomainError } from '../../helpers/domainError.js';
import { createCanonicalGrid } from '../core/canonicalGrid.js';
import {
	discoverLocalWaybackVintages,
	fetchWaybackCatalog,
	selectBestWaybackPair,
	type WaybackVintageItem,
} from '../waybackClient.js';
import { renderIbgeInsetMapSvg } from './insetMapSvg.js';
import { renderHtmlToCartographicPdf } from './pdfRenderer.js';
import brandingService from '../../../service/brandingService.js';
import { buildCartographicPlateHtml } from './plateTemplateHtml.js';
import {
	composeCloudHatchOverlayDataUri,
	composePrintFramePngDataUri,
} from './rasterFrameComposer.js';
import {
	computeLockedCartographicFrame,
	type LockedCartographicFrame,
	MIN_HIRES_SCALE_DENOMINATOR,
} from './scaleAndLayout.js';
import { renderMapPanelSvg } from './utmGridSvg.js';
import { composeWaybackUtmFramePngDataUri } from './waybackPlateComposer.js';

export interface RenderRunCartographicPlateResult {
	pdfBuffer: Buffer;
	pdfSha256: string;
	pdfSizeBytes: number;
	pngBuffer: Buffer;
	pngSha256: string;
	pngSizeBytes: number;
	paperFormat: PaperFormat;
	cartographicScale: number;
	lockedFrame: LockedCartographicFrame;
	blockedRequests: string[];
	bundle: CartographyRunBundle;
}

type RenderPlateParams = {
	runId: string;
	paperFormat: PaperFormat;
	issuer: { fullName: string; registrationCode: string };
	observations?: string | null;
	t0WaybackReleaseNum?: number | null;
	t1WaybackReleaseNum?: number | null;
	enableWayback?: boolean;
	waybackFetchOptions?: SafeFetchOptions;
	datasetFingerprintSha256: string;
	emittedAt?: Date;
	preloadedBundle?: CartographyRunBundle;
	preloadedRasterBuffers?: Partial<Record<RasterType, Buffer>>;
};

type Bbox = [number, number, number, number];

// Fundo em alta resolução (Esri Wayback) já desenhado, com a moldura mais ampliada que ele exige
interface WaybackBasemap {
	frame: LockedCartographicFrame;
	t0Uri: string;
	t1Uri: string;
	source: { t0Label: string; t1Label: string; isHiRes: boolean };
}

// Escolhe a imagem Wayback de uma data: a pedida pelo analista, senão a sugerida automaticamente
async function resolveVintage(
	requestedRelease: number | null | undefined,
	suggested: WaybackVintageItem | null,
	discovery: Awaited<ReturnType<typeof discoverLocalWaybackVintages>>,
	fetchOptions: SafeFetchOptions | undefined,
): Promise<WaybackVintageItem | null> {
	if (!requestedRelease) return suggested;
	const inLocal = discovery.vintages.find((vintage) => vintage.releaseNum === requestedRelease);
	if (inLocal) return inLocal;
	// Não existe no local da AOI: tenta o catálogo global do Wayback
	const catalog = await fetchWaybackCatalog(fetchOptions);
	const inGlobal = catalog.find((item) => item.releaseNum === requestedRelease);
	if (!inGlobal) return suggested;
	return {
		releaseNum: inGlobal.releaseNum,
		itemId: inGlobal.itemId,
		itemTitle: inGlobal.itemTitle,
		releaseDate: inGlobal.releaseDate,
		captureDate: null,
		effectiveDate: inGlobal.releaseDate,
		resolutionM: null,
		providerLabel: null,
		maxZoom: discovery.maxZoom,
		tileUrlTemplate: inGlobal.tileUrlTemplate,
	};
}

// Texto da resolução da imagem, ex.: " · 0,50 m/px"; vazio quando não é informada
function resolutionLabel(vintage: WaybackVintageItem): string {
	return vintage.resolutionM ? ` · ${vintage.resolutionM.toFixed(2).replace('.', ',')} m/px` : '';
}

// Tenta montar o fundo Wayback. Qualquer falha (rede, sem imagem) devolve null e a carta usa o Sentinel-2.
async function tryWaybackBasemap(
	params: RenderPlateParams,
	bundle: CartographyRunBundle,
	targetWidthPx: number,
	targetHeightPx: number,
): Promise<WaybackBasemap | null> {
	const shouldTry = params.enableWayback ?? (env.ENABLE_WAYBACK_HIRES && env.NODE_ENV !== 'test');
	if (!shouldTry) return null;
	try {
		const discovery = await discoverLocalWaybackVintages({
			lon: bundle.aoiCenterLonLat[0],
			lat: bundle.aoiCenterLonLat[1],
			safeFetchOptions: params.waybackFetchOptions,
		});
		const autoPair = selectBestWaybackPair(discovery.vintages, bundle.t0AcquiredAt, bundle.t1AcquiredAt);
		const [t0Vintage, t1Vintage] = await Promise.all([
			resolveVintage(params.t0WaybackReleaseNum, autoPair.selectedT0, discovery, params.waybackFetchOptions),
			resolveVintage(params.t1WaybackReleaseNum, autoPair.selectedT1, discovery, params.waybackFetchOptions),
		]);
		if (!t0Vintage || !t1Vintage) return null;

		const frame = computeLockedCartographicFrame(bundle.aoiBoundsUtm, params.paperFormat, MIN_HIRES_SCALE_DENOMINATOR);
		const compose = (vintage: WaybackVintageItem) =>
			composeWaybackUtmFramePngDataUri({
				releaseNum: vintage.releaseNum,
				maxZoom: vintage.maxZoom,
				utmSrid: bundle.utmSrid,
				mapBboxUtm: frame.mapBboxUtm,
				targetWidthPx,
				targetHeightPx,
				safeFetchOptions: params.waybackFetchOptions,
			});
		const [t0Uri, t1Uri] = await Promise.all([compose(t0Vintage), compose(t1Vintage)]);
		return {
			frame,
			t0Uri,
			t1Uri,
			source: {
				t0Label: `Esri Wayback (${t0Vintage.effectiveDate}${resolutionLabel(t0Vintage)})`,
				t1Label: `Esri Wayback (${t1Vintage.effectiveDate}${resolutionLabel(t1Vintage)})`,
				isHiRes: true,
			},
		};
	} catch (err) {
		logger.warn(
			{ runId: params.runId, err },
			'Fallback para raster Sentinel-2 na Carta-Imagem PDF após indisponibilidade do Wayback.',
		);
		return null;
	}
}

// Bytes de um raster: o já carregado pelo chamador ou, na falta, o guardado no armazenamento privado
async function readRasterBuffer(
	preloaded: Buffer | undefined,
	meta: { storageKey: string; storageBucket: string } | undefined,
): Promise<Buffer> {
	return preloaded ?? (await storageRepository.getPrivateObjectBytes(meta!.storageKey, meta!.storageBucket)).buffer;
}

// Hachura de nuvem sobre o painel; sem máscara da execução, não há o que desenhar
async function cloudHatch(
	deltaMask: Buffer | null,
	gridBboxUtm: Bbox,
	frame: LockedCartographicFrame,
	size: { widthPx: number; heightPx: number },
	opacityScale: number,
): Promise<string | null> {
	if (!deltaMask) return null;
	return composeCloudHatchOverlayDataUri({
		deltaMaskPngBuffer: deltaMask,
		gridBboxUtm,
		mapBboxUtm: frame.mapBboxUtm,
		targetWidthPx: size.widthPx,
		targetHeightPx: size.heightPx,
		opacityScale,
	});
}

// Orquestrador completo da Carta-Imagem A4/A3 (300 DPI) no Chromium Offline
export async function renderRunCartographicPlatePdf(params: RenderPlateParams): Promise<RenderRunCartographicPlateResult> {
	const bundle = params.preloadedBundle ?? (await cartographyRepository.findCartographyRunBundle(params.runId));
	if (!bundle) {
		throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execução de análise não encontrada.');
	}
	const t0RgbMeta = bundle.rastersByType.t0_rgb;
	const t1RgbMeta = bundle.rastersByType.t1_rgb;
	if (!t0RgbMeta || !t1RgbMeta) {
		throw new DomainError(
			'ERR_RUN_NOT_REVIEWABLE',
			'As evidências raster RGB de T0 e T1 ainda não foram persistidas para emissão cartográfica.',
		);
	}

	const grid = createCanonicalGrid(bundle.aoiGeoJson, bundle.utmSrid);
	const gridBboxUtm: Bbox = [grid.e0, grid.n0, grid.e1, grid.n1];
	const sentinelFrame = computeLockedCartographicFrame(bundle.aoiBoundsUtm, params.paperFormat);
	const size = { widthPx: sentinelFrame.layout.mapInnerWidthPx, heightPx: sentinelFrame.layout.mapInnerHeightPx };

	// 1. Fundo dos painéis: Wayback em alta resolução quando disponível, senão Sentinel-2
	const wayback = await tryWaybackBasemap(params, bundle, size.widthPx, size.heightPx);
	const preloaded = params.preloadedRasterBuffers;
	const maskMeta = bundle.rastersByType.delta_ndvi_mask;
	const [t0Png, t1Png, deltaMask] = await Promise.all([
		wayback ? null : readRasterBuffer(preloaded?.t0_rgb, t0RgbMeta),
		wayback ? null : readRasterBuffer(preloaded?.t1_rgb, t1RgbMeta),
		preloaded?.delta_ndvi_mask || maskMeta ? readRasterBuffer(preloaded?.delta_ndvi_mask, maskMeta) : null,
	]);
	let lockedFrame = sentinelFrame;
	let t0RgbDataUri: string;
	let t1RgbDataUri: string;
	if (wayback) {
		lockedFrame = wayback.frame;
		t0RgbDataUri = wayback.t0Uri;
		t1RgbDataUri = wayback.t1Uri;
	} else {
		const composeSentinel = (png: Buffer) =>
			composePrintFramePngDataUri({
				sourcePngBuffer: png,
				gridBboxUtm,
				mapBboxUtm: sentinelFrame.mapBboxUtm,
				targetWidthPx: size.widthPx,
				targetHeightPx: size.heightPx,
			});
		[t0RgbDataUri, t1RgbDataUri] = await Promise.all([composeSentinel(t0Png!), composeSentinel(t1Png!)]);
	}
	const [cloudOverlayT1, cloudOverlayT0] = await Promise.all([
		cloudHatch(deltaMask, gridBboxUtm, lockedFrame, size, 1.0),
		cloudHatch(deltaMask, gridBboxUtm, lockedFrame, size, 0.45),
	]);

	// 2. Painéis T0 (sem feições) e T1 (com as feições ativas)
	const panelBase = {
		frame: lockedFrame,
		utmSrid: bundle.utmSrid,
		aoiGeoJson: bundle.aoiGeoJson,
		damageGeoJson: bundle.damage?.geoJson,
		referencePoint: bundle.referencePoint?.lonLat,
	};
	const t0PanelSvg = renderMapPanelSvg({ ...panelBase, panelKey: 't0', rgbDataUri: t0RgbDataUri, cloudOverlayDataUri: cloudOverlayT0, features: [] });
	const t1PanelSvg = renderMapPanelSvg({ ...panelBase, panelKey: 't1', rgbDataUri: t1RgbDataUri, cloudOverlayDataUri: cloudOverlayT1, features: bundle.activeFeatures });

	// 3. Mapa do estado (encarte), folha HTML e PDF
	const insetWidthMm = lockedFrame.layout.footerBlocksMm[1] - 5.2;
	const ibgeInsetSvg = renderIbgeInsetMapSvg({
		widthMm: Number(insetWidthMm.toFixed(1)),
		heightMm: params.paperFormat === 'A3' ? 49.0 : 34.5,
		stateUf: bundle.stateUf,
		stateName: bundle.ibgeInset.stateName,
		stateGeom: bundle.ibgeInset.stateGeom,
		municipalities: bundle.ibgeInset.municipalities,
		primaryMunicipalityIbge: bundle.primaryMunicipalityIbge,
		primaryMunicipalityName: bundle.primaryMunicipalityName,
		aoiCenterLonLat: bundle.aoiCenterLonLat,
	});
	const html = await buildCartographicPlateHtml({
		bundle,
		frame: lockedFrame,
		paperFormat: params.paperFormat,
		t0PanelSvg,
		t1PanelSvg,
		ibgeInsetSvg,
		issuer: params.issuer,
		observations: params.observations,
		brand: await brandingService.loadBrandInfo(),
		visualBasemapSource: wayback?.source ?? null,
		datasetFingerprintSha256: params.datasetFingerprintSha256,
		emittedAt: params.emittedAt ?? new Date(),
	});
	const rendered = await renderHtmlToCartographicPdf(html, params.paperFormat);

	return {
		pdfBuffer: rendered.pdfBuffer,
		pdfSha256: rendered.pdfSha256,
		pdfSizeBytes: rendered.pdfSizeBytes,
		pngBuffer: rendered.pngBuffer,
		pngSha256: rendered.pngSha256,
		pngSizeBytes: rendered.pngSizeBytes,
		paperFormat: params.paperFormat,
		cartographicScale: lockedFrame.scaleDenominator,
		lockedFrame,
		blockedRequests: rendered.blockedRequests,
		bundle,
	};
}
