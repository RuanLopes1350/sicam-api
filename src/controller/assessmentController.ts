import type { FastifyReply, FastifyRequest } from 'fastify';
import {
	getAssessmentExport,
	getAssessmentOverview,
	getAssessmentSummary,
	getContourComparison,
	recordAssessment,
} from '../service/assessmentService.js';
import {
	assertAuthorizedUser,
	assertRequiredBodyFields,
	assertRequiredParams,
	extractClientContext,
} from '../utils/helpers/requestGuard.js';

// Camada Controller: quem pode conferir (analista), quem só lê e o que é obrigatório
class AssessmentController {
	async getOverview(request: FastifyRequest, _reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['runId']);
		return getAssessmentOverview(request.params, actor);
	}

	async getComparison(request: FastifyRequest, _reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		assertRequiredParams(request.params, ['runId']);
		return getContourComparison(request.params, actor);
	}

	async record(request: FastifyRequest, reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['analyst']);
		assertRequiredParams(request.params, ['runId']);
		assertRequiredBodyFields(request.body, ['kind', 'answer']);
		const created = await recordAssessment(request.params, request.body, actor, extractClientContext(request));
		return reply.code(201).send(created);
	}

	async getSummary(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		return getAssessmentSummary();
	}

	async getExport(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst']);
		return getAssessmentExport();
	}
}

export default new AssessmentController();
