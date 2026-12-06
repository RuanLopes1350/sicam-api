import { eq } from 'drizzle-orm';
import { type DbExecutor, getDb } from '../config/dbConfig.js';
import { appBranding } from '../config/db/schema/branding.js';
import { parseDatabaseError } from '../utils/helpers/dbErrors.js';

export type BrandingRow = typeof appBranding.$inferSelect;

class BrandingRepository {
	async get(db: DbExecutor = getDb()): Promise<BrandingRow> {
		try {
			const [row] = await db.select().from(appBranding).where(eq(appBranding.id, 1)).limit(1);
			if (row) return row;
			const [created] = await db.insert(appBranding).values({ id: 1 }).onConflictDoNothing().returning();
			if (created) return created;
			const [again] = await db.select().from(appBranding).where(eq(appBranding.id, 1)).limit(1);
			return again!;
		} catch (error) {
			throw parseDatabaseError(error, 'BrandingRepository.get');
		}
	}

	async update(patch: Partial<Omit<BrandingRow, 'id'>>, db: DbExecutor = getDb()): Promise<BrandingRow> {
		try {
			const [row] = await db
				.update(appBranding)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(appBranding.id, 1))
				.returning();
			return row!;
		} catch (error) {
			throw parseDatabaseError(error, 'BrandingRepository.update');
		}
	}
}

export default new BrandingRepository();
