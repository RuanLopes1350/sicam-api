import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { detectedFeatures } from './features.js';
import { analysisRuns } from './runs.js';
import { users } from './users.js';

export type AssessmentKind = 'contour' | 'partial_change' | 'reference';

// Os dois cortes comparados numa análise: o dela e o candidato
export type VariantKey = 'current' | 'candidate';

export interface ContourVariant {
	// NDVI máximo para o chão contar como aberto
	cutoff: number;
	areaHa: number;
	geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
}

export type ContourVariants = Record<VariantKey, ContourVariant>;

export const assessmentComparisons = pgTable('assessment_comparisons', {
	runId: uuid('run_id')
		.primaryKey()
		.references(() => analysisRuns.id, { onDelete: 'cascade' }),
	variants: jsonb('variants').$type<ContourVariants>().notNull(),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const operatorAssessments = pgTable('operator_assessments', {
	id: uuid('id').primaryKey().defaultRandom(),
	runId: uuid('run_id')
		.notNull()
		.references(() => analysisRuns.id, { onDelete: 'cascade' }),
	kind: text('kind').$type<AssessmentKind>().notNull(),
	featureId: uuid('feature_id').references(() => detectedFeatures.id, { onDelete: 'cascade' }),
	answer: text('answer').notNull(),
	geometry: jsonb('geometry').$type<{ type: string; coordinates: unknown }>(),
	// Retrato do que o operador viu (datas, cenas, parâmetros), para a resposta continuar fazendo sentido depois
	context: jsonb('context').$type<Record<string, unknown>>().notNull(),
	note: text('note'),
	createdBy: uuid('created_by')
		.notNull()
		.references(() => users.id, { onDelete: 'restrict' }),
	createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
