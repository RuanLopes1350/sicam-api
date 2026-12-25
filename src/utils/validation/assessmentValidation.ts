import { z } from 'zod';
import { AoiPolygonGeoJsonSchema } from './caseValidation.js';

export const CONTOUR_ANSWERS = ['a', 'b', 'both', 'neither', 'unsure'] as const;
export const PARTIAL_CHANGE_ANSWERS = ['selective_logging', 'fire', 'clearing_residue', 'no_change', 'unsure'] as const;
export const REFERENCE_ANSWERS = ['deforestation', 'selective_logging', 'fire'] as const;
export const MAX_REFERENCE_POINTS = 501;

const note = z.string().trim().max(500).optional();

export const CreateAssessmentBodySchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('contour'), answer: z.enum(CONTOUR_ANSWERS), note }).strict(),
	z
		.object({ kind: z.literal('partial_change'), featureId: z.string().uuid(), answer: z.enum(PARTIAL_CHANGE_ANSWERS), note })
		.strict(),
	z.object({ kind: z.literal('reference'), answer: z.enum(REFERENCE_ANSWERS), geometry: AoiPolygonGeoJsonSchema, note }).strict(),
]);

export type CreateAssessmentBody = z.infer<typeof CreateAssessmentBodySchema>;

// Nas respostas os pontos vêm do banco como listas de números
const RingsSchema = z.array(z.array(z.array(z.number())));
const PolygonSchema = z.object({ type: z.literal('Polygon'), coordinates: RingsSchema });
const MultiPolygonSchema = z.object({ type: z.literal('MultiPolygon'), coordinates: z.array(RingsSchema) });

export const AssessmentOverviewResponseSchema = z
	.object({
		partialChanges: z.array(z.object({ featureId: z.string().uuid(), areaHa: z.number(), geometry: PolygonSchema })),
		references: z.array(z.object({ id: z.string().uuid(), answer: z.enum(REFERENCE_ANSWERS), geometry: PolygonSchema })),
		answers: z.object({
			contour: z.enum(CONTOUR_ANSWERS).nullable(),
			partialChanges: z.record(z.enum(PARTIAL_CHANGE_ANSWERS)),
		}),
	})
	.strict();

const ComparedSideSchema = z.object({
	geometry: MultiPolygonSchema,
	// Só vem depois que o operador responde, para o número não influenciar a escolha
	revealed: z.object({ cutoff: z.number(), areaHa: z.number() }).nullable(),
});

export const AssessmentComparisonResponseSchema = z
	.object({
		comparison: z.object({ identical: z.boolean(), a: ComparedSideSchema, b: ComparedSideSchema }).nullable(),
		unavailableReason: z.string().nullable(),
	})
	.strict();

export const CreateAssessmentResponseSchema = z.object({ id: z.string().uuid() }).strict();

const count = z.number().int().nonnegative();
const ContourCountsSchema = z.object({ current: count, candidate: count, both: count, neither: count, unsure: count });
const PartialCountsSchema = z.object({
	selective_logging: count,
	fire: count,
	clearing_residue: count,
	no_change: count,
	unsure: count,
});

export const AssessmentSummaryResponseSchema = z
	.object({
		runs: count,
		operators: count,
		contour: ContourCountsSchema,
		// Perto: a até 20 m de um desmatamento da mesma análise
		partialChange: z.object({ near: PartialCountsSchema, far: PartialCountsSchema }),
		reference: z.object({
			count,
			agreementCount: count,
			meanAgreementCurrent: z.number().nullable(),
			meanAgreementCandidate: z.number().nullable(),
		}),
	})
	.strict();

export type AssessmentSummary = z.infer<typeof AssessmentSummaryResponseSchema>;

export const AssessmentExportResponseSchema = z
	.object({ type: z.literal('FeatureCollection'), features: z.array(z.record(z.unknown())) })
	.strict();
