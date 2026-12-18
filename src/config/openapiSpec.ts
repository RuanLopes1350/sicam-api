import type { FastifyDynamicSwaggerOptions } from '@fastify/swagger';

type OpenApiSpec = NonNullable<FastifyDynamicSwaggerOptions['openapi']>;

// Especificação OpenAPI 3.1 da API (ADR-01, ADR-12 e Seção 5.1), incluindo os eventos SSE.
// Os schemas das rotas vêm do Zod (jsonSchemaTransform); aqui ficam só o cabeçalho, a segurança e os eventos de streaming.

export function buildOpenApiSpec(): OpenApiSpec {
	return {
		openapi: '3.1.0',
		info: {
			title: 'SICAM API - Sistema de Carta-Imagem e Análise Multitemporal',
			description:
				'Contrato oficial REST e Streaming SSE (Zero Trust / SIRGAS 2000 EPSG:4674) para emissão auditável de cartas-imagem ambientais.',
			version: '1.0.0',
		},
		servers: [
			{
				url: 'http://localhost:3333',
				description: 'Ambiente Local de Desenvolvimento',
			},
		],
		components: {
			securitySchemes: {
				bearerAuth: {
					type: 'http',
					scheme: 'bearer',
					bearerFormat: 'JWT (EdDSA)',
					description: 'Access Token JWT assimétrico (Ed25519 / EdDSA) com validade de 15 minutos.',
				},
			},
			schemas: {
				SseSnapshotEvent: {
					type: 'object',
					additionalProperties: false,
					required: ['runId', 'status', 'progressPct', 'step', 'updatedAt'],
					properties: {
						runId: { type: 'string', format: 'uuid' },
						status: {
							type: 'string',
							enum: [
								'queued',
								'fetching_bands',
								'processing_ndvi',
								'vectorizing',
								'ready_for_review',
								'exporting',
								'frozen',
								'failed',
							],
						},
						progressPct: { type: 'integer', minimum: 0, maximum: 100 },
						step: { type: 'string' },
						updatedAt: { type: 'string', format: 'date-time' },
					},
				},
				SseProgressEvent: {
					type: 'object',
					additionalProperties: false,
					required: ['runId', 'status', 'step', 'progressPct', 'timestamp'],
					properties: {
						runId: { type: 'string', format: 'uuid' },
						status: { type: 'string' },
						step: { type: 'string' },
						progressPct: { type: 'integer', minimum: 0, maximum: 100 },
						message: { type: 'string' },
						timestamp: { type: 'string', format: 'date-time' },
					},
				},
				SseRunReadyForReviewEvent: {
					type: 'object',
					additionalProperties: false,
					required: ['runId', 'status', 'summary'],
					properties: {
						runId: { type: 'string', format: 'uuid' },
						status: { type: 'string', const: 'ready_for_review' },
						summary: {
							type: 'object',
							additionalProperties: false,
							required: [
								'deforestationHa',
								'degradationHa',
								'regrowthHa',
								'cloudMaskedHa',
								'featureCount',
							],
							properties: {
								deforestationHa: { type: 'number' },
								degradationHa: { type: 'number' },
								regrowthHa: { type: 'number' },
								cloudMaskedHa: { type: 'number' },
								featureCount: { type: 'integer' },
							},
						},
					},
				},
				SseExportFrozenEvent: {
					type: 'object',
					additionalProperties: false,
					required: [
						'runId',
						'status',
						'exportId',
						'cartographicScale',
						'pdfSha256',
						'zipSha256',
					],
					properties: {
						runId: { type: 'string', format: 'uuid' },
						status: { type: 'string', const: 'frozen' },
						exportId: { type: 'string', format: 'uuid' },
						cartographicScale: { type: 'integer' },
						pdfSha256: { type: 'string', minLength: 64, maxLength: 64 },
						zipSha256: { type: 'string', minLength: 64, maxLength: 64 },
					},
				},
				SseTerminalFailureEvent: {
					type: 'object',
					additionalProperties: false,
					required: ['runId', 'status', 'errorCode', 'message'],
					properties: {
						runId: { type: 'string', format: 'uuid' },
						status: { type: 'string', enum: ['failed', 'ready_for_review'] },
						errorCode: { type: 'string' },
						message: { type: 'string' },
					},
				},
			},
		},
	};
}
