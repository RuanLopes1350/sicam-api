import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { analysisCases } from '../config/db/schema/cases.js';
import { analysisRuns } from '../config/db/schema/runs.js';
import {
	analysisSeries,
	analysisSeriesEpochs,
	type SeriesComparisonMode,
	type SeriesEpochRole,
	type SeriesEpochStatus,
	type SeriesPlanSummary,
	type SeriesStatus,
	type SeriesStrategy,
} from '../config/db/schema/series.js';
import { users } from '../config/db/schema/users.js';
import type { StacProvider } from '../config/db/schema/enums.js';
import { type DbExecutor, getDb } from '../config/dbConfig.js';
import type { AlgorithmParams } from '../config/presets.js';
import { parseDatabaseError } from '../utils/helpers/dbErrors.js';

export interface CreateSeriesPersistInput {
	caseId: string;
	seriesNumber: number;
	referenceYear: number;
	anchorYears: number[];
	years: number[];
	seasonStart: string;
	seasonEnd: string;
	providers: StacProvider[];
	maxGlobalCloudPct: number;
	maxAoiCloudPct: number;
	minAoiCoveragePct: number;
	comparisonMode: SeriesComparisonMode;
	presetName: string;
	isCustomParams: boolean;
	algorithmParams: AlgorithmParams;
	engineVersion: string;
	createdBy: string;
	strategy: SeriesStrategy;
	yearsBeforeClearing: number;
	minGainPct: number;
	minYear: number;
}

export interface UpdateEpochInput {
	status: SeriesEpochStatus;
	provider?: StacProvider | null;
	collection?: string | null;
	itemIds?: string[] | null;
	acquiredAt?: Date | null;
	aoiCloudPct?: number | null;
	aoiCoveragePct?: number | null;
	sceneMetadata?: Record<string, unknown> | null;
	candidatesEvaluated?: number | null;
	rejectionReason?: string | null;
	forestCoverPct?: number | null;
	forestValidPct?: number | null;
}

const ACTIVE_RUN_STATUS_LIST = ['queued', 'fetching_bands', 'processing_ndvi', 'vectorizing'] as const;

class SeriesRepository {
	async getNextSeriesNumber(caseId: string, tx: DbExecutor): Promise<number> {
		try {
			const result = await tx.execute(
				sql`SELECT (COALESCE(MAX(series_number), 0) + 1)::int AS next_num FROM analysis_series WHERE case_id = ${caseId}::uuid`,
			);
			return Number((result.rows[0] as { next_num?: number } | undefined)?.next_num ?? 1);
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.getNextSeriesNumber');
		}
	}

	async lockUserAndCase(userId: string, caseId: string, tx: DbExecutor): Promise<void> {
		try {
			await tx.execute(sql`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`);
			await tx.execute(sql`SELECT id FROM analysis_cases WHERE id = ${caseId}::uuid FOR UPDATE`);
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.lockUserAndCase');
		}
	}

	async countActiveSeriesByUser(userId: string, db: DbExecutor = getDb()): Promise<number> {
		try {
			const [row] = await db
				.select({ count: sql<number>`COUNT(*)::int` })
				.from(analysisSeries)
				.where(
					and(
						eq(analysisSeries.createdBy, userId),
						inArray(analysisSeries.status, ['planning', 'running']),
					),
				);
			return Number(row?.count ?? 0);
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.countActiveSeriesByUser');
		}
	}

	async createSeriesWithEpochs(input: CreateSeriesPersistInput, tx: DbExecutor) {
		try {
			const [series] = await tx
				.insert(analysisSeries)
				.values({
					caseId: input.caseId,
					seriesNumber: input.seriesNumber,
					status: 'planning',
					referenceYear: input.referenceYear,
					anchorYears: input.anchorYears,
					years: input.years,
					seasonStart: input.seasonStart,
					seasonEnd: input.seasonEnd,
					providers: input.providers,
					maxGlobalCloudPct: input.maxGlobalCloudPct.toFixed(2),
					maxAoiCloudPct: input.maxAoiCloudPct.toFixed(2),
					minAoiCoveragePct: input.minAoiCoveragePct.toFixed(2),
					comparisonMode: input.comparisonMode,
					presetName: input.presetName,
					isCustomParams: input.isCustomParams,
					algorithmParams: input.algorithmParams,
					engineVersion: input.engineVersion,
					createdBy: input.createdBy,
					strategy: input.strategy,
					yearsBeforeClearing: input.yearsBeforeClearing,
					minGainPct: input.minGainPct.toFixed(2),
					minYear: input.minYear,
				})
				.returning({
					id: analysisSeries.id,
					caseId: analysisSeries.caseId,
					seriesNumber: analysisSeries.seriesNumber,
					status: analysisSeries.status,
					years: analysisSeries.years,
				});

			if (input.years.length > 0) await tx.insert(analysisSeriesEpochs).values(
				input.years.map((year) => ({ seriesId: series!.id, year, status: 'pending' as const })),
			);

			return series!;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.createSeriesWithEpochs');
		}
	}

	async attachJobId(seriesId: string, jobId: string, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db.update(analysisSeries).set({ bullmqJobId: jobId }).where(eq(analysisSeries.id, seriesId));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.attachJobId');
		}
	}

	async findSeriesForPlanning(seriesId: string, db: DbExecutor = getDb()) {
		try {
			const [row] = await db
				.select()
				.from(analysisSeries)
				.where(eq(analysisSeries.id, seriesId))
				.limit(1);
			return row ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.findSeriesForPlanning');
		}
	}

	async findEpochs(seriesId: string, db: DbExecutor = getDb()) {
		try {
			return await db
				.select()
				.from(analysisSeriesEpochs)
				.where(eq(analysisSeriesEpochs.seriesId, seriesId))
				.orderBy(asc(analysisSeriesEpochs.year));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.findEpochs');
		}
	}

	async updateEpoch(epochId: string, patch: UpdateEpochInput, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db
				.update(analysisSeriesEpochs)
				.set({
					status: patch.status,
					provider: patch.provider ?? null,
					collection: patch.collection ?? null,
					itemIds: patch.itemIds ?? null,
					acquiredAt: patch.acquiredAt ?? null,
					aoiCloudPct: patch.aoiCloudPct != null ? patch.aoiCloudPct.toFixed(2) : null,
					aoiCoveragePct: patch.aoiCoveragePct != null ? patch.aoiCoveragePct.toFixed(2) : null,
					sceneMetadata: patch.sceneMetadata ?? null,
					candidatesEvaluated: patch.candidatesEvaluated ?? null,
					rejectionReason: patch.rejectionReason ?? null,
					forestCoverPct: patch.forestCoverPct != null ? patch.forestCoverPct.toFixed(2) : null,
					forestValidPct: patch.forestValidPct != null ? patch.forestValidPct.toFixed(2) : null,
					updatedAt: new Date(),
				})
				.where(eq(analysisSeriesEpochs.id, epochId));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.updateEpoch');
		}
	}

	// Estratégia adaptativa: épocas nascem durante o planejamento (idempotente por série+ano)
	async ensureEpoch(seriesId: string, year: number, db: DbExecutor = getDb()) {
		try {
			await db
				.insert(analysisSeriesEpochs)
				.values({ seriesId, year, status: 'pending' })
				.onConflictDoNothing({ target: [analysisSeriesEpochs.seriesId, analysisSeriesEpochs.year] });
			const [row] = await db
				.select()
				.from(analysisSeriesEpochs)
				.where(and(eq(analysisSeriesEpochs.seriesId, seriesId), eq(analysisSeriesEpochs.year, year)))
				.limit(1);
			return row!;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.ensureEpoch');
		}
	}

	async setEpochForestCover(
		epochId: string,
		coverPct: number,
		validPct: number,
		forestInClearedPct: number | null,
		db: DbExecutor = getDb(),
	): Promise<void> {
		try {
			await db
				.update(analysisSeriesEpochs)
				.set({
					forestCoverPct: coverPct.toFixed(2),
					forestValidPct: validPct.toFixed(2),
					forestInClearedPct: forestInClearedPct != null ? forestInClearedPct.toFixed(2) : null,
				})
				.where(eq(analysisSeriesEpochs.id, epochId));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.setEpochForestCover');
		}
	}

	async setEpochRoles(roles: Array<{ epochId: string; role: SeriesEpochRole }>, db: DbExecutor = getDb()): Promise<void> {
		try {
			for (const { epochId, role } of roles) {
				await db.update(analysisSeriesEpochs).set({ role }).where(eq(analysisSeriesEpochs.id, epochId));
			}
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.setEpochRoles');
		}
	}

	async savePlanOutcome(
		seriesId: string,
		plan: { years: number[]; referenceYear: number; summary: SeriesPlanSummary },
		db: DbExecutor = getDb(),
	): Promise<void> {
		try {
			await db
				.update(analysisSeries)
				.set({ years: plan.years, referenceYear: plan.referenceYear, planSummary: plan.summary })
				.where(eq(analysisSeries.id, seriesId));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.savePlanOutcome');
		}
	}

	async findRunIdByPair(
		seriesId: string,
		fromEpochId: string,
		toEpochId: string,
		db: DbExecutor = getDb(),
	): Promise<string | null> {
		try {
			const [row] = await db
				.select({ id: analysisRuns.id })
				.from(analysisRuns)
				.where(
					and(
						eq(analysisRuns.seriesId, seriesId),
						eq(analysisRuns.seriesFromEpochId, fromEpochId),
						eq(analysisRuns.seriesToEpochId, toEpochId),
					),
				)
				.limit(1);
			return row?.id ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.findRunIdByPair');
		}
	}

	async markPlanned(
		seriesId: string,
		outcome: { status: 'running' | 'failed'; errorCode?: string; errorDetail?: string },
		db: DbExecutor = getDb(),
	): Promise<void> {
		try {
			await db
				.update(analysisSeries)
				.set({
					status: outcome.status,
					plannedAt: new Date(),
					errorCode: outcome.errorCode ?? null,
					errorDetail: outcome.errorDetail?.slice(0, 500) ?? null,
					finishedAt: outcome.status === 'failed' ? new Date() : null,
				})
				.where(eq(analysisSeries.id, seriesId));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.markPlanned');
		}
	}

	async markFailed(
		seriesId: string,
		errorCode: string,
		errorDetail: string,
		db: DbExecutor = getDb(),
	): Promise<void> {
		try {
			await db
				.update(analysisSeries)
				.set({
					status: 'failed',
					errorCode,
					errorDetail: errorDetail.slice(0, 500),
					finishedAt: new Date(),
				})
				.where(and(eq(analysisSeries.id, seriesId), inArray(analysisSeries.status, ['planning', 'running'])));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.markFailed');
		}
	}

	// Recalcula o status agregado da série a partir dos runs filhos (chamado quando um run termina)
	// Devolve o estado da série depois do cálculo (null se a série não existe)
	async refreshStatus(seriesId: string, db: DbExecutor = getDb()): Promise<string | null> {
		try {
			const result = await db.execute(sql`
        WITH agg AS (
          SELECT
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status IN ('queued','fetching_bands','processing_ndvi','vectorizing'))::int AS active,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
          FROM analysis_runs
          WHERE series_id = ${seriesId}::uuid
        )
        UPDATE analysis_series s
        SET
          status = CASE
            WHEN s.planned_at IS NULL THEN s.status
            WHEN agg.total = 0 THEN 'failed'::series_status
            WHEN agg.active > 0 THEN 'running'::series_status
            WHEN agg.failed = agg.total THEN 'failed'::series_status
            WHEN agg.failed > 0 THEN 'partial'::series_status
            ELSE 'ready_for_review'::series_status
          END,
          finished_at = CASE
            WHEN s.planned_at IS NOT NULL AND agg.active = 0 THEN COALESCE(s.finished_at, NOW())
            ELSE NULL
          END
        FROM agg
        WHERE s.id = ${seriesId}::uuid
        RETURNING s.status AS status
      `);
			return (result.rows[0] as { status: string } | undefined)?.status ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.refreshStatus');
		}
	}

	async findSeriesIdByRunId(runId: string, db: DbExecutor = getDb()): Promise<string | null> {
		try {
			const [row] = await db
				.select({ seriesId: analysisRuns.seriesId })
				.from(analysisRuns)
				.where(eq(analysisRuns.id, runId))
				.limit(1);
			return row?.seriesId ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.findSeriesIdByRunId');
		}
	}

	async findDetailById(seriesId: string, db: DbExecutor = getDb()) {
		try {
			const [row] = await db
				.select({
					series: analysisSeries,
					executorId: users.id,
					executorFullName: users.fullName,
					executorRegistrationCode: users.registrationCode,
				})
				.from(analysisSeries)
				.innerJoin(users, eq(analysisSeries.createdBy, users.id))
				.where(eq(analysisSeries.id, seriesId))
				.limit(1);
			if (!row) return null;

			const epochs = await this.findEpochs(seriesId, db);

			const runs = await db
				.select({
					runId: analysisRuns.id,
					version: analysisRuns.version,
					status: analysisRuns.status,
					errorCode: analysisRuns.errorCode,
					fromEpochId: analysisRuns.seriesFromEpochId,
					toEpochId: analysisRuns.seriesToEpochId,
					deforestationHa: analysisRuns.deforestationHa,
					degradationHa: analysisRuns.degradationHa,
					regrowthHa: analysisRuns.regrowthHa,
					cloudMaskedHa: analysisRuns.cloudMaskedHa,
					dataQuality: analysisRuns.dataQuality,
				})
				.from(analysisRuns)
				.where(eq(analysisRuns.seriesId, seriesId))
				.orderBy(asc(analysisRuns.version));

			return { ...row, epochs, runs };
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.findDetailById');
		}
	}

	async listByCase(caseId: string, db: DbExecutor = getDb()) {
		try {
			const seriesRows = await db
				.select()
				.from(analysisSeries)
				.innerJoin(analysisCases, eq(analysisSeries.caseId, analysisCases.id))
				.where(eq(analysisSeries.caseId, caseId))
				.orderBy(desc(analysisSeries.seriesNumber));

			const result = [];
			for (const r of seriesRows) {
				const [agg] = await db
					.select({
						total: sql<number>`COUNT(*)::int`,
						active: sql<number>`COUNT(*) FILTER (WHERE ${analysisRuns.status} IN ('queued','fetching_bands','processing_ndvi','vectorizing'))::int`,
						failed: sql<number>`COUNT(*) FILTER (WHERE ${analysisRuns.status} = 'failed')::int`,
					})
					.from(analysisRuns)
					.where(eq(analysisRuns.seriesId, r.analysis_series.id));
				result.push({ series: r.analysis_series, agg: agg! });
			}
			return result;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesRepository.listByCase');
		}
	}
}

export { ACTIVE_RUN_STATUS_LIST };
export type { SeriesStatus };
export default new SeriesRepository();
