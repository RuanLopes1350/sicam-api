import type { PaperFormat, RasterType } from '../../../config/db/schema/enums.js';
import cartographyRepository, {
	type CartographyRunBundle,
} from '../../../repository/cartographyRepository.js';
import exportRepository from '../../../repository/exportRepository.js';
import { storageRepository } from '../../../repository/storageRepository.js';
import { sha256Hex } from '../../helpers/crypto.js';
import { DomainError } from '../../helpers/domainError.js';
import { renderRunCartographicPlatePdf } from './cartographyPipeline.js';
import {
	type AuditManifestV1,
	buildAuditManifestArtifact,
	buildDeterministicZipBuffer,
	computeDatasetFingerprintSha256,
	type ManifestFileEntry,
} from './manifestAndZipBuilder.js';
import { buildAllVectorAndTabularArtifacts } from './vectorExporters.js';

const REQUIRED_RASTER_TYPES: readonly RasterType[] = [
	't0_rgb',
	't1_rgb',
	't0_false_color',
	't1_false_color',
	'delta_ndvi_mask',
];

export interface BuildRunTechnicalPackageParams {
	runId: string;
	paperFormat: PaperFormat;
	observations: string | null;
	t0WaybackReleaseNum?: number | null;
	t1WaybackReleaseNum?: number | null;
	issuer: {
		id: string;
		fullName: string;
		registrationCode: string;
	};
	emittedAt?: Date;
	onProgress?: (progressPct: number, step: string) => Promise<void>;
}

export interface BuiltTechnicalPackageResult {
	bundle: CartographyRunBundle;
	emittedAt: Date;
	paperFormat: PaperFormat;
	cartographicScale: number;
	datasetFingerprintSha256: string;
	pdfBuffer: Buffer;
	pdfSha256: string;
	pdfSizeBytes: number;
	zipBuffer: Buffer;
	zipSha256: string;
	zipSizeBytes: number;
	auditManifest: AuditManifestV1;
	blockedRequests: string[];
	fileCount: number;
}

interface RasterFileEntry {
	path: string;
	mimeType: string;
	buffer: Buffer;
	sha256: string;
	sizeBytes: number;
}

// Baixa do armazenamento as 5 imagens de evidência e confere o SHA-256 de cada uma contra o que foi gravado na análise.
// Falta de imagem ou hash diferente interrompe a emissão: o pacote oficial não pode sair com evidência alterada.
async function downloadEvidenceRasters(bundle: CartographyRunBundle) {
	const missingTypes = REQUIRED_RASTER_TYPES.filter((type) => !bundle.rastersByType[type]);
	if (missingTypes.length > 0) {
		throw new DomainError(
			'ERR_RUN_NOT_REVIEWABLE',
			`Evidências raster obrigatórias ausentes para emissão do pacote técnico (${missingTypes.join(', ')}).`,
		);
	}

	const downloaded = await Promise.all(
		REQUIRED_RASTER_TYPES.map(async (assetType) => {
			const meta = bundle.rastersByType[assetType]!;
			const object = await storageRepository.getPrivateObjectBytes(meta.storageKey, meta.storageBucket);
			const actualSha = sha256Hex(object.buffer);
			if (actualSha !== meta.sha256) {
				throw new DomainError(
					'ERR_INTERNAL_SERVER_ERROR',
					`Divergência de integridade SHA-256 detectada no raster '${assetType}' armazenado.`,
				);
			}
			return { assetType, buffer: object.buffer, sha256: actualSha };
		}),
	);

	const rasterBuffers: Partial<Record<RasterType, Buffer>> = {};
	const rasterFileEntries: RasterFileEntry[] = [];
	for (const item of downloaded) {
		rasterBuffers[item.assetType] = item.buffer;
		rasterFileEntries.push({
			path: `04_rasters_evidencia/${item.assetType}.png`,
			mimeType: 'image/png',
			buffer: item.buffer,
			sha256: item.sha256,
			sizeBytes: item.buffer.byteLength,
		});
	}
	return { rasterBuffers, rasterFileEntries };
}

// Cena T0 ou T1 no formato usado pela impressão digital dos dados
function sceneSource(bundle: CartographyRunBundle, slot: 't0' | 't1') {
	return {
		provider: bundle[`${slot}Provider`],
		collection: bundle[`${slot}Collection`],
		itemIds: bundle[`${slot}ItemIds`],
		acquiredAt: bundle[`${slot}AcquiredAt`],
	};
}

// Cena T0 ou T1 no formato do manifesto de auditoria (data em texto ISO, nuvem e metadados do STAC)
function sceneProvenance(bundle: CartographyRunBundle, slot: 't0' | 't1') {
	const stac = bundle[`${slot}StacMetadata`];
	return {
		...sceneSource(bundle, slot),
		acquiredAt: bundle[`${slot}AcquiredAt`].toISOString(),
		aoiCloudPct: bundle[`${slot}CloudPctAoi`],
		isMultiTile: stac.isMultiTile,
		processingBaseline: stac.processingBaseline,
		boaOffsetApplied: stac.boaOffsetApplied,
	};
}

type RunSupplement = NonNullable<Awaited<ReturnType<typeof exportRepository.findExportSupplementByRunId>>>;
type VectorTabularArtifacts = ReturnType<typeof buildAllVectorAndTabularArtifacts>;

// Passo 2: CSV e camadas vetoriais (GeoJSON e KML) do caso e das feições
function buildVectorArtifacts(bundle: CartographyRunBundle, supplement: RunSupplement): VectorTabularArtifacts {
	return buildAllVectorAndTabularArtifacts(
		{
			caseId: bundle.caseId,
			protocolCode: bundle.protocolCode,
			externalRef: bundle.externalRef,
			title: bundle.title,
			primaryMunicipalityName: bundle.primaryMunicipalityName,
			stateUf: bundle.stateUf,
			aoiAreaHa: bundle.aoiAreaHa,
			aoiPerimeterM: supplement.aoiPerimeterM,
			utmSrid: bundle.utmSrid,
			aoiGeoJson: bundle.aoiGeoJson,
			damage: bundle.damage,
			referencePoint: bundle.referencePoint?.lonLat,
			runId: bundle.runId,
			version: bundle.version,
			t0AcquiredAt: bundle.t0AcquiredAt,
			t1AcquiredAt: bundle.t1AcquiredAt,
			engineVersion: bundle.engineVersion,
			presetName: bundle.presetName,
		},
		supplement.allFeatures,
	);
}

// Passo 3: lista (caminho, tipo, tamanho e SHA-256) de tudo que é analítico: vetores, tabelas e imagens de evidência
function listAnalyticalFiles(
	vectorArtifacts: VectorTabularArtifacts,
	rasterFileEntries: RasterFileEntry[],
): ManifestFileEntry[] {
	return [
		...vectorArtifacts.map((artifact) => ({
			path: artifact.path,
			mimeType: artifact.mimeType,
			sizeBytes: artifact.buffer.byteLength,
			sha256: sha256Hex(artifact.buffer),
		})),
		...rasterFileEntries.map((raster) => ({
			path: raster.path,
			mimeType: raster.mimeType,
			sizeBytes: raster.sizeBytes,
			sha256: raster.sha256,
		})),
	];
}

// Passo 4: impressão digital do conjunto de dados. Ela entra no PDF e no manifesto, e é calculada
// ANTES do PDF para não haver dependência circular (o PDF não pode conter o próprio hash).
function computeFingerprint(
	bundle: CartographyRunBundle,
	supplement: RunSupplement,
	analyticalFiles: ManifestFileEntry[],
): string {
	return computeDatasetFingerprintSha256({
		caseId: bundle.caseId,
		protocolCode: bundle.protocolCode,
		runId: bundle.runId,
		runVersion: bundle.version,
		utmSrid: bundle.utmSrid,
		engineVersion: bundle.engineVersion,
		presetName: bundle.presetName,
		isCustomParams: bundle.isCustomParams,
		algorithmParams: bundle.algorithmParams,
		t0: sceneSource(bundle, 't0'),
		t1: sceneSource(bundle, 't1'),
		features: supplement.allFeatures,
		analyticalFiles,
	});
}

type RenderedPlate = Awaited<ReturnType<typeof renderRunCartographicPlatePdf>>;

// Passo 6: manifesto de auditoria (quem emitiu, o caso, a análise, as cenas, as feições e o hash de cada arquivo do pacote)
function buildManifest(args: {
	params: BuildRunTechnicalPackageParams;
	bundle: CartographyRunBundle;
	supplement: RunSupplement;
	emittedAt: Date;
	renderedPdf: RenderedPlate;
	datasetFingerprintSha256: string;
	packageFiles: ManifestFileEntry[];
}) {
	const { params, bundle, supplement, renderedPdf } = args;
	return buildAuditManifestArtifact({
		generatedAt: args.emittedAt,
		issuer: params.issuer,
		caseInfo: {
			caseId: bundle.caseId,
			protocolCode: bundle.protocolCode,
			externalRef: bundle.externalRef,
			title: bundle.title,
			description: supplement.description,
			primaryMunicipalityIbge: bundle.primaryMunicipalityIbge,
			primaryMunicipalityName: bundle.primaryMunicipalityName,
			stateUf: bundle.stateUf,
			intersectedMunicipalities: bundle.intersectedMunicipalities,
			utmSrid: bundle.utmSrid,
			aoiAreaHa: bundle.aoiAreaHa,
			aoiPerimeterM: supplement.aoiPerimeterM,
		},
		runInfo: {
			runId: bundle.runId,
			version: bundle.version,
			presetName: bundle.presetName,
			isCustomParams: bundle.isCustomParams,
			algorithmParams: bundle.algorithmParams,
			engineVersion: bundle.engineVersion,
			seasonalityWarning: bundle.seasonalityWarning,
			validAnalyzedHa: bundle.validAnalyzedHa,
			cloudMaskedHa: bundle.cloudMaskedHa,
			deforestationHa: bundle.deforestationHa,
			degradationHa: bundle.degradationHa,
			regrowthHa: bundle.regrowthHa,
			stableHa: bundle.stableHa,
		},
		stacProvenance: { t0: sceneProvenance(bundle, 't0'), t1: sceneProvenance(bundle, 't1') },
		cartography: {
			paperFormat: params.paperFormat,
			cartographicScale: renderedPdf.cartographicScale,
			dpi: 300,
			observations: params.observations,
		},
		features: supplement.allFeatures,
		datasetFingerprintSha256: args.datasetFingerprintSha256,
		pdfSha256: renderedPdf.pdfSha256,
		packageFiles: args.packageFiles,
	});
}

// Orquestrador Completo API-10 (Spec Parte II Seção 7.2): Custódia SHA-256 sem dependência circular + PDF 300 DPI + ZIP determinístico.
// Receita: 1. baixar evidências, 2. vetores e tabelas, 3. lista de arquivos analíticos, 4. impressão digital,
// 5. PDF, 6. manifesto, 7. ZIP.
export async function buildRunTechnicalPackage(
	params: BuildRunTechnicalPackageParams,
): Promise<BuiltTechnicalPackageResult> {
	const emittedAt = params.emittedAt ?? new Date();

	const [bundle, supplement] = await Promise.all([
		cartographyRepository.findCartographyRunBundle(params.runId),
		exportRepository.findExportSupplementByRunId(params.runId),
	]);
	if (!bundle || !supplement) {
		throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Execução de análise não encontrada.');
	}

	const { rasterBuffers, rasterFileEntries } = await downloadEvidenceRasters(bundle);

	await params.onProgress?.(45, 'Gerando relatório CSV e camadas vetoriais GeoJSON/KML');
	const vectorArtifacts = buildVectorArtifacts(bundle, supplement);
	const analyticalFiles = listAnalyticalFiles(vectorArtifacts, rasterFileEntries);
	const datasetFingerprintSha256 = computeFingerprint(bundle, supplement, analyticalFiles);

	await params.onProgress?.(65, 'Renderizando Carta-Imagem 300 DPI no Chromium Offline');
	const renderedPdf = await renderRunCartographicPlatePdf({
		runId: params.runId,
		paperFormat: params.paperFormat,
		issuer: {
			fullName: params.issuer.fullName,
			registrationCode: params.issuer.registrationCode,
		},
		observations: params.observations,
		t0WaybackReleaseNum: params.t0WaybackReleaseNum,
		t1WaybackReleaseNum: params.t1WaybackReleaseNum,
		datasetFingerprintSha256,
		emittedAt,
		preloadedBundle: bundle,
		preloadedRasterBuffers: rasterBuffers,
	});

	const pdfPath = '01_carta_imagem_comparativa.pdf';
	const pngPath = '01_carta_imagem_comparativa.png';
	const packageFiles: ManifestFileEntry[] = [
		{ path: pdfPath, mimeType: 'application/pdf', sizeBytes: renderedPdf.pdfSizeBytes, sha256: renderedPdf.pdfSha256 },
		{ path: pngPath, mimeType: 'image/png', sizeBytes: renderedPdf.pngSizeBytes, sha256: renderedPdf.pngSha256 },
		...analyticalFiles,
	];
	const manifestArtifact = buildManifest({
		params,
		bundle,
		supplement,
		emittedAt,
		renderedPdf,
		datasetFingerprintSha256,
		packageFiles,
	});

	await params.onProgress?.(88, 'Empacotando arquivo técnico .zip e selando hashes SHA-256');
	const zipEntries = [
		{ path: pdfPath, buffer: renderedPdf.pdfBuffer },
		{ path: pngPath, buffer: renderedPdf.pngBuffer },
		...vectorArtifacts.map((artifact) => ({ path: artifact.path, buffer: artifact.buffer })),
		...rasterFileEntries.map((raster) => ({ path: raster.path, buffer: raster.buffer })),
		{ path: '05_manifesto_auditoria.json', buffer: manifestArtifact.buffer },
	];
	const { zipBuffer, zipSha256, zipSizeBytes } = await buildDeterministicZipBuffer(zipEntries, emittedAt);

	return {
		bundle,
		emittedAt,
		paperFormat: params.paperFormat,
		cartographicScale: renderedPdf.cartographicScale,
		datasetFingerprintSha256,
		pdfBuffer: renderedPdf.pdfBuffer,
		pdfSha256: renderedPdf.pdfSha256,
		pdfSizeBytes: renderedPdf.pdfSizeBytes,
		zipBuffer,
		zipSha256,
		zipSizeBytes,
		auditManifest: manifestArtifact.manifest,
		blockedRequests: renderedPdf.blockedRequests,
		fileCount: zipEntries.length,
	};
}
