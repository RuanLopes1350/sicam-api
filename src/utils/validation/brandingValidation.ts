import { z } from 'zod';

export const MAX_LOGO_BYTES = 1_048_576; // 1 MiB já decodificado

export const BrandingSchema = z
	.object({
		organizationName: z.string(),
		organizationSubtitle: z.string().nullable(),
		defaultUf: z.string().length(2),
		hasLogo: z.boolean(),
		logoSha256: z.string().nullable(),
		updatedAt: z.string().datetime(),
	})
	.strict();

export const UpdateBrandingBodySchema = z
	.object({
		organizationName: z.string().trim().min(2).max(120).optional(),
		organizationSubtitle: z.string().trim().max(160).nullable().optional(),
		// UF padrão do sistema (sigla IBGE com 2 letras)
		defaultUf: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
		// objeto = substitui o logo; null = remove; ausente = mantém
		logo: z
			.object({
				contentType: z.enum(['image/png', 'image/jpeg']),
				dataBase64: z.string().min(16).max(Math.ceil((MAX_LOGO_BYTES * 4) / 3) + 8),
			})
			.strict()
			.nullable()
			.optional(),
	})
	.strict();
export type UpdateBrandingBody = z.infer<typeof UpdateBrandingBodySchema>;
