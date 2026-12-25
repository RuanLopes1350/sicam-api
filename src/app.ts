import fastifySwagger from '@fastify/swagger';
import Fastify, { type FastifyInstance } from 'fastify';
import {
	jsonSchemaTransform,
	serializerCompiler,
	type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { env } from './config/env.js';
import { buildOpenApiSpec } from './config/openapiSpec.js';
import { loggerOptions } from './config/loggerConfig.js';
import { correlationIdPlugin } from './middlewares/correlationId.js';
import { errorHandlerPlugin } from './middlewares/errorHandler.js';
import { authPlugin } from './middlewares/requireAuth.js';
import { securityPlugin } from './middlewares/security.js';
import { auditRoutes } from './routes/auditRoutes.js';
import { authRoutes } from './routes/authRoutes.js';
import { caseRoutes } from './routes/caseRoutes.js';
import { exportRoutes } from './routes/exportRoutes.js';
import { assessmentRoutes } from './routes/assessmentRoutes.js';
import { runRoutes } from './routes/runRoutes.js';
import { seriesRoutes } from './routes/seriesRoutes.js';
import { sceneRoutes } from './routes/sceneRoutes.js';
import { brandingRoutes } from './routes/brandingRoutes.js';
import { systemRoutes } from './routes/systemRoutes.js';
import { territoryRoutes } from './routes/territoryRoutes.js';
import { userRoutes } from './routes/userRoutes.js';

export interface BuildAppOptions {
	dryRun?: boolean;
	useMemoryRateLimit?: boolean;
	silentLogs?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
	const app = Fastify({
		logger: options.silentLogs ? false : loggerOptions,
		trustProxy: true,
	}).withTypeProvider<ZodTypeProvider>();

	// Desacoplamento explícito de camadas:
	// @fastify/swagger usa os schemas Zod das rotas para gerar OpenAPI 3.1, enquanto
	// o Controller ("porteiro") valida presença/RBAC e o Service ("segurança") valida estritamente com Zod.parse().
	app.setValidatorCompiler(() => () => true);
	app.setSerializerCompiler(serializerCompiler);

	// ADR-01 & ADR-12 & OpenAPI Seção 5.1: Especificação OpenAPI 3.1.0 incluindo eventos SSE
	await app.register(fastifySwagger, {
		openapi: buildOpenApiSpec(),
		transform: jsonSchemaTransform,
	});

	await app.register(correlationIdPlugin);
	await app.register(securityPlugin, {
		dryRun: options.dryRun,
		useMemoryRateLimit: options.useMemoryRateLimit,
	});
	await app.register(errorHandlerPlugin);
	await app.register(authPlugin);

	// Prefixo versionado obrigatório (RNF-13)
	await app.register(
		async (v1) => {
			await v1.register(systemRoutes);
			await v1.register(authRoutes);
			await v1.register(userRoutes);
			await v1.register(brandingRoutes);
			await v1.register(territoryRoutes);
			await v1.register(caseRoutes);
			await v1.register(sceneRoutes);
			await v1.register(runRoutes);
			await v1.register(assessmentRoutes);
			await v1.register(seriesRoutes);
			await v1.register(exportRoutes);
			await v1.register(auditRoutes);
		},
		{ prefix: '/api/v1' },
	);

	// Rota de especificação OpenAPI habilitada apenas fora de produção (Seção 5.1)
	if (env.ENABLE_OPENAPI_ROUTE) {
		app.get('/docs/openapi.json', { config: { rateLimit: false } }, async () => {
			return app.swagger();
		});
	}

	return app;
}
