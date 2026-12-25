import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SeriesExportService } from '../src/service/seriesExportService.js';
import { ImageReviewRequiredError } from '../src/utils/helpers/imageReviewRequired.js';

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
	events: { enqueueSeriesExportJob: vi.fn(), getSeriesExportProgress: vi.fn() },
	audit: { insert: vi.fn() },
	storage: { putPrivateObject: vi.fn(), getPrivateObjectStream: vi.fn() },
	buildSeriesPackage: vi.fn(),
	reviews: { listBySeries: vi.fn(), addMissing: vi.fn(), decide: vi.fn() },
	cbers: { listOptions: vi.fn() },
	emission: vi.fn(),
	reviewed: vi.fn(),
	withTransaction: vi.fn(),
	logger: { warn: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: mocks.withTransaction }));
vi.mock('../src/config/loggerConfig.js', () => ({ logger: mocks.logger }));
vi.mock('../src/repository/seriesExportRepository.js', () => ({ default: mocks.exportRepo }));
vi.mock('../src/repository/seriesImageReviewRepository.js', () => ({ default: mocks.reviews }));
vi.mock('../src/repository/seriesRepository.js', () => ({ default: mocks.seriesRepo }));
vi.mock('../src/repository/runRepository.js', () => ({ default: mocks.runRepo }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.caseRepo }));
vi.mock('../src/repository/exportRepository.js', () => ({ default: mocks.exportRepository }));
vi.mock('../src/repository/runEventsRepository.js', () => ({ default: mocks.events }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/service/seriesPackageBuilder.js', () => ({ buildSeriesPackage: mocks.buildSeriesPackage }));
vi.mock('../src/service/cbersImageService.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/service/cbersImageService.js')>()),
	default: mocks.cbers,
	buildCbersFrameRequest: () => ({ fake: 'request' }),
}));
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
		mocks.reviews.listBySeries.mockResolvedValue([]);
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

	it('mostra o andamento só das exportações que ainda estão na fila ou sendo geradas', async () => {
		const row = (id: string, status: string) => ({ id, status, queuedAt: new Date('2026-12-17T10:00:00Z'), finishedAt: null });
		mocks.exportRepo.listBySeries.mockResolvedValue([row('fila', 'queued'), row('gerando', 'processing'), row('pronta', 'ready'), row('falha', 'failed')]);
		mocks.events.getSeriesExportProgress.mockImplementation(async (id: string) => (id === 'gerando' ? { pct: 45, step: 'Baixando a imagem de 2021 (2 de 6)' } : null));

		const { items } = await service.listExports({ seriesId: SERIES_ID });

		expect(items.map((item) => item.progress)).toEqual([null, { pct: 45, step: 'Baixando a imagem de 2021 (2 de 6)' }, null, null]);
		expect(mocks.events.getSeriesExportProgress.mock.calls.map(([id]) => id)).toEqual(['fila', 'gerando']);
	});

	describe('conferência de nuvem', () => {
		const REVIEW_ID = '33333333-3333-4333-8333-333333333333';
		const row = { id: REVIEW_ID, year: 2022, sceneId: 'cena-a', acquiredAt: '2022-08-05', cloudPct: '12.6', thumbnailPng: 'bWluaQ==', decision: null };
		const item = { id: REVIEW_ID, year: 2022, acquiredAt: '2022-08-05', cloudPct: 12.6, thumbnailDataUri: 'data:image/png;base64,bWluaQ==', decision: null };

		it('lista as imagens em dúvida', async () => {
			mocks.reviews.listBySeries.mockResolvedValue([row]);

			expect(await service.listImageReviews({ seriesId: SERIES_ID })).toEqual({ items: [item] });
		});

		it('registra a resposta com auditoria', async () => {
			mocks.reviews.decide.mockResolvedValue({ ...row, decision: 'rejected' });

			const result = await service.decideImageReview({ seriesId: SERIES_ID, reviewId: REVIEW_ID }, { decision: 'rejected' }, actor, ctx);

			expect(mocks.reviews.decide).toHaveBeenCalledWith({ seriesId: SERIES_ID, reviewId: REVIEW_ID, decision: 'rejected', decidedBy: 'user-1' });
			expect(mocks.audit.insert).toHaveBeenCalledWith(expect.objectContaining({ action: 'series_image_reviewed', metadata: { year: 2022, sceneId: 'cena-a', cloudPct: 12.6, decision: 'rejected' } }));
			expect(result).toEqual({ ...item, decision: 'rejected' });
		});

		it('imagem inexistente ou de outra série dá não encontrado, sem auditoria', async () => {
			mocks.reviews.decide.mockResolvedValue(null);

			await expect(service.decideImageReview({ seriesId: SERIES_ID, reviewId: REVIEW_ID }, { decision: 'approved' }, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
			expect(mocks.audit.insert).not.toHaveBeenCalled();
		});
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

		it('repassa o andamento do pacote e não perde o pacote se o registro falhar', async () => {
			const onProgress = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('redis fora'));
			mocks.buildSeriesPackage.mockImplementationOnce(async (_id: string, options: { onProgress: (pct: number, step: string) => Promise<void> }) => {
				await options.onProgress(40, 'Baixando');
				await options.onProgress(55, 'Renderizando');
				return { caseId: 'case-1', protocolCode: 'CI-2026-000001', seriesNumber: 2, pdfBuffer: Buffer.from('pdf'), zipBuffer: Buffer.from('zip') };
			});

			await service.processExportJob(EXPORT_ID, 'c', onProgress);

			expect(onProgress).toHaveBeenNthCalledWith(1, { pct: 40, step: 'Baixando' });
			expect(mocks.logger.warn).toHaveBeenCalled();
			expect(mocks.exportRepo.markReady).toHaveBeenCalled();
		});

		it('sem quem registrar o andamento, gera o pacote do mesmo jeito', async () => {
			mocks.buildSeriesPackage.mockImplementationOnce(async (_id: string, options: { onProgress: (pct: number, step: string) => Promise<void> }) => {
				await options.onProgress(40, 'Baixando');
				return { caseId: 'case-1', protocolCode: 'CI-2026-000001', seriesNumber: 2, pdfBuffer: Buffer.from('pdf'), zipBuffer: Buffer.from('zip') };
			});

			await service.processExportJob(EXPORT_ID, 'c');

			expect(mocks.exportRepo.markReady).toHaveBeenCalled();
		});

		it('manda ao pacote as respostas do analista e guarda as novas cenas em dúvida', async () => {
			mocks.reviews.listBySeries.mockResolvedValue([
				{ sceneId: 'boa', decision: 'approved' },
				{ sceneId: 'ruim', decision: 'rejected' },
				{ sceneId: 'aberta', decision: null },
			]);
			const pending = [{ year: 2023, sceneId: 'nova', acquiredAt: '2023-08-01', cloudPct: 4.2, thumbnailPng: Buffer.from('mini') }];
			mocks.buildSeriesPackage.mockRejectedValueOnce(new ImageReviewRequiredError(pending));

			await expect(service.processExportJob(EXPORT_ID, 'c')).rejects.toMatchObject({ errorCode: 'ERR_IMAGE_REVIEW_REQUIRED', statusCode: 409 });

			expect(mocks.buildSeriesPackage.mock.calls[0]![1].imageDecisions).toEqual({ approved: new Set(['boa']), rejected: new Set(['ruim']) });
			expect(mocks.reviews.addMissing).toHaveBeenCalledWith([
				{ seriesId: SERIES_ID, year: 2023, sceneId: 'nova', acquiredAt: '2023-08-01', cloudPct: '4.2', thumbnailPng: 'bWluaQ==' },
			]);
		});

		it('outra falha do pacote não mexe na lista de conferência', async () => {
			mocks.buildSeriesPackage.mockRejectedValueOnce(new Error('chromium caiu'));

			await expect(service.processExportJob(EXPORT_ID, 'c')).rejects.toThrow('chromium caiu');

			expect(mocks.reviews.addMissing).not.toHaveBeenCalled();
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
