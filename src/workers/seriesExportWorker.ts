import { type Job, UnrecoverableError, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import type { SeriesExportJobPayload } from '../repository/runEventsRepository.js';
import seriesExportService from '../service/seriesExportService.js';
import { DomainError } from '../utils/helpers/domainError.js';

export async function processSeriesExportJob(job: Job<SeriesExportJobPayload>): Promise<void> {
	const { exportId, correlationId } = job.data;
	try {
		await seriesExportService.processExportJob(exportId, correlationId, (progress) => job.updateProgress(progress));
	} catch (err) {
		const isDomain4xx = err instanceof DomainError && err.statusCode >= 400 && err.statusCode < 500;
		const maxAttempts = job.opts.attempts ?? 1;
		const isFinalAttempt = isDomain4xx || job.attemptsMade + 1 >= maxAttempts;
		const errorCode = err instanceof DomainError ? err.errorCode : 'ERR_INTERNAL_SERVER_ERROR';
		const message = err instanceof DomainError ? err.message : 'Falha inesperada ao gerar o pacote da série.';
		logger.error({ exportId, attempt: job.attemptsMade + 1, maxAttempts, isFinalAttempt, errorCode, err }, 'Erro ao processar job series-export');
		if (isFinalAttempt) await seriesExportService.onExportFailed(exportId, errorCode, message);
		if (isDomain4xx) throw new UnrecoverableError(message);
		throw err;
	}
}

export function startSeriesExportWorker(opts: { concurrency?: number } = {}): Worker<SeriesExportJobPayload> {
	const worker = new Worker<SeriesExportJobPayload>('series-export', async (job) => processSeriesExportJob(job), {
		connection: { url: env.REDIS_URL, maxRetriesPerRequest: null },
		// Uma geração por vez: cada uma abre o Chromium e mantém ~1 GB entre Node e navegador
		concurrency: opts.concurrency ?? 1,
		lockDuration: 300_000,
	});
	worker.on('failed', (job, err) => {
		logger.error({ jobId: job?.id, exportId: job?.data?.exportId, err: err.message }, 'Worker series-export registrou falha no job.');
	});
	return worker;
}
