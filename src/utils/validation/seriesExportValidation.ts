import { z } from 'zod';

export const SeriesExportIdParamsSchema = z.object({ exportId: z.string().uuid() }).strict();
export const SeriesExportHeadersSchema = z.object({ 'idempotency-key': z.string().uuid() });

export const RequestSeriesExportBodySchema = z
	.object({
		// Ampliação das imagens avulsas sobre o raster nativo de 10 m (1 = nativo, 2 = padrão, 4 = alta)
		upscale: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(4),
		// 'aoi': recorte na AOI + margem; 'contexto': raster inteiro da grade canônica
		focus: z.enum(['aoi', 'contexto']).default('aoi'),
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
		fileCount: z.number().int().nullable(),
		pdfSizeBytes: z.number().nullable(),
		pdfSha256: z.string().nullable(),
		zipSizeBytes: z.number().nullable(),
		zipSha256: z.string().nullable(),
		errorCode: z.string().nullable(),
		errorDetail: z.string().nullable(),
		queuedAt: z.string().datetime(),
		finishedAt: z.string().datetime().nullable(),
	})
	.strict();

export const SeriesExportListSchema = z.object({ items: z.array(SeriesExportItemSchema) }).strict();

export const SeriesExportDownloadQuerySchema = z.object({ artifact: z.enum(['pdf', 'zip']) }).strict();
