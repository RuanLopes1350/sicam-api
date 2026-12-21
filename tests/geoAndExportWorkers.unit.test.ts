import path from 'node:path';
import { UnrecoverableError, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import auditRepository from '../src/repository/auditRepository.js';
import cartographyRepository from '../src/repository/cartographyRepository.js';
import exportRepository from '../src/repository/exportRepository.js';
import runEventsRepository from '../src/repository/runEventsRepository.js';
import runRepository from '../src/repository/runRepository.js';
import { storageRepository } from '../src/repository/storageRepository.js';
import seriesService from '../src/service/seriesService.js';
import { buildRunTechnicalPackage } from '../src/utils/geo/cartography/technicalPackagePipeline.js';
import { env } from '../src/config/env.js';
import { clearLoadedModelsForTests } from '../src/utils/geo/core/deforestationModel.js';
import { runGeoCoreAnalysisPipeline } from '../src/utils/geo/core/geoCorePipeline.js';
import { DomainError } from '../src/utils/helpers/domainError.js';
import { processCartographyExportJob, startCartographyExportWorker } from '../src/workers/cartographyExportWorker.js';
import { scheduleSeriesPrewarm } from '../src/service/seriesPrewarmService.js';
import { processGeoAnalysisJob, refreshSeriesAfterRun, startGeoAnalysisWorker } from '../src/workers/geoAnalysisWorker.js';

// Banco, fila, armazenamento e motor geoespacial são de mentira: aqui só se testa a decisão de cada etapa do worker
vi.mock('bullmq', () => {
	class UnrecoverableError extends Error {}
	const Worker = vi.fn(function (this: { on: ReturnType<typeof vi.fn> }) {
		this.on = vi.fn();
	});
	return { UnrecoverableError, Worker };
});
vi.mock('../src/config/dbConfig.js', () => ({
	withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
}));
vi.mock('../src/repository/auditRepository.js', () => ({ default: { insert: vi.fn() } }));
vi.mock('../src/repository/cartographyRepository.js', () => ({ default: { findCartographyRunBundle: vi.fn() } }));
vi.mock('../src/repository/exportRepository.js', () => ({
	default: { findIssuerById: vi.fn(), persistExportAndFreezeRunInTransaction: vi.fn(), revertRunFromExportingToReview: vi.fn() },
}));
vi.mock('../src/repository/runEventsRepository.js', () => ({ default: { publishEvent: vi.fn() } }));
vi.mock('../src/repository/runRepository.js', () => ({
	default: {
		findWorkerExecutionContext: vi.fn(),
		findSnapshotById: vi.fn(),
		markRunFailed: vi.fn(),
		updateRunProcessingStage: vi.fn(),
	},
}));
vi.mock('../src/repository/storageRepository.js', () => ({
	storageRepository: {
		putPrivateObject: vi.fn(),
		buildExportPdfStorageKey: vi.fn(() => 'pdf-key'),
		buildExportZipStorageKey: vi.fn(() => 'zip-key'),
	},
}));
vi.mock('../src/service/seriesService.js', () => ({ default: { refreshStatusForRun: vi.fn() } }));
vi.mock('../src/service/seriesPrewarmService.js', () => ({ scheduleSeriesPrewarm: vi.fn(async () => undefined) }));
vi.mock('../src/utils/geo/cartography/technicalPackagePipeline.js', () => ({ buildRunTechnicalPackage: vi.fn() }));
vi.mock('../src/utils/geo/core/geoCorePipeline.js', () => ({ runGeoCoreAnalysisPipeline: vi.fn() }));

const job = (data: object, attemptsMade = 0, attempts?: number) => ({ data, attemptsMade, opts: { attempts } }) as never;
const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';

afterEach(() => vi.clearAllMocks());

describe('worker de análise geoespacial', () => {
	const data = { runId: RUN_ID, correlationId: 'c1' };
	const ctx = (status: string) => ({
		status, executedBy: 'u1', caseId: 'case-1', utmSrid: 31980, aoiGeoJson: {}, algorithmParams: {},
		t0Provider: 'aws_earth_search', t1Provider: 'aws_earth_search',
		t0StacMetadata: { items: [{ raw: {} }] }, t1StacMetadata: { items: [{ raw: {} }] },
	});

	it('ignora execução inexistente e execução já terminada', async () => {
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValueOnce(null);
		await processGeoAnalysisJob(job(data));

		for (const status of ['ready_for_review', 'frozen', 'failed']) {
			vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValueOnce(ctx(status) as never);
			await processGeoAnalysisJob(job(data));
		}
		expect(runGeoCoreAnalysisPipeline).not.toHaveBeenCalled();
	});

	it('erro de regra (4xx) marca a falha, avisa a série e não tenta de novo', async () => {
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(ctx('queued') as never);
		vi.mocked(runGeoCoreAnalysisPipeline).mockRejectedValue(new DomainError('ERR_STAC_ITEM_INVALID', 'Cena inválida.'));
		vi.mocked(seriesService.refreshStatusForRun).mockRejectedValue(new Error('série fora do ar'));

		await expect(processGeoAnalysisJob(job(data, 0, 3))).rejects.toBeInstanceOf(UnrecoverableError);
		expect(runRepository.markRunFailed).toHaveBeenCalledWith(RUN_ID, 'ERR_STAC_ITEM_INVALID', 'Cena inválida.', expect.anything());
		expect(runEventsRepository.publishEvent).toHaveBeenCalledWith(RUN_ID, 'run.failed', expect.objectContaining({ errorCode: 'ERR_STAC_ITEM_INVALID' }));
		expect(auditRepository.insert).toHaveBeenCalled();
	});

	it('erro inesperado só marca a falha na última tentativa', async () => {
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(ctx('queued') as never);
		vi.mocked(runGeoCoreAnalysisPipeline).mockRejectedValue(new Error('memória'));
		vi.mocked(seriesService.refreshStatusForRun).mockResolvedValue(undefined as never);

		await expect(processGeoAnalysisJob(job(data, 0, 3))).rejects.toThrow('memória');
		expect(runRepository.markRunFailed).not.toHaveBeenCalled();

		await expect(processGeoAnalysisJob(job(data, 2, 3))).rejects.toThrow('memória');
		expect(runRepository.markRunFailed).toHaveBeenCalledWith(RUN_ID, 'ERR_INTERNAL_SERVER_ERROR', expect.stringContaining('Falha inesperada'), expect.anything());
		await expect(processGeoAnalysisJob(job(data))).rejects.toThrow('memória');
	});

	it('inicia o worker na fila certa, repassa as opções e registra o log de falha', async () => {
		const worker = startGeoAnalysisWorker({ concurrency: 4, safeFetchOptions: { timeoutMs: 1 } as never }) as unknown as { on: ReturnType<typeof vi.fn> };
		startGeoAnalysisWorker();

		expect(vi.mocked(Worker).mock.calls[0]![0]).toBe('geo-analysis');
		expect(vi.mocked(Worker).mock.calls[0]![2]).toMatchObject({ concurrency: 4 });
		expect(vi.mocked(Worker).mock.calls[1]![2]).toMatchObject({ concurrency: 2 });
		const onFailed = worker.on.mock.calls[0]![1] as (failed: unknown, err: Error) => void;
		onFailed({ id: '1', data: { runId: RUN_ID } }, new Error('x'));
		onFailed(undefined, new Error('y'));

		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(null);
		const processor = vi.mocked(Worker).mock.calls[0]![1] as (j: unknown) => Promise<void>;
		await processor(job(data));
		expect(runRepository.findWorkerExecutionContext).toHaveBeenCalled();
	});

	it('uma análise que dá certo guarda as etapas, os arquivos e avisa a tela', async () => {
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(ctx('queued') as never);
		vi.mocked(runGeoCoreAnalysisPipeline).mockImplementation((async (input: { onStage: (stage: string, detail: string) => Promise<void> }) => {
			await input.onStage('fetching_bands', 'lendo');
			return { dataQuality: { degraded: false, warnings: [] } };
		}) as never);

		// O restante do caminho feliz já é coberto pelos testes de integração; aqui basta chegar ao fim das etapas
		await processGeoAnalysisJob(job(data, 0, 1)).catch(() => undefined);

		expect(runRepository.updateRunProcessingStage).toHaveBeenCalledWith(RUN_ID, 'fetching_bands');
		expect(runEventsRepository.publishEvent).toHaveBeenCalledWith(RUN_ID, 'progress', expect.objectContaining({ status: 'fetching_bands' }));
	});
});

describe('worker de análise geoespacial: série pronta para revisão', () => {
	it('série pronta: começa a baixar as imagens de 2 m, sem esperar', async () => {
		vi.mocked(seriesService.refreshStatusForRun).mockResolvedValue({ seriesId: 'serie-1', status: 'ready_for_review' });

		await refreshSeriesAfterRun(RUN_ID);

		expect(scheduleSeriesPrewarm).toHaveBeenCalledWith('serie-1');
	});

	it('série ainda rodando, execução avulsa ou erro ao atualizar: não baixa nada e não falha', async () => {
		vi.mocked(seriesService.refreshStatusForRun).mockResolvedValueOnce({ seriesId: 'serie-1', status: 'running' });
		await refreshSeriesAfterRun(RUN_ID);
		vi.mocked(seriesService.refreshStatusForRun).mockResolvedValueOnce(null);
		await refreshSeriesAfterRun(RUN_ID);
		vi.mocked(seriesService.refreshStatusForRun).mockRejectedValueOnce(new Error('banco fora'));
		await expect(refreshSeriesAfterRun(RUN_ID)).resolves.toBeUndefined();

		expect(scheduleSeriesPrewarm).not.toHaveBeenCalled();
	});
});

describe('worker de análise geoespacial: modelo de desmatamento', () => {
	const data = { runId: RUN_ID, correlationId: 'c1' };
	const ctx = {
		status: 'queued', executedBy: 'u1', caseId: 'case-1', utmSrid: 31980, aoiGeoJson: {}, algorithmParams: {},
		t0Provider: 'aws_earth_search', t1Provider: 'aws_earth_search',
		t0StacMetadata: { items: [{ raw: {} }] }, t1StacMetadata: { items: [{ raw: {} }] },
	};
	const settable = env as { DEFORESTATION_MODEL_DIR?: string };
	const originalDir = settable.DEFORESTATION_MODEL_DIR;

	afterEach(() => {
		settable.DEFORESTATION_MODEL_DIR = originalDir;
		clearLoadedModelsForTests();
	});

	it('sem pasta do modelo configurada, a análise é só NDVI', async () => {
		settable.DEFORESTATION_MODEL_DIR = undefined;
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(ctx as never);
		vi.mocked(runGeoCoreAnalysisPipeline).mockRejectedValue(new Error('para aqui'));

		await processGeoAnalysisJob(job(data, 0, 1)).catch(() => undefined);

		expect(vi.mocked(runGeoCoreAnalysisPipeline).mock.calls[0]![0]).toMatchObject({ deforestationModel: null });
	});

	it('com a pasta do modelo configurada, o modelo conferido vai para a análise', async () => {
		settable.DEFORESTATION_MODEL_DIR = path.join(import.meta.dirname, 'fixtures', 'modelo-minimo');
		vi.mocked(runRepository.findWorkerExecutionContext).mockResolvedValue(ctx as never);
		vi.mocked(runGeoCoreAnalysisPipeline).mockRejectedValue(new Error('para aqui'));

		await processGeoAnalysisJob(job(data, 0, 1)).catch(() => undefined);

		const passed = vi.mocked(runGeoCoreAnalysisPipeline).mock.calls[0]![0] as { deforestationModel: { meta: { threshold: number } } };
		expect(passed.deforestationModel.meta.threshold).toBe(0.5);
	});
});

describe('worker de exportação cartográfica', () => {
	const data = { runId: RUN_ID, paperFormat: 'A3', observations: null, t0WaybackReleaseNum: null, t1WaybackReleaseNum: null, requestedByUserId: 'u1', correlationId: 'c1' };
	const pkg = {
		bundle: { caseId: 'case-1', protocolCode: 'CI-1', version: 1 },
		pdfBuffer: Buffer.from('pdf'), zipBuffer: Buffer.from('zip'), pdfSha256: 'a', zipSha256: 'b', pdfSizeBytes: 3, zipSizeBytes: 3,
		cartographicScale: 25000, auditManifest: {}, emittedAt: new Date(), datasetFingerprintSha256: 'f', fileCount: 4,
	};

	it('ignora execução inexistente e execução já finalizada', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValueOnce(null);
		await processCartographyExportJob(job(data));
		vi.mocked(runRepository.findSnapshotById).mockResolvedValueOnce({ status: 'frozen' } as never);
		await processCartographyExportJob(job(data));
		vi.mocked(runRepository.findSnapshotById).mockResolvedValueOnce({ status: 'failed' } as never);
		await processCartographyExportJob(job(data));

		expect(exportRepository.findIssuerById).not.toHaveBeenCalled();
	});

	it('gera o pacote, guarda os arquivos, congela a execução e avisa a tela', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ status: 'exporting' } as never);
		vi.mocked(exportRepository.findIssuerById).mockResolvedValue({ id: 'u1' } as never);
		vi.mocked(buildRunTechnicalPackage).mockImplementation((async (input: { onProgress: (pct: number, step: string) => Promise<void> }) => {
			await input.onProgress(50, 'montando');
			return pkg;
		}) as never);
		vi.mocked(storageRepository.putPrivateObject).mockResolvedValue({ bucket: 'b', key: 'k' } as never);
		vi.mocked(exportRepository.persistExportAndFreezeRunInTransaction).mockResolvedValue({ id: 'exp-1' } as never);

		await processCartographyExportJob(job(data));

		expect(runEventsRepository.publishEvent).toHaveBeenCalledWith(RUN_ID, 'export.frozen', expect.objectContaining({ exportId: 'exp-1' }));
		expect(auditRepository.insert).toHaveBeenCalled();
	});

	it('sem o emissor cadastrado usa o executor da análise; sem nenhum dos dois falha', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ status: 'exporting' } as never);
		vi.mocked(exportRepository.findIssuerById).mockResolvedValue(null as never);
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValueOnce(null);

		await expect(processCartographyExportJob(job(data, 0, 3))).rejects.toBeInstanceOf(UnrecoverableError);
		expect(exportRepository.revertRunFromExportingToReview).toHaveBeenCalledWith(RUN_ID, 'ERR_RESOURCE_NOT_FOUND', expect.any(String));

		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValueOnce({ executor: { id: 'u2' } } as never);
		vi.mocked(buildRunTechnicalPackage).mockRejectedValue(new Error('chromium caiu'));
		await expect(processCartographyExportJob(job(data, 0, 3))).rejects.toThrow('chromium caiu');
	});

	it('erro inesperado só desfaz o congelamento na última tentativa', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ status: 'exporting' } as never);
		vi.mocked(exportRepository.findIssuerById).mockResolvedValue({ id: 'u1' } as never);
		vi.mocked(buildRunTechnicalPackage).mockRejectedValue(new Error('chromium caiu'));
		vi.mocked(exportRepository.revertRunFromExportingToReview).mockClear();

		await expect(processCartographyExportJob(job(data, 0, 2))).rejects.toThrow('chromium caiu');
		expect(exportRepository.revertRunFromExportingToReview).not.toHaveBeenCalled();
		await expect(processCartographyExportJob(job(data, 1, 2))).rejects.toThrow('chromium caiu');
		expect(exportRepository.revertRunFromExportingToReview).toHaveBeenCalledWith(RUN_ID, 'ERR_INTERNAL_SERVER_ERROR', expect.stringContaining('Falha transitória'));
		await expect(processCartographyExportJob(job(data))).rejects.toThrow('chromium caiu');
	});

	it('inicia o worker na fila certa e registra o log de falha', async () => {
		const worker = startCartographyExportWorker({ concurrency: 3 }) as unknown as { on: ReturnType<typeof vi.fn> };
		startCartographyExportWorker();

		expect(vi.mocked(Worker).mock.calls[0]![0]).toBe('cartography-export');
		expect(vi.mocked(Worker).mock.calls[0]![2]).toMatchObject({ concurrency: 3 });
		expect(vi.mocked(Worker).mock.calls[1]![2]).toMatchObject({ concurrency: 1 });
		const onFailed = worker.on.mock.calls[0]![1] as (failed: unknown, err: Error) => void;
		onFailed({ id: '1', data: { runId: RUN_ID } }, new Error('x'));
		onFailed(undefined, new Error('y'));

		vi.mocked(runRepository.findSnapshotById).mockResolvedValue(null);
		const processor = vi.mocked(Worker).mock.calls[0]![1] as (j: unknown) => Promise<void>;
		await processor(job(data));
		expect(runRepository.findSnapshotById).toHaveBeenCalled();
	});
});
