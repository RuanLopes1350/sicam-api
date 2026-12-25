import { asc, eq, sql } from 'drizzle-orm';
import { type DbExecutor, getDb } from '../config/dbConfig.js';
import { assessmentComparisons, type ContourVariants, operatorAssessments } from '../config/db/schema/assessments.js';
import { analysisCases } from '../config/db/schema/cases.js';
import { analysisRuns } from '../config/db/schema/runs.js';
import { parseDatabaseError } from '../utils/helpers/dbErrors.js';
import type { AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';

export type NewAssessment = typeof operatorAssessments.$inferInsert;
export type AssessmentRow = typeof operatorAssessments.$inferSelect;

export interface PartialChangeRow {
	featureId: string;
	areaHa: number;
	meanNdviT0: number;
	meanNdviT1: number;
	geometry: { type: 'Polygon'; coordinates: number[][][] };
	// Metros até o desmatamento mais próximo da mesma análise (null sem desmatamento)
	distanceToDeforestationM: number | null;
}

export interface ReferenceMeasure {
	valid: boolean;
	insideLot: boolean;
	areaHa: number;
}

class AssessmentRepository {
	async findRunContext(runId: string, db: DbExecutor = getDb()) {
		try {
			const [row] = await db
				.select({
					status: analysisRuns.status,
					engineVersion: analysisRuns.engineVersion,
					algorithmParams: analysisRuns.algorithmParams,
					t0Provider: analysisRuns.t0Provider,
					t1Provider: analysisRuns.t1Provider,
					t0ItemIds: analysisRuns.t0ItemIds,
					t1ItemIds: analysisRuns.t1ItemIds,
					t0AcquiredAt: analysisRuns.t0AcquiredAt,
					t1AcquiredAt: analysisRuns.t1AcquiredAt,
					t0StacMetadata: analysisRuns.t0StacMetadata,
					t1StacMetadata: analysisRuns.t1StacMetadata,
					utmSrid: analysisCases.utmSrid,
					aoiGeoJson: sql<AoiPolygonGeoJson>`(ST_AsGeoJSON(${analysisCases.aoiGeom}, 7)::jsonb - 'crs')`,
				})
				.from(analysisRuns)
				.innerJoin(analysisCases, eq(analysisRuns.caseId, analysisCases.id))
				.where(eq(analysisRuns.id, runId))
				.limit(1);
			return row ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.findRunContext');
		}
	}

	async findComparison(runId: string, db: DbExecutor = getDb()): Promise<ContourVariants | null> {
		try {
			const [row] = await db
				.select({ variants: assessmentComparisons.variants })
				.from(assessmentComparisons)
				.where(eq(assessmentComparisons.runId, runId))
				.limit(1);
			return row?.variants ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.findComparison');
		}
	}

	// Dois pedidos ao mesmo tempo calculam o mesmo; fica o primeiro gravado
	async saveComparison(runId: string, variants: ContourVariants, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db.insert(assessmentComparisons).values({ runId, variants }).onConflictDoNothing();
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.saveComparison');
		}
	}

	async listPartialChanges(runId: string, db: DbExecutor = getDb()): Promise<PartialChangeRow[]> {
		try {
			const result = await db.execute(sql`
				SELECT f.id AS "featureId",
					f.area_ha::float8 AS "areaHa",
					f.mean_ndvi_t0::float8 AS "meanNdviT0",
					f.mean_ndvi_t1::float8 AS "meanNdviT1",
					(ST_AsGeoJSON(f.geom, 7)::jsonb - 'crs') AS geometry,
					(SELECT MIN(ST_Distance(f.geom::geography, d.geom::geography))
						FROM detected_features d
						WHERE d.run_id = f.run_id AND d.feature_class = 'deforestation')::float8 AS "distanceToDeforestationM"
				FROM detected_features f
				WHERE f.run_id = ${runId} AND f.feature_class = 'degradation' AND f.review_status <> 'dismissed_noise'
				ORDER BY f.area_ha DESC, f.id
			`);
			return result.rows as unknown as PartialChangeRow[];
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.listPartialChanges');
		}
	}

	async insert(values: NewAssessment, db: DbExecutor = getDb()): Promise<AssessmentRow> {
		try {
			const [row] = await db.insert(operatorAssessments).values(values).returning();
			return row!;
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.insert');
		}
	}

	// Da mais antiga para a mais nova
	async listByRun(runId: string, db: DbExecutor = getDb()): Promise<AssessmentRow[]> {
		try {
			return await db
				.select()
				.from(operatorAssessments)
				.where(eq(operatorAssessments.runId, runId))
				.orderBy(asc(operatorAssessments.createdAt), asc(operatorAssessments.id));
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.listByRun');
		}
	}

	async listAll(db: DbExecutor = getDb()): Promise<AssessmentRow[]> {
		try {
			return await db
				.select()
				.from(operatorAssessments)
				.orderBy(asc(operatorAssessments.createdAt), asc(operatorAssessments.id));
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.listAll');
		}
	}

	// Confere o polígono desenhado: geometria válida, sobre o lote e a área dele em hectares
	async measureReference(runId: string, geometry: string, db: DbExecutor = getDb()): Promise<ReferenceMeasure> {
		try {
			const result = await db.execute(sql`
				WITH ref AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON(${geometry}), 4674) AS g)
				SELECT ST_IsValid(ref.g) AS valid,
					CASE WHEN ST_IsValid(ref.g) THEN ST_Intersects(ref.g, c.aoi_geom) ELSE false END AS "insideLot",
					CASE WHEN ST_IsValid(ref.g) THEN ST_Area(ST_Transform(ref.g, c.utm_srid)) / 10000 ELSE 0 END::float8 AS "areaHa"
				FROM ref, analysis_runs r JOIN analysis_cases c ON c.id = r.case_id
				WHERE r.id = ${runId}
			`);
			return result.rows[0] as unknown as ReferenceMeasure;
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.measureReference');
		}
	}

	// Quanto o contorno bate com o desenho (0 a 1: área em comum sobre a área somada),
	// contando só as áreas do contorno que encostam no desenho
	async measureAgreement(reference: string, variant: string, db: DbExecutor = getDb()): Promise<number> {
		try {
			const result = await db.execute(sql`
				WITH ref AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON(${reference}), 4674) AS g),
				parts AS (
					SELECT ST_Union(p.geom) AS g
					FROM ref, ST_Dump(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${variant}), 4674))) p
					WHERE ST_Intersects(p.geom, ref.g)
				)
				SELECT COALESCE(ST_Area(ST_Intersection(parts.g, ref.g)) / NULLIF(ST_Area(ST_Union(parts.g, ref.g)), 0), 0)::float8 AS agreement
				FROM ref, parts
			`);
			return Number((result.rows[0] as { agreement: number }).agreement.toFixed(3));
		} catch (error) {
			throw parseDatabaseError(error, 'AssessmentRepository.measureAgreement');
		}
	}
}

export default new AssessmentRepository();
