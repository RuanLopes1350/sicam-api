import { describe, expect, it } from 'vitest';
import type { DbExecutor } from '../src/config/dbConfig.js';
import repository from '../src/repository/seriesImageReviewRepository.js';

// Banco que falha em qualquer consulta: o erro sai traduzido, nunca cru
const brokenDb = new Proxy(
	{},
	{
		get: () => () => {
			throw new Error('banco fora');
		},
	},
) as DbExecutor;

describe('repositório da conferência de nuvem com o banco em falha', () => {
	it('traduz o erro nas três operações', async () => {
		await expect(repository.addMissing([], brokenDb)).rejects.toMatchObject({ name: 'DomainError' });
		await expect(repository.listBySeries('s', brokenDb)).rejects.toMatchObject({ name: 'DomainError' });
		await expect(repository.decide({ seriesId: 's', reviewId: 'r', decision: 'approved', decidedBy: 'u' }, brokenDb)).rejects.toMatchObject({ name: 'DomainError' });
	});
});
