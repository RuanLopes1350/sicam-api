import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import brandingController from '../controller/brandingController.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { ProblemDetailsSchema } from '../utils/helpers/problemDetails.js';
import { BrandingSchema, UpdateBrandingBodySchema } from '../utils/validation/brandingValidation.js';

export const brandingRoutes: FastifyPluginAsyncZod = async (app) => {
	app.get(
		'/branding',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Branding'],
				summary: 'Identidade visual vigente (organização, subtítulo, existência do logo)',
				response: { 200: BrandingSchema, 401: ProblemDetailsSchema },
			},
		},
		brandingController.get.bind(brandingController),
	);

	app.get(
		'/branding/logo',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Branding'],
				summary: 'Imagem PNG do logo configurado',
				response: { 401: ProblemDetailsSchema, 404: ProblemDetailsSchema },
			},
		},
		brandingController.getLogo.bind(brandingController),
	);

	app.put(
		'/admin/branding',
		{
			bodyLimit: 2 * 1024 * 1024,
			config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin'])],
			schema: {
				tags: ['Branding'],
				summary:
					'Painel mestre: atualiza nome/subtítulo da organização e o logo (PNG/JPEG até 1 MB; null remove). Registra branding_updated',
				body: UpdateBrandingBodySchema,
				response: {
					200: BrandingSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					403: ProblemDetailsSchema,
				},
			},
		},
		brandingController.update.bind(brandingController),
	);
};
