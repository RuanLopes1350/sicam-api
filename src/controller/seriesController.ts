import type { FastifyReply, FastifyRequest } from 'fastify';
import {
	checkIdempotencyOrReplay,
	saveIdempotencyResponse,
} from '../middlewares/idempotency.js';
import seriesExportService from '../service/seriesExportService.js';
import seriesService from '../service/seriesService.js';
import {
	assertAuthorizedUser,
	assertRequiredBodyFields,
	assertRequiredParams,
	extractClientContext,
} from '../utils/helpers/requestGuard.js';

class SeriesController {
	async createSeries(request: FastifyRequest, reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['analyst']);
		const { caseId } = assertRequiredParams(request.params, ['caseId']);

		const idempotency = await checkIdempotencyOrReplay(request, reply, `create-series:${caseId}`);
		if (idempotency.replayed) {
			return;
		}

		assertRequiredBodyFields(request.body, ['presetName']);

		const created = await seriesService.createSeries(
			request.params,
			request.body,
			actor,
			extractClientContext(request),
		);

		await saveIdempotencyResponse(idempotency.redisKey, idempotency.payloadHash, 202, created);
		return reply.code(202).send(created);
	}

	async getSeries(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['seriesId']);
		return seriesService.getSeriesById(request.params);
	}

	async exportSeriesCsv(request: FastifyRequest, reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['seriesId']);
		const out = await seriesService.exportSeriesCsv(request.params);
		return reply
			.header('content-type', 'text/csv; charset=utf-8')
			.header('content-disposition', `attachment; filename="${out.filename}"`)
			.header('x-content-sha256', out.sha256)
			.send(out.csv);
	}

	async requestSeriesExport(request: FastifyRequest, reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['analyst']);
		const { seriesId } = assertRequiredParams(request.params, ['seriesId']);
		const idempotency = await checkIdempotencyOrReplay(request, reply, `series-export:${seriesId}`);
		if (idempotency.replayed) return;
		const accepted = await seriesExportService.requestExport(request.params, request.body, actor, extractClientContext(request));
		await saveIdempotencyResponse(idempotency.redisKey, idempotency.payloadHash, 202, accepted);
		return reply.code(202).send(accepted);
	}

	async listSeriesExports(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['seriesId']);
		return seriesExportService.listExports(request.params);
	}

	async listImageReviews(request: FastifyRequest) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['seriesId']);
		return seriesExportService.listImageReviews(request.params);
	}

	async decideImageReview(request: FastifyRequest) {
		const actor = assertAuthorizedUser(request.authUser, ['analyst']);
		assertRequiredParams(request.params, ['seriesId', 'reviewId']);
		return seriesExportService.decideImageReview(request.params, request.body, actor, extractClientContext(request));
	}

	async listMainImageOptions(request: FastifyRequest) {
		return seriesExportService.listMainImageOptions(request.params);
	}

	async downloadSeriesExport(request: FastifyRequest, reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['exportId']);
		const result = await seriesExportService.downloadArtifact(request.params, request.query, actor, extractClientContext(request));
		reply
			.code(200)
			.header('Content-Type', result.contentType)
			.header('Content-Disposition', `attachment; filename="${result.fileName}"`)
			.header('X-Artifact-SHA256', result.sha256)
			.header('Cache-Control', 'private, no-store');
		if (result.sizeBytes !== undefined) reply.header('Content-Length', String(result.sizeBytes));
		return reply.send(result.stream);
	}

	async listSeries(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['caseId']);
		return seriesService.listSeriesByCase(request.params);
	}
}

export default new SeriesController();
