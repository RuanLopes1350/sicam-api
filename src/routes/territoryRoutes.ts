import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import territoryController from '../controller/territoryController.js';
import { requireAuth } from '../middlewares/requireAuth.js';
import { ProblemDetailsSchema } from '../utils/helpers/problemDetails.js';
import {
	MunicipalitiesQuerySchema,
	MunicipalitiesResponseSchema,
	MunicipalityGeometrySchema,
	MunicipalityIdParamsSchema,
	StateUfParamsSchema,
	TerritoryOutlineSchema,
	StatesResponseSchema,
} from '../utils/validation/territoryValidation.js';

export const territoryRoutes: FastifyPluginAsyncZod = async (app) => {
	app.get(
		'/territories/states',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Territories'],
				summary: 'Lista as UFs importadas na malha territorial oficial do IBGE',
				response: {
					200: StatesResponseSchema,
					401: ProblemDetailsSchema,
				},
			},
		},
		territoryController.listStates.bind(territoryController),
	);

	app.get(
		'/territories/municipalities',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Territories'],
				summary: 'Busca municípios da malha IBGE com centroide e bounding box para navegação no mapa',
				querystring: MunicipalitiesQuerySchema,
				response: {
					200: MunicipalitiesResponseSchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
				},
			},
		},
		territoryController.listMunicipalities.bind(territoryController),
	);

	app.get(
		'/territories/municipalities/:ibgeCode/geometry',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Territories'],
				summary: 'Divisão territorial real do município (malha IBGE simplificada) como Feature GeoJSON',
				params: MunicipalityIdParamsSchema,
				response: {
					200: MunicipalityGeometrySchema,
					400: ProblemDetailsSchema,
					401: ProblemDetailsSchema,
					404: ProblemDetailsSchema,
				},
			},
		},
		territoryController.getMunicipalityGeometry.bind(territoryController),
	);

	app.get(
		'/territories/states/:uf/geometry',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Territories'],
				summary: 'Contorno da UF (malha IBGE simplificada) como Feature GeoJSON',
				params: StateUfParamsSchema,
				response: { 200: TerritoryOutlineSchema, 400: ProblemDetailsSchema, 401: ProblemDetailsSchema, 404: ProblemDetailsSchema },
			},
		},
		territoryController.getStateOutline.bind(territoryController),
	);

	app.get(
		'/territories/country/geometry',
		{
			config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
			preHandler: [requireAuth(['admin', 'analyst', 'auditor'])],
			schema: {
				tags: ['Territories'],
				summary: 'Fronteira nacional (contorno da união das UFs) como Feature GeoJSON',
				response: { 200: TerritoryOutlineSchema, 401: ProblemDetailsSchema, 404: ProblemDetailsSchema },
			},
		},
		territoryController.getCountryOutline.bind(territoryController),
	);
};
