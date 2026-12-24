import {
	boolean,
	integer,
	bigint,
	jsonb,
	numeric,
	pgEnum,
	pgTable,
	text,
	timestamp,
	unique,
	uuid,
} from 'drizzle-orm/pg-core';
import type { AlgorithmParams } from '../../presets.js';
import { analysisCases } from './cases.js';
import { stacProviderEnum } from './enums.js';
import { users } from './users.js';

export const seriesStatusEnum = pgEnum('series_status', [
	'planning',
	'running',
	'ready_for_review',
	'partial',
	'failed',
]);

export const seriesEpochStatusEnum = pgEnum('series_epoch_status', [
	'pending',
	'selected',
	'unusable',
	'no_scene',
	'error',
]);

export type SeriesStatus = (typeof seriesStatusEnum.enumValues)[number];
export type SeriesEpochStatus = (typeof seriesEpochStatusEnum.enumValues)[number];
export type SeriesComparisonMode = 'consecutive' | 'to_reference' | 'both';
export type SeriesStrategy = 'fixed_years' | 'back_to_forest' | 'annual_history';
export type SeriesEpochRole = 'reference' | 'clearing' | 'forest' | 'pre_clearing' | 'floor';

// Cruzamento com a âncora legal (Landsat próximo a 22/07/2008): área hoje sem mata, separada em
// já sem mata na âncora (consolidada), com mata na âncora (desmatada depois) e indeterminada (nuvem)
export interface SeriesAnchorSummary {
	year: number;
	sensor: string;
	sceneId: string;
	acquiredAt: string;
	daysFromCutoff: number;
	validPct: number;
	forestCoverPct: number;
	clearedNowHa: number;
	consolidatedHa: number;
	afterCutoffHa: number;
	// Landsat de controle vê mata onde o Sentinel-2 vê sem mata (discordância de sensor)
	ambiguousHa: number;
	undeterminedHa: number;
	// true = comparação Landsat × Landsat (viés de sensor neutralizado); false = Landsat × Sentinel-2
	paired: boolean;
	controlSceneId: string | null;
	// Miniatura em cor verdadeira da cena da âncora, guardada no storage privado (para o quadro temporal)
	rgbStorageKey?: string | null;
	rgbSha256?: string | null;
}

// Resultado da regra temporal (só na estratégia 'annual_history')
export interface SeriesTemporalSummary {
	startYear: number;
	endYear: number;
	// Primeira supressão: entre o último ano com mata e o primeiro sem ela
	intervals: Array<{ lastForestYear: number; firstClearedYear: number; areaHa: number }>;
	suppressedHa: number;
	// Parte suprimida que voltou a ter vegetação na observação mais recente
	regrowthHa: number;
}

export interface SeriesPlanSummary {
	temporal?: SeriesTemporalSummary;
	anchor?: SeriesAnchorSummary | null;
	outcome: 'forest_found' | 'forest_present_now' | 'forest_not_found' | 'insufficient_epochs';
	clearedAreaPct?: number | null;
	referenceYear: number | null;
	forestYear: number | null;
	clearingYear: number | null;
	startYear: number | null;
	years: number[];
	notes: string[];
	// Anos anteriores ao marco legal (ex.: 1998), usados só como imagem de referência
	historicalAnchors?: SeriesAnchorSummary[];
}

export const analysisSeries = pgTable(
	'analysis_series',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		caseId: uuid('case_id')
			.notNull()
			.references(() => analysisCases.id, { onDelete: 'restrict' }),
		seriesNumber: integer('series_number').notNull(),
		status: seriesStatusEnum('status').notNull().default('planning'),
		referenceYear: integer('reference_year').notNull(),
		anchorYears: integer('anchor_years').array().notNull().default([]),
		years: integer('years').array().notNull(),
		seasonStart: text('season_start').notNull(),
		seasonEnd: text('season_end').notNull(),
		providers: stacProviderEnum('providers').array().notNull(),
		maxGlobalCloudPct: numeric('max_global_cloud_pct', { precision: 5, scale: 2 }).notNull(),
		maxAoiCloudPct: numeric('max_aoi_cloud_pct', { precision: 5, scale: 2 }).notNull(),
		minAoiCoveragePct: numeric('min_aoi_coverage_pct', { precision: 5, scale: 2 }).notNull(),
		comparisonMode: text('comparison_mode').$type<SeriesComparisonMode>().notNull(),
		presetName: text('preset_name').notNull(),
		isCustomParams: boolean('is_custom_params').notNull().default(false),
		algorithmParams: jsonb('algorithm_params').$type<AlgorithmParams>().notNull(),
		engineVersion: text('engine_version').notNull(),
		strategy: text('strategy').$type<SeriesStrategy>().notNull().default('fixed_years'),
		yearsBeforeClearing: integer('years_before_clearing').notNull().default(2),
		minGainPct: numeric('min_gain_pct', { precision: 5, scale: 2 }).notNull().default('5'),
		minYear: integer('min_year').notNull().default(2016),
		planSummary: jsonb('plan_summary').$type<SeriesPlanSummary>(),
		bullmqJobId: text('bullmq_job_id'),
		errorCode: text('error_code'),
		errorDetail: text('error_detail'),
		createdBy: uuid('created_by')
			.notNull()
			.references(() => users.id, { onDelete: 'restrict' }),
		queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
		plannedAt: timestamp('planned_at', { withTimezone: true }),
		finishedAt: timestamp('finished_at', { withTimezone: true }),
	},
	(t) => [unique('analysis_series_case_number_key').on(t.caseId, t.seriesNumber)],
);

export const analysisSeriesEpochs = pgTable(
	'analysis_series_epochs',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		seriesId: uuid('series_id')
			.notNull()
			.references(() => analysisSeries.id, { onDelete: 'restrict' }),
		year: integer('year').notNull(),
		status: seriesEpochStatusEnum('status').notNull().default('pending'),
		provider: stacProviderEnum('provider'),
		collection: text('collection'),
		itemIds: text('item_ids').array(),
		acquiredAt: timestamp('acquired_at', { withTimezone: true }),
		aoiCloudPct: numeric('aoi_cloud_pct', { precision: 5, scale: 2 }),
		aoiCoveragePct: numeric('aoi_coverage_pct', { precision: 5, scale: 2 }),
		sceneMetadata: jsonb('scene_metadata').$type<Record<string, unknown>>(),
		role: text('role').$type<SeriesEpochRole>(),
		forestCoverPct: numeric('forest_cover_pct', { precision: 5, scale: 2 }),
		forestValidPct: numeric('forest_valid_pct', { precision: 5, scale: 2 }),
		forestInClearedPct: numeric('forest_in_cleared_pct', { precision: 5, scale: 2 }),
		candidatesEvaluated: integer('candidates_evaluated'),
		rejectionReason: text('rejection_reason'),
		updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [unique('analysis_series_epochs_series_year_key').on(t.seriesId, t.year)],
);

export const seriesExportStatusEnum = pgEnum('series_export_status', ['queued', 'processing', 'ready', 'failed']);
export type SeriesExportStatus = (typeof seriesExportStatusEnum.enumValues)[number];

export const seriesExports = pgTable('series_exports', {
	id: uuid('id').primaryKey().defaultRandom(),
	seriesId: uuid('series_id')
		.notNull()
		.references(() => analysisSeries.id, { onDelete: 'restrict' }),
	status: seriesExportStatusEnum('status').notNull().default('queued'),
	upscale: integer('upscale').notNull().default(2),
	focus: text('focus').$type<'aoi' | 'contexto'>().notNull().default('aoi'),
	mainImage: text('main_image').notNull().default('auto'),
	requestedBy: uuid('requested_by')
		.notNull()
		.references(() => users.id, { onDelete: 'restrict' }),
	storageBucket: text('storage_bucket'),
	pdfStorageKey: text('pdf_storage_key'),
	pdfSizeBytes: bigint('pdf_size_bytes', { mode: 'number' }),
	pdfSha256: text('pdf_sha256'),
	zipStorageKey: text('zip_storage_key'),
	zipSizeBytes: bigint('zip_size_bytes', { mode: 'number' }),
	zipSha256: text('zip_sha256'),
	fileCount: integer('file_count'),
	manifest: jsonb('manifest').$type<Record<string, unknown>>(),
	errorCode: text('error_code'),
	errorDetail: text('error_detail'),
	queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
	finishedAt: timestamp('finished_at', { withTimezone: true }),
});

// Cenas em dúvida de nuvem sobre o lote e a resposta do analista
export const seriesImageReviews = pgTable(
	'series_image_reviews',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		seriesId: uuid('series_id')
			.notNull()
			.references(() => analysisSeries.id, { onDelete: 'cascade' }),
		year: integer('year').notNull(),
		sceneId: text('scene_id').notNull(),
		acquiredAt: text('acquired_at').notNull(),
		cloudPct: numeric('cloud_pct', { precision: 5, scale: 1 }).notNull(),
		// PNG pequeno do lote, em base64
		thumbnailPng: text('thumbnail_png').notNull(),
		// Vazio enquanto ninguém respondeu
		decision: text('decision').$type<'approved' | 'rejected'>(),
		decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'restrict' }),
		decidedAt: timestamp('decided_at', { withTimezone: true }),
		createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [unique('series_image_reviews_series_scene_key').on(t.seriesId, t.sceneId)],
);
