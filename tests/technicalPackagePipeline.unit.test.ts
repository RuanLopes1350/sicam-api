import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildRunTechnicalPackage } from '../src/utils/geo/cartography/technicalPackagePipeline.js';

// Banco, armazenamento, Chromium e os montadores de arquivo são de mentira.
// Aqui se confere só a ordem do orquestrador: baixar, conferir hash, montar, renderizar e empacotar.
const mocks = vi.hoisted(() => ({
	cartography: { findCartographyRunBundle: vi.fn() },
	exports: { findExportSupplementByRunId: vi.fn() },
	storage: { getPrivateObjectBytes: vi.fn() },
	render: vi.fn(),
	vectors: vi.fn(),
	fingerprint: vi.fn(),
	manifest: vi.fn(),
	zip: vi.fn(),
}));

vi.mock('../src/repository/cartographyRepository.js', () => ({ default: mocks.cartography }));
vi.mock('../src/repository/exportRepository.js', () => ({ default: mocks.exports }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/utils/geo/cartography/cartographyPipeline.js', () => ({ renderRunCartographicPlatePdf: mocks.render }));
vi.mock('../src/utils/geo/cartography/vectorExporters.js', () => ({ buildAllVectorAndTabularArtifacts: mocks.vectors }));
vi.mock('../src/utils/geo/cartography/manifestAndZipBuilder.js', () => ({
	computeDatasetFingerprintSha256: mocks.fingerprint,
	buildAuditManifestArtifact: mocks.manifest,
	buildDeterministicZipBuffer: mocks.zip,
}));

const RASTER_TYPES = ['t0_rgb', 't1_rgb', 't0_false_color', 't1_false_color', 'delta_ndvi_mask'] as const;
const IMAGE = Buffer.from('imagem-ficticia');
const IMAGE_SHA = createHash('sha256').update(IMAGE).digest('hex');
const stacMetadata = { isMultiTile: false, processingBaseline: '05.10', boaOffsetApplied: true };

function fakeBundle(overrides: Record<string, unknown> = {}) {
	const rastersByType = Object.fromEntries(RASTER_TYPES.map((type) => [type, { storageKey: `k/${type}`, storageBucket: 'b', sha256: IMAGE_SHA }]));
	return {
		runId: 'run-1', version: 1, caseId: 'case-1', protocolCode: 'SICAM-1', externalRef: null, title: 'Caso fictício',
		primaryMunicipalityName: 'Município', primaryMunicipalityIbge: '1100000', stateUf: 'RO', intersectedMunicipalities: [],
		aoiAreaHa: 10, utmSrid: 31980, aoiGeoJson: {}, damage: null, referencePoint: null,
		t0AcquiredAt: new Date('2023-07-01T00:00:00Z'), t1AcquiredAt: new Date('2024-07-01T00:00:00Z'),
		t0Provider: 'p', t1Provider: 'p', t0Collection: 'c', t1Collection: 'c', t0ItemIds: ['a'], t1ItemIds: ['b'],
		t0CloudPctAoi: 1, t1CloudPctAoi: 2, t0StacMetadata: stacMetadata, t1StacMetadata: stacMetadata,
		engineVersion: 'e', presetName: 'p', isCustomParams: false, algorithmParams: {}, seasonalityWarning: null,
		validAnalyzedHa: 10, cloudMaskedHa: 0, deforestationHa: 1, degradationHa: 0, regrowthHa: 0, stableHa: 9,
		rastersByType, ...overrides,
	};
}

const params = { runId: 'run-1', paperFormat: 'A3', observations: null, issuer: { id: 'u1', fullName: 'Analista', registrationCode: 'ANA-1' }, emittedAt: new Date('2026-12-17T10:00:00Z') } as never;

describe('pacote técnico da execução', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.cartography.findCartographyRunBundle.mockResolvedValue(fakeBundle());
		mocks.exports.findExportSupplementByRunId.mockResolvedValue({ aoiPerimeterM: 400, description: null, allFeatures: [] });
		mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: IMAGE });
		mocks.vectors.mockReturnValue([{ path: '02_dados/a.csv', mimeType: 'text/csv', buffer: Buffer.from('a') }]);
		mocks.fingerprint.mockReturnValue('fingerprint');
		mocks.render.mockResolvedValue({
			pdfBuffer: Buffer.from('pdf'), pdfSha256: 'pdfsha', pdfSizeBytes: 3, pngBuffer: Buffer.from('png'), pngSha256: 'pngsha', pngSizeBytes: 3,
			cartographicScale: 25000, blockedRequests: [],
		});
		mocks.manifest.mockReturnValue({ buffer: Buffer.from('{}'), manifest: { files: [] } });
		mocks.zip.mockResolvedValue({ zipBuffer: Buffer.from('zip'), zipSha256: 'zipsha', zipSizeBytes: 3 });
	});

	it('monta o pacote completo e avisa o andamento', async () => {
		const progress = vi.fn(async (_pct: number, _step: string) => undefined);

		const result = await buildRunTechnicalPackage({ ...(params as object), onProgress: progress } as never);

		expect(result).toMatchObject({ datasetFingerprintSha256: 'fingerprint', cartographicScale: 25000, zipSha256: 'zipsha', fileCount: 9 });
		expect(progress.mock.calls.map(([pct]) => pct)).toEqual([45, 65, 88]);
		expect(mocks.vectors.mock.calls[0]![0].referencePoint).toBeUndefined();
	});

	it('sem data de emissão informada, usa a data atual', async () => {
		const { emittedAt: _ignored, ...withoutDate } = params as unknown as Record<string, unknown>;

		const result = await buildRunTechnicalPackage(withoutDate as never);

		expect(Math.abs(result.emittedAt.getTime() - Date.now())).toBeLessThan(60_000);
	});

	it('leva o ponto de referência para os arquivos vetoriais quando existe', async () => {
		mocks.cartography.findCartographyRunBundle.mockResolvedValue(fakeBundle({ referencePoint: { lonLat: [-60, -12] } }));

		await buildRunTechnicalPackage(params);

		expect(mocks.vectors.mock.calls[0]![0].referencePoint).toEqual([-60, -12]);
	});

	it('falha quando a execução ou o complemento de exportação não existe', async () => {
		mocks.cartography.findCartographyRunBundle.mockResolvedValue(null);
		await expect(buildRunTechnicalPackage(params)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

		mocks.cartography.findCartographyRunBundle.mockResolvedValue(fakeBundle());
		mocks.exports.findExportSupplementByRunId.mockResolvedValue(null);
		await expect(buildRunTechnicalPackage(params)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('falha quando falta alguma imagem obrigatória', async () => {
		const bundle = fakeBundle();
		delete (bundle.rastersByType as Record<string, unknown>).t1_rgb;
		mocks.cartography.findCartographyRunBundle.mockResolvedValue(bundle);

		await expect(buildRunTechnicalPackage(params)).rejects.toMatchObject({ errorCode: 'ERR_RUN_NOT_REVIEWABLE' });
	});

	it('falha quando o hash de uma imagem guardada não confere', async () => {
		mocks.storage.getPrivateObjectBytes.mockResolvedValue({ buffer: Buffer.from('imagem adulterada') });

		await expect(buildRunTechnicalPackage(params)).rejects.toThrow('Divergência de integridade');
	});
});
