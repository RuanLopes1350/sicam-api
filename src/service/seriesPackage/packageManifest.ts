// Passo 5: manifesto do pacote (00_manifesto_serie.json): o que há dentro, hashes SHA-256 e custo de geração.
import type { SceneFrame } from '../../utils/geo/cartography/seriesImages.js';
import { countFeaturesNotReviewed } from '../../utils/geo/cartography/areaStatements.js';
import { sha256 } from '../seriesPackageFormat.js';
import type { FocusMode } from './sceneImages.js';
import type { LoadedSeries, PackageFile } from './packageTypes.js';

export interface ManifestInput {
	data: LoadedSeries;
	issuer: { fullName: string; registrationCode: string };
	emittedAt: Date;
	fingerprint: string;
	frame: SceneFrame;
	focus: FocusMode;
	scaleDenominator: number;
	pngScale: number;
	highRes: { items: unknown[]; notes: string[] };
	pdf: { sha256: string; sizeBytes: number };
	files: PackageFile[];
	sheetCount: number;
	timings: { loadMs: number; imagesMs: number; renderMs: number };
}

// Quantas marcações automáticas das comparações estão confirmadas e quantas ainda não foram revisadas
function reviewSummary(data: LoadedSeries) {
	const features = data.comparisons.flatMap((comparison) => comparison.bundle.activeFeatures);
	const notReviewed = countFeaturesNotReviewed(features);
	return { activeFeatures: features.length, confirmed: features.length - notReviewed, notReviewed };
}

export function buildManifest(input: ManifestInput): Record<string, unknown> {
	const { data, frame, files } = input;
	const { first, series } = data;
	return {
		schema: 'sicam.series-package.v1',
		generatedAt: input.emittedAt.toISOString(),
		issuer: input.issuer,
		case: { caseId: first.caseId, protocolCode: first.protocolCode, title: first.title, municipality: first.primaryMunicipalityName, uf: first.stateUf },
		series: {
			seriesId: data.seriesId,
			seriesNumber: series.seriesNumber,
			strategy: series.strategy,
			referenceYear: series.referenceYear,
			years: data.years,
			presetName: series.presetName,
			engineVersion: series.engineVersion,
			planSummary: series.planSummary ?? null,
		},
		highResolution: {
			source: 'CBERS-4A/WPM (INPE) e, na falta, Esri Wayback (World Imagery)',
			attribution: 'INPE (CBERS-4A). Esri, Maxar, Earthstar Geographics e comunidade de usuários GIS (Wayback)',
			processing:
				'Anos de 2023 em diante: imagem colorida de 2 m publicada pelo INPE (coleção fusionada), recortada na moldura. ' +
				'Anos de 2020 a 2022: o INPE publica a banda pancromática (2 m) e as cores (8 m) separadas; o SICAM as funde ' +
				'(injeção aditiva de detalhe da pancromática nas cores, com ajuste de contraste pelos percentis de 2% e 99,8%) e recorta na moldura. ' +
				'A estimativa de nuvem de cada item é automática e aproximada. A cena de cada item está identificada em sceneId.',
			items: input.highRes.items,
			notes: input.highRes.notes,
		},
		georeferencing: {
			crs: `EPSG:${first.utmSrid}`,
			note: 'PNGs avulsos compartilham a mesma moldura; cada um acompanha um .pgw (world file) para abrir georreferenciado em SIG.',
			frame: { bboxUtm: frame.bboxUtm, widthPx: frame.widthPx, heightPx: frame.heightPx, upscaleOverNative10m: frame.upscale, focus: input.focus },
			sheets: { paper: 'A4 paisagem', scale: input.scaleDenominator, pngScale: input.pngScale },
		},
		// Revisão das marcações automáticas no momento da emissão (não revisadas aparecem também na carta)
		featureReview: reviewSummary(data),
		fingerprintSha256: input.fingerprint,
		pdf: { path: '01_serie_relatorio.pdf', sha256: input.pdf.sha256, sizeBytes: input.pdf.sizeBytes },
		files: files.map((file) => ({ path: file.path, mimeType: file.mimeType, sizeBytes: file.buffer.byteLength, sha256: sha256(file.buffer) })),
		cost: {
			imagesPng: files.filter((file) => file.path.endsWith('.png')).length,
			sheets: input.sheetCount,
			loadMs: input.timings.loadMs,
			imagesMs: input.timings.imagesMs,
			renderMs: input.timings.renderMs,
		},
	};
}
