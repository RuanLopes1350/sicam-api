import { z } from 'zod';
import { stacProviderEnum } from '../../config/db/schema/enums.js';
import { CustomAlgorithmParamsSchema } from '../geo/core/ndviClassifier.js';
import { CaseOperatorSummarySchema } from './caseValidation.js';

// Sentinel-2 L2A só tem cobertura consistente no Brasil a partir de 2016/2017.
// Anos anteriores (âncora legal 2008 e referência 1998) vêm de outra fonte e são pedidos em `anchorYears`.
export const MIN_SERIES_YEAR = 2016;
export const MAX_SERIES_YEARS = 25;
export const MAX_SEASON_SPAN_DAYS = 180;
export const DEFAULT_SEASON = { start: '06-01', end: '09-30' } as const;

const MONTH_DAY = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/;

function seasonSpanDays(start: string, end: string): number {
	// Ano não bissexto de referência: só importa a diferença entre as duas datas
	const a = Date.parse(`2001-${start}T00:00:00Z`);
	const b = Date.parse(`2001-${end}T00:00:00Z`);
	return (b - a) / 86_400_000;
}

export const SeriesSeasonSchema = z
	.object({
		start: z.string().regex(MONTH_DAY, "Use o formato 'MM-DD'."),
		end: z.string().regex(MONTH_DAY, "Use o formato 'MM-DD'."),
	})
	.strict()
	.refine((s) => Number.isFinite(seasonSpanDays(s.start, s.end)) && seasonSpanDays(s.start, s.end) >= 0, {
		message: 'A estação deve terminar após o início, dentro do mesmo ano civil.',
	})
	.refine((s) => seasonSpanDays(s.start, s.end) <= MAX_SEASON_SPAN_DAYS, {
		message: `A estação não pode exceder ${MAX_SEASON_SPAN_DAYS} dias.`,
	});

export const SeriesIdParamsSchema = z.object({ seriesId: z.string().uuid() }).strict();

export const CreateSeriesHeadersSchema = z.object({
	'idempotency-key': z.string().uuid(),
});

export function buildCreateSeriesBodySchema(currentYear: number = new Date().getUTCFullYear()) {
	return z
		.object({
			// fixed_years: o operador informa os anos. back_to_forest: o sistema decide os anos
			// (do ano de referência voltando até achar mata + N anos antes do desmate).
			// annual_history: todos os anos desde 2016 até a referência, com a regra temporal
			strategy: z.enum(['fixed_years', 'back_to_forest', 'annual_history']).default('fixed_years'),
			years: z
				.array(z.number().int().min(MIN_SERIES_YEAR).max(currentYear))
				.min(2)
				.max(MAX_SERIES_YEARS)
				.refine((ys) => new Set(ys).size === ys.length, {
					message: 'years não pode conter anos duplicados.',
				})
				.optional(),
			referenceYear: z.number().int().min(MIN_SERIES_YEAR).max(currentYear).optional(),
			yearsBeforeClearing: z.number().int().min(1).max(5).default(2),
			// Tolerância (% da área hoje sem mata) para considerar que um ano anterior "ganhou" mata
			minGainPct: z.number().min(1).max(50).default(5),
			minYear: z.number().int().min(MIN_SERIES_YEAR).max(currentYear).default(MIN_SERIES_YEAR),
			anchorYears: z
				.array(z.number().int().min(1985).max(currentYear))
				.max(2)
				.refine((years) => new Set(years).size === years.length, {
					message: 'anchorYears não pode conter anos duplicados.',
				})
				.default([]),
			season: SeriesSeasonSchema.default({ ...DEFAULT_SEASON }),
			providers: z
				.array(z.enum(stacProviderEnum.enumValues))
				.min(1)
				.max(2)
				.default(['aws_earth_search', 'inpe_bdc']),
			maxGlobalCloudPct: z.number().min(0).max(100).default(60),
			maxAoiCloudPct: z.number().min(0).max(100).default(30),
			minAoiCoveragePct: z.number().min(1).max(100).default(90),
			comparisonMode: z.enum(['consecutive', 'to_reference', 'both']).default('consecutive'),
			presetName: z.enum(['TECHNICAL_STANDARD', 'CONSERVATIVE', 'CUSTOM']),
			customParams: CustomAlgorithmParamsSchema.nullable().optional(),
		})
		.strict()
		.superRefine((body, ctx) => {
			if (body.strategy === 'fixed_years' && !body.years) {
				ctx.addIssue({ code: 'custom', path: ['years'], message: "years é obrigatório com strategy 'fixed_years'." });
			}
			if (body.strategy === 'annual_history' && body.years) {
				ctx.addIssue({ code: 'custom', path: ['years'], message: "years não é aceito com strategy 'annual_history'." });
			}
			if (body.strategy === 'annual_history' && body.referenceYear !== undefined && body.referenceYear <= MIN_SERIES_YEAR) {
				ctx.addIssue({ code: 'custom', path: ['referenceYear'], message: `referenceYear deve ser posterior a ${MIN_SERIES_YEAR}.` });
			}
			if (body.strategy === 'back_to_forest' && body.years) {
				ctx.addIssue({
					code: 'custom',
					path: ['years'],
					message: "years não é aceito com strategy 'back_to_forest' (os anos são decididos pelo sistema).",
				});
			}
			if (body.strategy === 'back_to_forest' && body.referenceYear !== undefined && body.referenceYear < body.minYear) {
				ctx.addIssue({ code: 'custom', path: ['referenceYear'], message: 'referenceYear não pode ser anterior a minYear.' });
			}
		});
}

export const CreateSeriesBodySchema = buildCreateSeriesBodySchema();
export type CreateSeriesBody = z.infer<ReturnType<typeof buildCreateSeriesBodySchema>>;

const SeriesStatusSchema = z.enum(['planning', 'running', 'ready_for_review', 'partial', 'failed']);

export const CreateSeriesAcceptedResponseSchema = z
	.object({
		seriesId: z.string().uuid(),
		caseId: z.string().uuid(),
		seriesNumber: z.number().int(),
		status: SeriesStatusSchema,
		years: z.array(z.number().int()),
		statusUrl: z.string(),
	})
	.strict();

export const SeriesEpochSchema = z
	.object({
		id: z.string().uuid(),
		year: z.number().int(),
		status: z.enum(['pending', 'selected', 'unusable', 'no_scene', 'error']),
		role: z.enum(['reference', 'clearing', 'forest', 'pre_clearing', 'floor']).nullable(),
		forestCoverPct: z.number().nullable(),
		forestValidPct: z.number().nullable(),
		forestInClearedPct: z.number().nullable(),
		provider: z.enum(stacProviderEnum.enumValues).nullable(),
		collection: z.string().nullable(),
		itemIds: z.array(z.string()),
		acquiredAt: z.string().datetime().nullable(),
		aoiCloudPct: z.number().nullable(),
		aoiCoveragePct: z.number().nullable(),
		candidatesEvaluated: z.number().int().nullable(),
		rejectionReason: z.string().nullable(),
	})
	.strict();

export const SeriesComparisonSchema = z
	.object({
		runId: z.string().uuid(),
		version: z.number().int(),
		fromYear: z.number().int(),
		toYear: z.number().int(),
		status: z.string(),
		errorCode: z.string().nullable(),
		deforestationHa: z.number().nullable(),
		degradationHa: z.number().nullable(),
		regrowthHa: z.number().nullable(),
		cloudMaskedHa: z.number().nullable(),
		dataDegraded: z.boolean(),
	})
	.strict();

export const SeriesProgressSchema = z
	.object({
		totalComparisons: z.number().int(),
		completed: z.number().int(),
		failed: z.number().int(),
		running: z.number().int(),
	})
	.strict();

export const SeriesAnchorSummarySchema = z
	.object({
		year: z.number().int(),
		sensor: z.string(),
		sceneId: z.string(),
		acquiredAt: z.string(),
		daysFromCutoff: z.number().int(),
		validPct: z.number(),
		forestCoverPct: z.number(),
		clearedNowHa: z.number(),
		consolidatedHa: z.number(),
		afterCutoffHa: z.number(),
		ambiguousHa: z.number(),
		undeterminedHa: z.number(),
		paired: z.boolean(),
		controlSceneId: z.string().nullable(),
		rgbStorageKey: z.string().nullable().optional(),
		rgbSha256: z.string().nullable().optional(),
	})
	.strict();

export const SeriesPlanSummarySchema = z
	.object({
		outcome: z.enum(['forest_found', 'forest_present_now', 'forest_not_found', 'insufficient_epochs']),
		referenceYear: z.number().int().nullable(),
		forestYear: z.number().int().nullable(),
		clearingYear: z.number().int().nullable(),
		startYear: z.number().int().nullable(),
		years: z.array(z.number().int()),
		notes: z.array(z.string()),
		clearedAreaPct: z.number().nullable().optional(),
		temporal: z
			.object({
				startYear: z.number().int(),
				endYear: z.number().int(),
				intervals: z.array(
					z.object({ lastForestYear: z.number().int(), firstClearedYear: z.number().int(), areaHa: z.number() }).strict(),
				),
				suppressedHa: z.number(),
				regrowthHa: z.number(),
			})
			.strict()
			.optional(),
		anchor: SeriesAnchorSummarySchema.nullable().optional(),
		historicalAnchors: z.array(SeriesAnchorSummarySchema).optional(),
	})
	.strict();

export const SeriesDetailResponseSchema = z
	.object({
		id: z.string().uuid(),
		caseId: z.string().uuid(),
		seriesNumber: z.number().int(),
		status: SeriesStatusSchema,
		referenceYear: z.number().int(),
		anchorYears: z.array(z.number().int()),
		years: z.array(z.number().int()),
		season: z.object({ start: z.string(), end: z.string() }).strict(),
		providers: z.array(z.enum(stacProviderEnum.enumValues)),
		maxGlobalCloudPct: z.number(),
		maxAoiCloudPct: z.number(),
		minAoiCoveragePct: z.number(),
		comparisonMode: z.enum(['consecutive', 'to_reference', 'both']),
		presetName: z.string(),
		isCustomParams: z.boolean(),
		engineVersion: z.string(),
		strategy: z.enum(['fixed_years', 'back_to_forest', 'annual_history']),
		yearsBeforeClearing: z.number().int(),
		minGainPct: z.number(),
		minYear: z.number().int(),
		planSummary: SeriesPlanSummarySchema.nullable(),
		epochs: z.array(SeriesEpochSchema),
		comparisons: z.array(SeriesComparisonSchema),
		progress: SeriesProgressSchema,
		executedBy: CaseOperatorSummarySchema,
		errorCode: z.string().nullable(),
		errorDetail: z.string().nullable(),
		queuedAt: z.string().datetime(),
		plannedAt: z.string().datetime().nullable(),
		finishedAt: z.string().datetime().nullable(),
	})
	.strict();

export const SeriesListItemSchema = z
	.object({
		id: z.string().uuid(),
		seriesNumber: z.number().int(),
		status: SeriesStatusSchema,
		referenceYear: z.number().int(),
		years: z.array(z.number().int()),
		progress: SeriesProgressSchema,
		queuedAt: z.string().datetime(),
	})
	.strict();

export const SeriesListResponseSchema = z.object({ items: z.array(SeriesListItemSchema) }).strict();
