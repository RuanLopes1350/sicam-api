import { type Job, UnrecoverableError, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import type { SeriesPlanningJobPayload } from '../repository/runEventsRepository.js';
import seriesService from '../service/seriesService.js';
import { DomainError } from '../utils/helpers/domainError.js';

export async function processSeriesPlanningJob(job: Job<SeriesPlanningJobPayload>): Promise<void> {
	const { seriesId, correlationId } = job.data;
	const startedAtMs = Date.now();
	try {
		await seriesService.planSeries(seriesId, correlationId);
		logger.info({ seriesId, totalMs: Date.now() - startedAtMs }, 'Planejamento da série concluído.');
	} catch (err) {
		const isDomain4xx = err instanceof DomainError && err.statusCode >= 400 && err.statusCode < 500;
		const maxAttempts = job.opts.attempts ?? 1;
		const isFinalAttempt = isDomain4xx || job.attemptsMade + 1 >= maxAttempts;
		const errorCode = err instanceof DomainError ? err.errorCode : 'ERR_INTERNAL_SERVER_ERROR';
		const message =
			err instanceof DomainError
				? err.message
				: 'Falha inesperada durante o planejamento da série multitemporal.';

		logger.error(
			{ seriesId, attempt: job.attemptsMade + 1, maxAttempts, isFinalAttempt, errorCode, err },
			'Erro ao processar job series-planning',
		);

		if (isFinalAttempt) {
			await seriesService.onPlanningFailed(seriesId, errorCode, message);
		}
		if (isDomain4xx) {
			throw new UnrecoverableError(message);
		}
		throw err;
	}
}

export function startSeriesPlanningWorker(opts: { concurrency?: number } = {}): Worker<SeriesPlanningJobPayload> {
	const worker = new Worker<SeriesPlanningJobPayload>(
		'series-planning',
		async (job) => processSeriesPlanningJob(job),
		{
			connection: { url: env.REDIS_URL, maxRetriesPerRequest: null },
			concurrency: opts.concurrency ?? 1,
			// Planejar uma série faz várias leituras COG/STAC; lock folgado evita reprocessamento duplicado
			lockDuration: 300_000,
		},
	);
	worker.on('failed', (job, err) => {
		logger.error({ jobId: job?.id, seriesId: job?.data?.seriesId, err: err.message }, 'Worker series-planning registrou falha no job.');
	});
	return worker;
}
