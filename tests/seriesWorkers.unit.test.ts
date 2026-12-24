import { UnrecoverableError, Worker } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import seriesExportService from '../src/service/seriesExportService.js';
import seriesService from '../src/service/seriesService.js';
import { DomainError } from '../src/utils/helpers/domainError.js';
import { processSeriesExportJob, startSeriesExportWorker } from '../src/workers/seriesExportWorker.js';
import { processSeriesPlanningJob, startSeriesPlanningWorker } from '../src/workers/seriesPlanningWorker.js';

// A fila e os serviços são de mentira: aqui só se testa a decisão de tentar de novo ou desistir
vi.mock('bullmq', () => {
	class UnrecoverableError extends Error {}
	const Worker = vi.fn(function (this: { on: ReturnType<typeof vi.fn> }) {
		this.on = vi.fn();
	});
	return { UnrecoverableError, Worker };
});
vi.mock('../src/service/seriesService.js', () => ({ default: { planSeries: vi.fn(), onPlanningFailed: vi.fn() } }));
vi.mock('../src/service/seriesExportService.js', () => ({ default: { processExportJob: vi.fn(), onExportFailed: vi.fn() } }));

const job = (data: object, attemptsMade = 0, attempts?: number) => ({ data, attemptsMade, opts: { attempts } }) as never;

afterEach(() => vi.clearAllMocks());

describe('worker de planejamento de séries', () => {
	const data = { seriesId: 's1', correlationId: 'c1' };

	it('planeja a série e não faz mais nada quando dá certo', async () => {
		await processSeriesPlanningJob(job(data));

		expect(seriesService.planSeries).toHaveBeenCalledWith('s1', 'c1');
		expect(seriesService.onPlanningFailed).not.toHaveBeenCalled();
	});

	it('erro de regra (4xx) é definitivo: marca a falha e não tenta de novo', async () => {
		vi.mocked(seriesService.planSeries).mockRejectedValue(new DomainError('ERR_RESOURCE_NOT_FOUND', 'Caso não existe.'));

		await expect(processSeriesPlanningJob(job(data, 0, 3))).rejects.toBeInstanceOf(UnrecoverableError);
		expect(seriesService.onPlanningFailed).toHaveBeenCalledWith('s1', 'ERR_RESOURCE_NOT_FOUND', 'Caso não existe.');
	});

	it('erro inesperado antes da última tentativa só repassa o erro; na última marca a falha', async () => {
		vi.mocked(seriesService.planSeries).mockRejectedValue(new Error('rede'));

		await expect(processSeriesPlanningJob(job(data, 0, 3))).rejects.toThrow('rede');
		expect(seriesService.onPlanningFailed).not.toHaveBeenCalled();

		await expect(processSeriesPlanningJob(job(data, 2, 3))).rejects.toThrow('rede');
		expect(seriesService.onPlanningFailed).toHaveBeenCalledWith('s1', 'ERR_INTERNAL_SERVER_ERROR', expect.stringContaining('Falha inesperada'));
	});

	it('sem número de tentativas configurado, a primeira falha já é a última', async () => {
		vi.mocked(seriesService.planSeries).mockRejectedValue(new Error('rede'));

		await expect(processSeriesPlanningJob(job(data))).rejects.toThrow('rede');
		expect(seriesService.onPlanningFailed).toHaveBeenCalled();
	});

	it('inicia o worker na fila certa e registra o log de falha', () => {
		const worker = startSeriesPlanningWorker({ concurrency: 2 }) as unknown as { on: ReturnType<typeof vi.fn> };
		startSeriesPlanningWorker();

		expect(vi.mocked(Worker).mock.calls[0]![0]).toBe('series-planning');
		expect(vi.mocked(Worker).mock.calls[0]![2]).toMatchObject({ concurrency: 2 });
		expect(vi.mocked(Worker).mock.calls[1]![2]).toMatchObject({ concurrency: 1 });
		const onFailed = worker.on.mock.calls[0]![1] as (failed: unknown, err: Error) => void;
		onFailed({ id: '1', data: { seriesId: 's1' } }, new Error('x'));
		onFailed(undefined, new Error('y'));
	});

	it('o processador registrado no worker chama o planejamento', async () => {
		vi.mocked(seriesService.planSeries).mockResolvedValue(undefined);
		startSeriesPlanningWorker();
		const processor = vi.mocked(Worker).mock.calls[0]![1] as (j: unknown) => Promise<void>;
		await processor(job(data));

		expect(seriesService.planSeries).toHaveBeenCalled();
	});
});

describe('worker de exportação de séries', () => {
	const data = { exportId: 'x1', correlationId: 'c1' };

	it('gera o pacote e não faz mais nada quando dá certo', async () => {
		const updateProgress = vi.fn();
		await processSeriesExportJob({ ...(job(data) as object), updateProgress } as never);

		expect(seriesExportService.processExportJob).toHaveBeenCalledWith('x1', 'c1', expect.any(Function));
		const report = vi.mocked(seriesExportService.processExportJob).mock.calls[0]![2]!;
		await report({ pct: 10, step: 'Carregando' });
		expect(updateProgress).toHaveBeenCalledWith({ pct: 10, step: 'Carregando' });
	});

	it('erro de regra (4xx) é definitivo', async () => {
		vi.mocked(seriesExportService.processExportJob).mockRejectedValue(new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série não existe.'));

		await expect(processSeriesExportJob(job(data, 0, 3))).rejects.toBeInstanceOf(UnrecoverableError);
		expect(seriesExportService.onExportFailed).toHaveBeenCalledWith('x1', 'ERR_RESOURCE_NOT_FOUND', 'Série não existe.');
	});

	it('erro inesperado só marca a falha na última tentativa', async () => {
		vi.mocked(seriesExportService.processExportJob).mockRejectedValue(new Error('chromium caiu'));

		await expect(processSeriesExportJob(job(data, 0, 2))).rejects.toThrow('chromium caiu');
		expect(seriesExportService.onExportFailed).not.toHaveBeenCalled();
		await expect(processSeriesExportJob(job(data, 1, 2))).rejects.toThrow('chromium caiu');
		expect(seriesExportService.onExportFailed).toHaveBeenCalledWith('x1', 'ERR_INTERNAL_SERVER_ERROR', expect.stringContaining('Falha inesperada'));
		await expect(processSeriesExportJob(job(data))).rejects.toThrow('chromium caiu');
	});

	it('inicia o worker na fila certa e registra o log de falha', async () => {
		const worker = startSeriesExportWorker({ concurrency: 3 }) as unknown as { on: ReturnType<typeof vi.fn> };
		startSeriesExportWorker();

		expect(vi.mocked(Worker).mock.calls[0]![0]).toBe('series-export');
		expect(vi.mocked(Worker).mock.calls[0]![2]).toMatchObject({ concurrency: 3 });
		expect(vi.mocked(Worker).mock.calls[1]![2]).toMatchObject({ concurrency: 1 });
		const onFailed = worker.on.mock.calls[0]![1] as (failed: unknown, err: Error) => void;
		onFailed({ id: '1', data: { exportId: 'x1' } }, new Error('x'));
		onFailed(undefined, new Error('y'));

		const processor = vi.mocked(Worker).mock.calls[0]![1] as (j: unknown) => Promise<void>;
		vi.mocked(seriesExportService.processExportJob).mockResolvedValue(undefined);
		await processor(job(data));
		expect(seriesExportService.processExportJob).toHaveBeenCalled();
	});
});
