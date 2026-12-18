import { desc, eq } from 'drizzle-orm';
import { type DbExecutor, getDb } from '../config/dbConfig.js';
import { analysisCases } from '../config/db/schema/cases.js';
import { analysisSeries, seriesExports } from '../config/db/schema/series.js';
import { parseDatabaseError } from '../utils/helpers/dbErrors.js';

export interface FinishSeriesExportInput {
	storageBucket: string;
	pdfStorageKey: string;
	pdfSizeBytes: number;
	pdfSha256: string;
	zipStorageKey: string;
	zipSizeBytes: number;
	zipSha256: string;
	fileCount: number;
	manifest: Record<string, unknown>;
}

class SeriesExportRepository {
	async create(
		input: { seriesId: string; upscale: number; focus: 'aoi' | 'contexto'; mainImage: string; requestedBy: string },
		db: DbExecutor = getDb(),
	) {
		try {
			const [row] = await db.insert(seriesExports).values(input).returning();
			return row!;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.create');
		}
	}

	async findById(id: string, db: DbExecutor = getDb()) {
		try {
			const [row] = await db.select().from(seriesExports).where(eq(seriesExports.id, id)).limit(1);
			return row ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.findById');
		}
	}

	async hasActiveForSeries(seriesId: string, db: DbExecutor = getDb()): Promise<boolean> {
		try {
			const rows = await db
				.select({ status: seriesExports.status })
				.from(seriesExports)
				.where(eq(seriesExports.seriesId, seriesId));
			return rows.some((r) => r.status === 'queued' || r.status === 'processing');
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.hasActiveForSeries');
		}
	}

	async listBySeries(seriesId: string, db: DbExecutor = getDb()) {
		try {
			return await db
				.select()
				.from(seriesExports)
				.where(eq(seriesExports.seriesId, seriesId))
				.orderBy(desc(seriesExports.queuedAt))
				.limit(20);
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.listBySeries');
		}
	}

	async findForDownload(id: string, db: DbExecutor = getDb()) {
		try {
			const [row] = await db
				.select({ exp: seriesExports, seriesNumber: analysisSeries.seriesNumber, caseId: analysisSeries.caseId, protocolCode: analysisCases.protocolCode })
				.from(seriesExports)
				.innerJoin(analysisSeries, eq(seriesExports.seriesId, analysisSeries.id))
				.innerJoin(analysisCases, eq(analysisSeries.caseId, analysisCases.id))
				.where(eq(seriesExports.id, id))
				.limit(1);
			return row ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.findForDownload');
		}
	}

	async markProcessing(id: string, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db.update(seriesExports).set({ status: 'processing', errorCode: null, errorDetail: null }).where(eq(seriesExports.id, id));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.markProcessing');
		}
	}

	async markReady(id: string, input: FinishSeriesExportInput, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db
				.update(seriesExports)
				.set({ status: 'ready', ...input, errorCode: null, errorDetail: null, finishedAt: new Date() })
				.where(eq(seriesExports.id, id));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.markReady');
		}
	}

	async markFailed(id: string, errorCode: string, errorDetail: string, db: DbExecutor = getDb()): Promise<void> {
		try {
			await db
				.update(seriesExports)
				.set({ status: 'failed', errorCode, errorDetail: errorDetail.slice(0, 500), finishedAt: new Date() })
				.where(eq(seriesExports.id, id));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesExportRepository.markFailed');
		}
	}
}

export default new SeriesExportRepository();
