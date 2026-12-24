import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import seriesController from '../controller/seriesController.js';
import {
	ImageReviewDecisionBodySchema,
	ImageReviewItemSchema,
	ImageReviewListSchema,
	ImageReviewParamsSchema,
	MainImageOptionsSchema,
	RequestSeriesExportBodySchema,
	SeriesExportAcceptedSchema,
	SeriesExportDownloadQuerySchema,
	SeriesExportHeadersSchema,
	SeriesExportIdParamsSchema,
	SeriesExportListSchema,
} from '../utils/validation/seriesExportValidation.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { ProblemDetailsSchema } from '../utils/helpers/problemDetails.js';
import { CaseIdParamsSchema } from '../utils/validation/caseValidation.js';
import {
	CreateSeriesAcceptedResponseSchema,
	CreateSeriesBodySchema,
	CreateSeriesHeadersSchema,
	SeriesDetailResponseSchema,
	SeriesIdParamsSchema,
	SeriesListResponseSchema,
} from '../utils/validation/seriesValidation.js';

export const seriesRoutes: FastifyPluginAsyncZod = async (app) => {
	app.post(
		'/cases/:caseId/series',
		{
			config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
			preHandler: [requireAuth(['analyst'])],
			schema: {
				tags: ['Series'],
				summary:
					'Cria uma série multitemporal: seleciona automaticamente a melhor cena de cada ano e enfileira as comparações entre épocas (Idempotency-Key)',
				params: CaseIdParamsSchema,
				headers: CreateSeriesHeadersSchema,
				body: CreateSeriesBodySchema,
				response: {
					202: CreateSeriesAcceptedResponseSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					403: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
					409: ProblemDetailsSchema,
					422: ProblemDetailsSchema,
					429: ProblemDetailsSchema,
					503: ProblemDetailsSchema,
				},
			},
		},
		seriesController.createSeries.bind(seriesController),
	);

	app.get(
		'/cases/:caseId/series',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary: 'Lista as séries multitemporais de um caso com o progresso das comparações',
				params: CaseIdParamsSchema,
				response: {
					200: SeriesListResponseSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
				},
			},
		},
		seriesController.listSeries.bind(seriesController),
	);

	app.get(
		'/series/:seriesId',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary:
					'Retorna a série: parâmetros, cena escolhida por ano (ou motivo da rejeição), comparações geradas e progresso',
				params: SeriesIdParamsSchema,
				response: {
					200: SeriesDetailResponseSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
				},
			},
		},
		seriesController.getSeries.bind(seriesController),
	);

	app.get(
		'/series/:seriesId/export.csv',
		{
			config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary: 'Consolidado CSV da série (épocas, cobertura de mata e hectares por comparação) com SHA-256 no cabeçalho x-content-sha256',
				params: SeriesIdParamsSchema,
				response: {
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
				},
			},
		},
		seriesController.exportSeriesCsv.bind(seriesController),
	);

	app.post(
		'/series/:seriesId/exports',
		{
			config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
			preHandler: [requireAuth(['analyst'])],
			schema: {
				tags: ['Series'],
				summary:
					'Solicita a geração assíncrona do pacote da série: PDF + PNGs avulsos (cena limpa, máscara da AOI, marcações do NDVI, camada transparente, pranchas de verificação) + manifesto SHA-256',
				params: SeriesIdParamsSchema,
				headers: SeriesExportHeadersSchema,
				body: RequestSeriesExportBodySchema,
				response: {
					202: SeriesExportAcceptedSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					403: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
					409: ProblemDetailsSchema,
					429: ProblemDetailsSchema,
				},
			},
		},
		seriesController.requestSeriesExport.bind(seriesController),
	);

	app.get(
		'/series/:seriesId/exports',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary: 'Lista as exportações da série (status, tamanhos e hashes SHA-256)',
				params: SeriesIdParamsSchema,
				response: { 200: SeriesExportListSchema, 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 404: ProblemDetailsSchema },
			},
		},
		seriesController.listSeriesExports.bind(seriesController),
	);

	app.get(
		'/series/:seriesId/image-reviews',
		{
			config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary: 'Imagens em dúvida de nuvem sobre o lote, com a resposta de cada uma',
				params: SeriesIdParamsSchema,
				response: { 200: ImageReviewListSchema, 400: ProblemDetailsSchema, 401: ProblemDetailsSchema },
			},
		},
		seriesController.listImageReviews.bind(seriesController),
	);

	app.put(
		'/series/:seriesId/image-reviews/:reviewId',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['analyst'])],
			schema: {
				tags: ['Series'],
				summary: 'Aprova ou recusa uma imagem em dúvida de nuvem',
				params: ImageReviewParamsSchema,
				body: ImageReviewDecisionBodySchema,
				response: {
					200: ImageReviewItemSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					403: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
				},
			},
		},
		seriesController.decideImageReview.bind(seriesController),
	);

	app.get(
		'/series/:seriesId/main-image-options',
		{
			// cada chamada pode baixar recortes de várias cenas
			config: { rateLimit: { max: 20, timeWindow: '1 hour' } },
			preHandler: [requireAuth(['analyst'])],
			schema: {
				tags: ['Series'],
				summary: 'Miniaturas CBERS-4A do lote para escolher o fundo do mapa principal da carta',
				params: SeriesIdParamsSchema,
				response: {
					200: MainImageOptionsSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					403: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
					429: ProblemDetailsSchema,
					502: ProblemDetailsSchema,
				},
			},
		},
		seriesController.listMainImageOptions.bind(seriesController),
	);

	app.get(
		'/series-exports/:exportId/download',
		{
			config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Series'],
				summary: 'Download autenticado (stream) do PDF ou do pacote .zip da série; registra series_export_downloaded',
				params: SeriesExportIdParamsSchema,
				querystring: SeriesExportDownloadQuerySchema,
				response: { 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 404: ProblemDetailsSchema },
			},
		},
		seriesController.downloadSeriesExport.bind(seriesController),
	);
};
