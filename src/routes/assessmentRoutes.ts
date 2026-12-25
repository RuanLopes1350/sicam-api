import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import assessmentController from '../controller/assessmentController.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { ProblemDetailsSchema } from '../utils/helpers/problemDetails.js';
import {
	AssessmentComparisonResponseSchema,
	AssessmentExportResponseSchema,
	AssessmentOverviewResponseSchema,
	AssessmentSummaryResponseSchema,
	CreateAssessmentBodySchema,
	CreateAssessmentResponseSchema,
} from '../utils/validation/assessmentValidation.js';
import { RunIdParamsSchema } from '../utils/validation/runValidation.js';

const errors = {
	400: ProblemDetailsSchema,
	401: ProblemDetailsSchema,
	403: ProblemDetailsSchema,
	404: ProblemDetailsSchema,
	409: ProblemDetailsSchema,
	422: ProblemDetailsSchema,
};

export const assessmentRoutes: FastifyPluginAsyncZod = async (app) => {
	app.get(
		'/runs/:runId/assessment',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Assessments'],
				summary: 'Áreas a conferir de uma análise e o que este operador já respondeu',
				params: RunIdParamsSchema,
				response: { 200: AssessmentOverviewResponseSchema, ...errors },
			},
		},
		assessmentController.getOverview.bind(assessmentController),
	);

	app.get(
		'/runs/:runId/assessment/comparison',
		{
			config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Assessments'],
				summary: 'Dois contornos da área desmatada (corte atual e candidato), sem dizer qual é qual',
				params: RunIdParamsSchema,
				response: { 200: AssessmentComparisonResponseSchema, ...errors, 502: ProblemDetailsSchema },
			},
		},
		assessmentController.getComparison.bind(assessmentController),
	);

	app.post(
		'/runs/:runId/assessments',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['analyst'])],
			schema: {
				tags: ['Assessments'],
				summary: 'Grava a resposta do operador (contorno, alteração parcial ou desenho de referência)',
				params: RunIdParamsSchema,
				body: CreateAssessmentBodySchema,
				response: { 201: CreateAssessmentResponseSchema, ...errors },
			},
		},
		assessmentController.record.bind(assessmentController),
	);

	app.get(
		'/assessments/summary',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Assessments'],
				summary: 'Contagem das respostas dos operadores',
				response: { 200: AssessmentSummaryResponseSchema, ...errors },
			},
		},
		assessmentController.getSummary.bind(assessmentController),
	);

	app.get(
		'/assessments/export',
		{
			config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst'])],
			schema: {
				tags: ['Assessments'],
				summary: 'Respostas em GeoJSON, para calibrar os limites e treinar um classificador (sem nomes)',
				response: { 200: AssessmentExportResponseSchema, ...errors },
			},
		},
		assessmentController.getExport.bind(assessmentController),
	);
};
