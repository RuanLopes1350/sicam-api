import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SeriesExportService } from '../src/service/seriesExportService.js';

// Todas as dependências (banco, fila, pacote, armazenamento e imagens CBERS) são de mentira
const mocks = vi.hoisted(() => ({
	exportRepo: {
		findById: vi.fn(), markProcessing: vi.fn(), markReady: vi.fn(), markFailed: vi.fn(),
		hasActiveForSeries: vi.fn(), create: vi.fn(), listBySeries: vi.fn(), findForDownload: vi.fn(),
	},
	seriesRepo: { findDetailById: vi.fn() },
	runRepo: { countUnreviewedFeatures: vi.fn() },
	caseRepo: { findEmissionFields: vi.fn(), findSpatialEnvelopeById: vi.fn() },
	exportRepository: { findIssuerById: vi.fn() },
	events: { enqueueSeriesExportJob: vi.fn() },
	audit: { insert: vi.fn() },
	storage: { putPrivateObject: vi.fn(), getPrivateObjectStream: vi.fn() },
	buildSeriesPackage: vi.fn(),
	cbers: { listOptions: vi.fn() },
	emission: vi.fn(),
	reviewed: vi.fn(),
	withTransaction: vi.fn(),
	logger: { warn: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: mocks.withTransaction }));
vi.mock('../src/config/loggerConfig.js', () => ({ logger: mocks.logger }));
vi.mock('../src/repository/seriesExportRepository.js', () => ({ default: mocks.exportRepo }));
vi.mock('../src/repository/seriesRepository.js', () => ({ default: mocks.seriesRepo }));
vi.mock('../src/repository/runRepository.js', () => ({ default: mocks.runRepo }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.caseRepo }));
vi.mock('../src/repository/exportRepository.js', () => ({ default: mocks.exportRepository }));
vi.mock('../src/repository/runEventsRepository.js', () => ({ default: mocks.events }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/service/seriesPackageBuilder.js', () => ({ buildSeriesPackage: mocks.buildSeriesPackage }));
vi.mock('../src/service/cbersImageService.js', () => ({ default: mocks.cbers, buildCbersFrameRequest: () => ({ fake: 'request' }) }));
vi.mock('../src/utils/validation/emissionRules.js', () => ({ assertReadyForEmission: mocks.emission, assertDetectionsReviewed: mocks.reviewed }));
vi.mock('../src/utils/geo/cartography/plateAnnex.js', () => ({
	listPerimeterVertices: () => [{ e: 100, n: 200 }, { e: 300, n: 400 }],
}));

const SERIES_ID = '11111111-1111-4111-8111-111111111111';
const EXPORT_ID = '22222222-2222-4222-8222-222222222222';
const actor = { id: 'user-1' } as never;
const ctx = { correlationId: 'corr-1', ipAddress: '127.0.0.1', userAgent: 'teste' } as never;

const detail = (overrides: { seriesStatus?: string; runStatuses?: string[]; epochs?: unknown[] } = {}) => ({
	series: { caseId: 'case-1', status: overrides.seriesStatus ?? 'ready', referenceYear: 2024 },
	runs: (overrides.runStatuses ?? ['frozen', 'ready_for_review']).map((status, index) => ({ runId: `run-${index + 1}`, status })),
	epochs: overrides.epochs ?? [],
});

describe('serviço de exportação da série', () => {
	let service: SeriesExportService;

	beforeEach(() => {
		vi.resetAllMocks();
		service = new SeriesExportService();
		mocks.seriesRepo.findDetailById.mockResolvedValue(detail());
		mocks.caseRepo.findEmissionFields.mockResolvedValue({});
		mocks.runRepo.countUnreviewedFeatures.mockResolvedValue(0);
		mocks.exportRepo.hasActiveForSeries.mockResolvedValue(false);
		mocks.exportRepo.create.mockResolvedValue({ id: EXPORT_ID, status: 'queued' });
	});

	describe('pedido de exportação', () => {
		it('cria o pedido e enfileira, usando os padrões quando o corpo vem vazio', async () => {
			const result = await service.requestExport({ seriesId: SERIES_ID }, undefined, actor, ctx);

			expect(mocks.exportRepo.create).toHaveBeenCalledWith({ seriesId: SERIES_ID, upscale: 4, focus: 'aoi', mainImage: 'auto', requestedBy: 'user-1' });
			expect(mocks.events.enqueueSeriesExportJob).toHaveBeenCalledWith({ exportId: EXPORT_ID, seriesId: SERIES_ID, correlationId: 'corr-1' });
			expect(result).toEqual({ exportId: EXPORT_ID, seriesId: SERIES_ID, status: 'queued', statusUrl: `/api/v1/series/${SERIES_ID}/exports` });
		});

		it('recusa série inexistente, em andamento, com comparação pendente ou sem nenhuma pronta', async () => {
			mocks.seriesRepo.findDetailById.mockResolvedValueOnce(null);
			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

			mocks.seriesRepo.findDetailById.mockResolvedValueOnce(detail({ seriesStatus: 'running' }));
			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RUN_NOT_REVIEWABLE' });

			mocks.seriesRepo.findDetailById.mockResolvedValueOnce(detail({ runStatuses: ['frozen', 'running'] }));
			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toThrow('1 de 2 comparações concluídas');

			mocks.seriesRepo.findDetailById.mockResolvedValueOnce(detail({ runStatuses: [] }));
			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toThrow('ainda não tem comparações concluídas');
		});

		it('conta as marcações sem revisão de todas as comparações e repassa a decisão do analista', async () => {
			mocks.runRepo.countUnreviewedFeatures.mockResolvedValue(3);

			await service.requestExport({ seriesId: SERIES_ID }, { acknowledgeUnreviewed: true }, actor, ctx);

			expect(mocks.runRepo.countUnreviewedFeatures).toHaveBeenCalledWith(['run-1', 'run-2']);
			expect(mocks.reviewed).toHaveBeenCalledWith(3, true);
		});

		it('não cria o pedido quando a regra de revisão recusa', async () => {
			mocks.reviewed.mockImplementation(() => {
				throw new Error('marcações sem revisão');
			});

			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toThrow('marcações sem revisão');
			expect(mocks.reviewed).toHaveBeenCalledWith(0, false);
			expect(mocks.exportRepo.create).not.toHaveBeenCalled();
		});

		it('recusa quando já existe exportação ativa', async () => {
			mocks.exportRepo.hasActiveForSeries.mockResolvedValue(true);

			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_CONCURRENT_JOBS_LIMIT' });
		});

		it('se não conseguir enfileirar, marca o pedido como falho e repassa o erro', async () => {
			mocks.events.enqueueSeriesExportJob.mockRejectedValue(new Error('redis fora'));

			await expect(service.requestExport({ seriesId: SERIES_ID }, {}, actor, ctx)).rejects.toThrow('redis fora');
			expect(mocks.exportRepo.markFailed).toHaveBeenCalledWith(EXPORT_ID, 'ERR_INTERNAL_SERVER_ERROR', 'Falha ao enfileirar a exportação.');
		});
	});

	it('lista as exportações convertendo as datas', async () => {
		const queuedAt = new Date('2026-12-17T10:00:00Z');
		const base = { id: EXPORT_ID, seriesId: SERIES_ID, status: 'ready', upscale: 4, focus: 'aoi', mainImage: 'auto', fileCount: 3, pdfSizeBytes: 1, pdfSha256: 'a', zipSizeBytes: 2, zipSha256: 'b', errorCode: null, errorDetail: null, queuedAt };
		mocks.exportRepo.listBySeries.mockResolvedValue([{ ...base, finishedAt: new Date('2026-12-17T11:00:00Z') }, { ...base, finishedAt: null }]);

		const { items } = await service.listExports({ seriesId: SERIES_ID });

		expect(items.map((item) => item.finishedAt)).toEqual(['2026-12-17T11:00:00.000Z', null]);
		expect(items[0]!.queuedAt).toBe('2026-12-17T10:00:00.000Z');
	});

	describe('opções de imagem principal', () => {
		const envelope = { aoiGeoJson: {}, utmSrid: 31980 };
		const image = { sceneId: 'CBERS_4A_1', acquiredAt: '2024-07-10', validPct: 93.456, png: Buffer.from('png') };

		it('usa a data da cena de referência e devolve miniaturas em base64', async () => {
			mocks.seriesRepo.findDetailById.mockResolvedValue(detail({ epochs: [{ year: 2024, acquiredAt: new Date('2024-08-02T10:00:00Z') }] }));
			mocks.caseRepo.findSpatialEnvelopeById.mockResolvedValue(envelope);
			mocks.cbers.listOptions.mockResolvedValue([image]);

			const { items } = await service.listMainImageOptions({ seriesId: SERIES_ID });

			expect(mocks.cbers.listOptions).toHaveBeenCalledWith({ request: { fake: 'request' }, targetDate: '2024-08-02' });
			expect(items).toEqual([{ sceneId: 'CBERS_4A_1', acquiredAt: '2024-07-10', coveragePct: 93.5, thumbnailDataUri: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }]);
		});

		it('sem cena de referência usa 15 de julho do ano de referência', async () => {
			mocks.caseRepo.findSpatialEnvelopeById.mockResolvedValue(envelope);
			mocks.cbers.listOptions.mockResolvedValue([]);

			await service.listMainImageOptions({ seriesId: SERIES_ID });

			expect(mocks.cbers.listOptions).toHaveBeenCalledWith(expect.objectContaining({ targetDate: '2024-07-15' }));
		});

		it('recusa série ou caso inexistente', async () => {
			mocks.seriesRepo.findDetailById.mockResolvedValueOnce(null);
			await expect(service.listMainImageOptions({ seriesId: SERIES_ID })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

			mocks.caseRepo.findSpatialEnvelopeById.mockResolvedValue(null);
			await expect(service.listMainImageOptions({ seriesId: SERIES_ID })).rejects.toThrow('Caso de análise não encontrado');
		});
	});

	describe('trabalho do worker', () => {
		const exportRow = { id: EXPORT_ID, seriesId: SERIES_ID, status: 'queued', requestedBy: 'user-1', upscale: 4, focus: 'aoi', mainImage: 'auto' };
		const pkg = {
			caseId: 'case-1', protocolCode: 'CI-2026-000001', seriesNumber: 2, fileCount: 7, manifest: { ok: true },
			pdfBuffer: Buffer.from('pdf'), pdfSha256: 'pdfhash', zipBuffer: Buffer.from('zipzip'), zipSha256: 'ziphash',
		};

		beforeEach(() => {
			mocks.exportRepo.findById.mockResolvedValue(exportRow);
			mocks.exportRepository.findIssuerById.mockResolvedValue({ fullName: 'Analista Teste', registrationCode: 'ANA-1' });
			mocks.buildSeriesPackage.mockResolvedValue(pkg);
			mocks.storage.putPrivateObject.mockImplementation(async ({ key }: { key: string }) => ({ key, bucket: 'bucket-1' }));
			mocks.withTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work('tx'));
		});

		it('gera o pacote, guarda PDF e ZIP, marca como pronto e registra auditoria', async () => {
			await service.processExportJob(EXPORT_ID, 'corr-9');

			expect(mocks.exportRepo.markProcessing).toHaveBeenCalledWith(EXPORT_ID);
			const keys = mocks.storage.putPrivateObject.mock.calls.map(([arg]) => arg.key);
			expect(keys).toEqual([
				`cases/case-1/series/${SERIES_ID}/exports/${EXPORT_ID}/SERIE_CI-2026-000001_s2.pdf`,
				`cases/case-1/series/${SERIES_ID}/exports/${EXPORT_ID}/PACOTE_SERIE_CI-2026-000001_s2.zip`,
			]);
			expect(mocks.exportRepo.markReady).toHaveBeenCalledWith(EXPORT_ID, expect.objectContaining({ storageBucket: 'bucket-1', fileCount: 7, pdfSizeBytes: 3, zipSizeBytes: 6 }), 'tx');
			expect(mocks.audit.insert).toHaveBeenCalledWith(expect.objectContaining({ action: 'series_export_generated', correlationId: 'corr-9' }), 'tx');
		});

		it('ignora pedido inexistente (com aviso) e pedido já pronto', async () => {
			mocks.exportRepo.findById.mockResolvedValueOnce(null);
			await service.processExportJob(EXPORT_ID, 'c');
			expect(mocks.logger.warn).toHaveBeenCalled();

			mocks.exportRepo.findById.mockResolvedValueOnce({ ...exportRow, status: 'ready' });
			await service.processExportJob(EXPORT_ID, 'c');

			expect(mocks.exportRepo.markProcessing).not.toHaveBeenCalled();
		});

		it('falha se o operador que pediu não existe mais', async () => {
			mocks.exportRepository.findIssuerById.mockResolvedValue(null);

			await expect(service.processExportJob(EXPORT_ID, 'c')).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		});

		it('registra a falha do trabalho', async () => {
			await service.onExportFailed(EXPORT_ID, 'ERR_X', 'mensagem');

			expect(mocks.exportRepo.markFailed).toHaveBeenCalledWith(EXPORT_ID, 'ERR_X', 'mensagem');
		});
	});

	describe('download', () => {
		const ready = {
			exp: { status: 'ready', seriesId: SERIES_ID, zipStorageKey: 'zip-key', pdfStorageKey: 'pdf-key', pdfSha256: 'pdfhash', zipSha256: 'ziphash', pdfSizeBytes: 10, zipSizeBytes: null, storageBucket: null },
			protocolCode: 'CI-2026-000001', seriesNumber: 2, caseId: 'case-1',
		};

		beforeEach(() => {
			mocks.exportRepo.findForDownload.mockResolvedValue(ready);
			mocks.storage.getPrivateObjectStream.mockResolvedValue({ stream: 'STREAM' });
		});

		it('entrega o PDF ou o ZIP com nome, hash e auditoria', async () => {
			const pdf = await service.downloadArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx);
			const zip = await service.downloadArtifact({ exportId: EXPORT_ID }, { artifact: 'zip' }, actor, ctx);

			expect(pdf).toEqual({ stream: 'STREAM', contentType: 'application/pdf', sizeBytes: 10, sha256: 'pdfhash', fileName: 'SERIE_CI-2026-000001_s2.pdf' });
			expect(zip).toMatchObject({ contentType: 'application/zip', sizeBytes: undefined, sha256: 'ziphash', fileName: 'PACOTE_SERIE_CI-2026-000001_s2.zip' });
			expect(mocks.storage.getPrivateObjectStream).toHaveBeenCalledWith('pdf-key', undefined);
			expect(mocks.audit.insert).toHaveBeenCalledTimes(2);
		});

		it('exige dizer qual arquivo baixar', async () => {
			await expect(service.downloadArtifact({ exportId: EXPORT_ID }, undefined, actor, ctx)).rejects.toThrow();
		});

		it('recusa exportação inexistente ou que ainda não está pronta', async () => {
			mocks.exportRepo.findForDownload.mockResolvedValueOnce(null);
			await expect(service.downloadArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx)).rejects.toThrow('Exportação da série não encontrada');

			mocks.exportRepo.findForDownload.mockResolvedValueOnce({ ...ready, exp: { ...ready.exp, status: 'processing' } });
			await expect(service.downloadArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx)).rejects.toThrow('ainda não está disponível');

			mocks.exportRepo.findForDownload.mockResolvedValueOnce({ ...ready, exp: { ...ready.exp, zipStorageKey: null } });
			await expect(service.downloadArtifact({ exportId: EXPORT_ID }, { artifact: 'pdf' }, actor, ctx)).rejects.toThrow('ainda não está disponível');
		});
	});
});
