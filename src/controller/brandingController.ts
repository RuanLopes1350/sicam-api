import type { FastifyReply, FastifyRequest } from 'fastify';
import brandingService from '../service/brandingService.js';
import { DomainError } from '../utils/helpers/domainError.js';
import { assertAuthorizedUser, extractClientContext } from '../utils/helpers/requestGuard.js';

class BrandingController {
	async get(request: FastifyRequest, _reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		return brandingService.getBranding();
	}

	async getLogo(request: FastifyRequest, reply: FastifyReply) {
		assertAuthorizedUser(request.authUser, ['admin', 'analyst', 'auditor']);
		const logo = await brandingService.getLogoBytes();
		if (!logo) throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Nenhum logo foi configurado.');
		return reply
			.code(200)
			.header('Content-Type', logo.contentType)
			.header('X-Artifact-SHA256', logo.sha256)
			.header('Cache-Control', 'private, no-cache')
			.send(logo.buffer);
	}

	async update(request: FastifyRequest, _reply: FastifyReply) {
		const actor = assertAuthorizedUser(request.authUser, ['admin']);
		return brandingService.updateBranding(request.body, actor, extractClientContext(request));
	}
}

export default new BrandingController();
