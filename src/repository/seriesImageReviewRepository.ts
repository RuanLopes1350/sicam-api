import { and, asc, eq } from 'drizzle-orm';
import { type DbExecutor, getDb } from '../config/dbConfig.js';
import { seriesImageReviews } from '../config/db/schema/series.js';
import { parseDatabaseError } from '../utils/helpers/dbErrors.js';

export interface NewImageReview {
	seriesId: string;
	year: number;
	sceneId: string;
	acquiredAt: string;
	cloudPct: string;
	thumbnailPng: string;
}

class SeriesImageReviewRepository {
	// Cena que já está na lista fica como está, com a resposta que tiver
	async addMissing(reviews: NewImageReview[], db: DbExecutor = getDb()): Promise<void> {
		try {
			await db.insert(seriesImageReviews).values(reviews).onConflictDoNothing();
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesImageReviewRepository.addMissing');
		}
	}

	async listBySeries(seriesId: string, db: DbExecutor = getDb()) {
		try {
			return await db
				.select()
				.from(seriesImageReviews)
				.where(eq(seriesImageReviews.seriesId, seriesId))
				.orderBy(asc(seriesImageReviews.year), asc(seriesImageReviews.createdAt));
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesImageReviewRepository.listBySeries');
		}
	}

	// Devolve null quando a imagem não existe ou é de outra série
	async decide(
		input: { seriesId: string; reviewId: string; decision: 'approved' | 'rejected'; decidedBy: string },
		db: DbExecutor = getDb(),
	) {
		try {
			const [row] = await db
				.update(seriesImageReviews)
				.set({ decision: input.decision, decidedBy: input.decidedBy, decidedAt: new Date() })
				.where(and(eq(seriesImageReviews.id, input.reviewId), eq(seriesImageReviews.seriesId, input.seriesId)))
				.returning();
			return row ?? null;
		} catch (error) {
			throw parseDatabaseError(error, 'SeriesImageReviewRepository.decide');
		}
	}
}

export default new SeriesImageReviewRepository();
