import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportService } from '../src/service/exportService.js';
import { DomainError } from '../src/utils/helpers/domainError.js';

// Banco, fila e armazenamento são de mentira: aqui só se testa o que o serviço decide com as respostas deles
const mocks = vi.hoisted(() => ({
	exports: {
		lockRunForExport: vi.fn(), markRunExporting: vi.fn(), revertRunFromExportingToReview: vi.fn(), findExportMetadataByRunId: vi.fn(),
		findExportForDownloadById: vi.fn(), verifyArtifactBySha256: vi.fn(),
	},
	audit: { insert: vi.fn() },
	runs: { countUnreviewedFeatures: vi.fn() },
	cases: { findEmissionFields: vi.fn() },
	events: { enqueueCartographyExportJob: vi.fn() },
	storage: { getPrivateObjectStream: vi.fn() },
	emission: { assertReadyForEmission: vi.fn(), assertDetectionsReviewed: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})) }));
vi.mock('../src/repository/exportRepository.js', () => ({ default: mocks.exports }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));
vi.mock('../src/repository/runRepository.js', () => ({ default: mocks.runs }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.cases }));
vi.mock('../src/repository/runEventsRepository.js', () => ({ default: mocks.events }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/utils/validation/emissionRules.js', () => mocks.emission);

const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const EXPORT_ID = '1c2c7e4f-6b2b-4d64-8e6c-7d6d1b4a3b21';
const SHA = 'a'.repeat(64);
const actor = { id: 'u1' } as never;
const ctx = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr' } as never;

let service: ExportService;
beforeEach(() => {
	service = new ExportService({ enqueueExportJobFn: vi.fn(async () => 'job') });
	mocks.exports.lockRunForExport.mockResolvedValue({ status: 'ready_for_review', hasExport: false, caseId: 'case-1' });
	mocks.runs.countUnreviewedFeatures.mockResolvedValue(0);
});
afterEach(() => vi.clearAllMocks());

describe('pedido de exportação', () => {
	it('marca a execução como exportando, audita e enfileira com as observações limpas', async () => {
		const enqueue = vi.fn(async () => 'job');
		service.setAdaptersForTesting({ enqueueExportJobFn: enqueue });

		const result = await service.requestExport({ runId: RUN_ID }, { observations: '  vistoria feita  ', t0WaybackReleaseNum: 5 }, actor, ctx);

		expect(result).toEqual({ runId: RUN_ID, status: 'exporting', eventsUrl: `/api/v1/runs/${RUN_ID}/events` });
		expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ paperFormat: 'A3', observations: 'vistoria feita', t0WaybackReleaseNum: 5, t1WaybackReleaseNum: null }));
		expect(mocks.audit.insert.mock.calls[0]![0].metadata.hasObservations).toBe(true);
	});

	it('confere as marcações sem revisão da execução e registra na auditoria se o analista aceitou emitir assim', async () => {
		mocks.runs.countUnreviewedFeatures.mockResolvedValue(5);

		await service.requestExport({ runId: RUN_ID }, { acknowledgeUnreviewed: true }, actor, ctx);

		expect(mocks.runs.countUnreviewedFeatures).toHaveBeenCalledWith([RUN_ID], expect.anything());
		expect(mocks.emission.assertDetectionsReviewed).toHaveBeenCalledWith(5, true);
		expect(mocks.audit.insert.mock.calls[0]![0].metadata).toMatchObject({ unreviewedFeatureCount: 5, acknowledgedUnreviewed: true });
	});

	it('quando a regra de revisão recusa, a execução não vai para exportando', async () => {
		mocks.emission.assertDetectionsReviewed.mockImplementationOnce(() => {
			throw new DomainError('ERR_EMISSION_BLOCKED', 'marcações sem revisão');
		});

		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_EMISSION_BLOCKED' });
		expect(mocks.exports.markRunExporting).not.toHaveBeenCalled();
	});

	it('aceita pedido sem corpo e observações vazias; sem fila própria usa a fila do Redis', async () => {
		const standard = new ExportService();
		service.setAdaptersForTesting({});
		mocks.events.enqueueCartographyExportJob.mockResolvedValue('job');

		await standard.requestExport({ runId: RUN_ID }, undefined, actor, ctx);
		await standard.requestExport({ runId: RUN_ID }, { observations: '   ' }, actor, ctx);
		await standard.requestExport({ runId: RUN_ID }, { observations: null }, actor, ctx);

		expect(mocks.events.enqueueCartographyExportJob).toHaveBeenCalledTimes(3);
		expect(mocks.events.enqueueCartographyExportJob.mock.calls[1]![0].observations).toBeNull();
	});

	it('recusa execução inexistente, já congelada ou fora de revisão', async () => {
		mocks.exports.lockRunForExport.mockResolvedValueOnce(null);
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

		mocks.exports.lockRunForExport.mockResolvedValueOnce({ status: 'frozen', hasExport: true, caseId: 'c' });
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RUN_FROZEN' });

		mocks.exports.lockRunForExport.mockResolvedValueOnce({ status: 'ready_for_review', hasExport: true, caseId: 'c' });
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RUN_FROZEN' });

		mocks.exports.lockRunForExport.mockResolvedValueOnce({ status: 'queued', hasExport: false, caseId: 'c' });
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RUN_NOT_REVIEWABLE' });
	});

	it('quando a fila falha, devolve a execução para revisão e avisa a indisponibilidade', async () => {
		service.setAdaptersForTesting({ enqueueExportJobFn: vi.fn(async () => { throw new Error('redis caiu'); }) });
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_SERVICE_UNAVAILABLE' });
		expect(mocks.exports.revertRunFromExportingToReview).toHaveBeenCalledWith(RUN_ID, 'ERR_QUEUE_ENQUEUE_FAILED', expect.any(String));

		service.setAdaptersForTesting({ enqueueExportJobFn: vi.fn(async () => { throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'x'); }) });
		await expect(service.requestExport({ runId: RUN_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});

describe('consulta e download do pacote', () => {
	const pkg = {
		exportId: EXPORT_ID, runId: RUN_ID, caseId: 'c', protocolCode: 'CI-1', runVersion: 2, storageBucket: 'b',
		pdfStorageKey: 'p.pdf', pdfSha256: 'h1', pdfSizeBytes: 10, zipStorageKey: 'p.zip', zipSha256: 'h2', zipSizeBytes: 20,
	};

	it('devolve os metadados com os endereços de download, ou avisa que ainda não foi emitido', async () => {
		mocks.exports.findExportMetadataByRunId.mockResolvedValueOnce({ ...pkg, generatedAt: new Date('2024-01-01T00:00:00Z'), issuerId: 'u', issuerFullName: 'F', issuerRegistrationCode: '1' });
		const meta = await service.getRunExportMetadata({ runId: RUN_ID });
		expect(meta.downloads.pdfUrl).toBe(`/api/v1/exports/${EXPORT_ID}/download?artifact=pdf`);
		expect(meta.generatedAt).toBe('2024-01-01T00:00:00.000Z');

		mocks.exports.findExportMetadataByRunId.mockResolvedValueOnce(null);
		await expect(service.getRunExportMetadata({ runId: RUN_ID })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('audita antes de abrir o arquivo e escolhe PDF ou ZIP', async () => {
		mocks.exports.findExportForDownloadById.mockResolvedValue(pkg);
		const stream = Readable.from(['x']);
		mocks.storage.getPrivateObjectStream.mockResolvedValue({ stream });

		const pdf = await service.downloadExportArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx);
		const zip = await service.downloadExportArtifact({ exportId: EXPORT_ID }, { artifact: 'zip' }, actor, ctx);
		await service.downloadExportArtifact({ exportId: EXPORT_ID }, undefined, actor, ctx).catch(() => undefined);

		expect(pdf).toMatchObject({ contentType: 'application/pdf', sha256: 'h1', fileName: 'CARTA_IMAGEM_CI-1_v2.pdf' });
		expect(zip).toMatchObject({ contentType: 'application/zip', sha256: 'h2', fileName: 'PACOTE_CI-1_v2.zip' });
		expect(mocks.audit.insert.mock.invocationCallOrder[0]).toBeLessThan(mocks.storage.getPrivateObjectStream.mock.invocationCallOrder[0]!);
	});

	it('não encontra pacote inexistente', async () => {
		mocks.exports.findExportForDownloadById.mockResolvedValue(null);

		await expect(service.downloadExportArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});

describe('verificação de integridade', () => {
	const matched = (overrides: object = {}) => ({
		exportId: EXPORT_ID, matchedArtifact: 'pdf', protocolCode: 'CI-1', title: 't', primaryMunicipalityName: 'Porto Velho', stateUf: 'RO ', runVersion: 1,
		t0AcquiredAt: new Date('2020-01-01T00:00:00Z'), t1AcquiredAt: new Date('2024-01-01T00:00:00Z'), deforestationHa: '3.5', regrowthHa: null,
		cartographicScale: 25000, paperFormat: 'A3', generatedAt: new Date('2024-02-01T00:00:00Z'), issuerFullName: 'F', issuerRegistrationCode: '1', ...overrides,
	});

	it('reconhece o hash e monta o município de acordo com o que existe', async () => {
		mocks.exports.verifyArtifactBySha256.mockResolvedValueOnce(matched());
		const full = await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx);
		expect(full).toMatchObject({ verified: true, record: { municipality: 'Porto Velho - RO', deforestationHa: 3.5, regrowthHa: 0 } });

		mocks.exports.verifyArtifactBySha256.mockResolvedValueOnce(matched({ stateUf: null }));
		expect((await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx)).record!.municipality).toBe('Porto Velho');

		mocks.exports.verifyArtifactBySha256.mockResolvedValueOnce(matched({ primaryMunicipalityName: null }));
		expect((await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx)).record!.municipality).toBe('RO');

		mocks.exports.verifyArtifactBySha256.mockResolvedValueOnce(matched({ primaryMunicipalityName: null, stateUf: null }));
		expect((await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx)).record!.municipality).toBe('N/A');

		mocks.exports.verifyArtifactBySha256.mockResolvedValueOnce(matched({ deforestationHa: undefined }));
		expect((await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx)).record!.deforestationHa).toBe(0);
	});

	it('hash desconhecido volta como não verificado, e a consulta fica auditada', async () => {
		mocks.exports.verifyArtifactBySha256.mockResolvedValue(null);

		const result = await service.verifyIntegrityByJson({ sha256: SHA }, actor, ctx);

		expect(result).toEqual({ verified: false, matchedArtifact: null, sha256: SHA, record: null });
		expect(mocks.audit.insert.mock.calls[0]![0]).toMatchObject({ entityId: null, metadata: { verified: false, verificationMode: 'json_hash' } });
	});

	describe('arquivo enviado', () => {
		const upload = (chunks: Array<Buffer | string>, truncated = false) =>
			({ filename: 'carta.pdf', mimetype: 'application/pdf', file: Object.assign(Readable.from(chunks), { truncated }) }) as never;

		it('calcula o hash em fluxo e registra o nome e o tamanho', async () => {
			mocks.exports.verifyArtifactBySha256.mockResolvedValue(null);

			const result = await service.verifyIntegrityByStream(upload([Buffer.from('ab'), 'cd']), actor, ctx);

			expect(result.sha256).toHaveLength(64);
			expect(mocks.audit.insert.mock.calls[0]![0].metadata).toMatchObject({ fileName: 'carta.pdf', byteLength: 4, verificationMode: 'multipart_stream' });
		});

		it('recusa arquivo grande demais (cortado) e arquivo vazio', async () => {
			await expect(service.verifyIntegrityByStream(upload([Buffer.from('ab')], true), actor, ctx)).rejects.toMatchObject({ statusCode: 413 });
			await expect(service.verifyIntegrityByStream(upload([]), actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
		});
	});
});
