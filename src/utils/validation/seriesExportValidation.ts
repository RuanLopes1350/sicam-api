import { z } from 'zod';

export const SeriesExportIdParamsSchema = z.object({ exportId: z.string().uuid() }).strict();
export const SeriesExportHeadersSchema = z.object({ 'idempotency-key': z.string().uuid() });

export const RequestSeriesExportBodySchema = z
	.object({
		// Ampliação das imagens avulsas sobre o raster nativo de 10 m (1 = nativo, 2 = padrão, 4 = alta)
		upscale: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(4),
		// 'aoi': recorte na AOI + margem; 'contexto': raster inteiro da grade canônica
		focus: z.enum(['aoi', 'contexto']).default('aoi'),
		// Fundo do mapa principal: 'auto' (CBERS mais próximo), 'sentinel' ou o identificador de uma cena CBERS
		mainImage: z
			.string()
			.regex(/^[A-Za-z0-9_-]{1,100}$/)
			.default('auto'),
		// Verdadeiro quando o analista decidiu emitir sem revisar as marcações automáticas das comparações
		acknowledgeUnreviewed: z.boolean().default(false),
	})
	.strict();
export type RequestSeriesExportBody = z.infer<typeof RequestSeriesExportBodySchema>;

export const SeriesExportAcceptedSchema = z
	.object({
		exportId: z.string().uuid(),
		seriesId: z.string().uuid(),
		status: z.enum(['queued', 'processing', 'ready', 'failed']),
		statusUrl: z.string(),
	})
	.strict();

export const SeriesExportItemSchema = z
	.object({
		id: z.string().uuid(),
		seriesId: z.string().uuid(),
		status: z.enum(['queued', 'processing', 'ready', 'failed']),
		upscale: z.number().int(),
		focus: z.enum(['aoi', 'contexto']),
		mainImage: z.string(),
		fileCount: z.number().int().nullable(),
		pdfSizeBytes: z.number().nullable(),
		pdfSha256: z.string().nullable(),
		zipSizeBytes: z.number().nullable(),
		zipSha256: z.string().nullable(),
		errorCode: z.string().nullable(),
		errorDetail: z.string().nullable(),
		queuedAt: z.string().datetime(),
		finishedAt: z.string().datetime().nullable(),
		// Só existe enquanto o pacote está na fila ou sendo gerado
		progress: z.object({ pct: z.number(), step: z.string() }).strict().nullable(),
	})
	.strict();

export const SeriesExportListSchema = z.object({ items: z.array(SeriesExportItemSchema) }).strict();

export const SeriesExportDownloadQuerySchema = z.object({ artifact: z.enum(['pdf', 'zip']) }).strict();

export const MainImageOptionsSchema = z
	.object({
		items: z.array(
			z
				.object({
					sceneId: z.string(),
					acquiredAt: z.string(),
					coveragePct: z.number(),
					thumbnailDataUri: z.string(),
				})
				.strict(),
		),
	})
	.strict();

export const ImageReviewParamsSchema = z.object({ seriesId: z.string().uuid(), reviewId: z.string().uuid() }).strict();

export const ImageReviewDecisionBodySchema = z.object({ decision: z.enum(['approved', 'rejected']) }).strict();

export const ImageReviewItemSchema = z
	.object({
		id: z.string().uuid(),
		year: z.number().int(),
		acquiredAt: z.string(),
		cloudPct: z.number(),
		thumbnailDataUri: z.string(),
		decision: z.enum(['approved', 'rejected']).nullable(),
	})
	.strict();

export const ImageReviewListSchema = z.object({ items: z.array(ImageReviewItemSchema) }).strict();
