import { describe, expect, it } from 'vitest';
import { findProductionSecretProblems } from '../src/config/productionGuards.js';

const safe = {
	nodeEnv: 'production',
	databaseUrl: 'postgresql://app_runtime:Zk3pQ9vL2mN8xR4tYb7cW1sD@postgres:5432/sicam',
	databaseMigratorUrl: 'postgresql://app_migrator:Hj6fT2nB5qM9kP3wXe8rA4vC@postgres:5432/sicam',
	s3SecretAccessKey: 'u7Gd2Ls9Vx4Qm1Nb6Tz3Hy8KcP5eRj0W',
	redisUrl: 'redis://:senha@redis:6379',
};

describe('trava de segurança de produção', () => {
	it('fora de produção aceita qualquer valor, inclusive os de exemplo', () => {
		const devInput = { ...safe, nodeEnv: 'development', databaseUrl: 'postgresql://app_runtime:runtime_dev_secret@localhost:5432/sicam', redisUrl: 'redis://localhost:6379' };

		expect(findProductionSecretProblems(devInput)).toEqual([]);
	});

	it('em produção aceita segredos próprios', () => {
		expect(findProductionSecretProblems(safe)).toEqual([]);
		expect(findProductionSecretProblems({ ...safe, redisUrl: 'redis://redis:6379' })).toEqual([]);
		expect(findProductionSecretProblems({ ...safe, redisUrl: 'redis://:senha@10.0.0.5:6379' })).toEqual([]);
	});

	it('em produção aponta cada senha de exemplo que sobrou', () => {
		const problems = findProductionSecretProblems({
			...safe,
			databaseUrl: 'postgresql://app_runtime:runtime_dev_secret@postgres:5432/sicam',
			databaseMigratorUrl: 'postgresql://app_migrator:migrator_dev_secret@postgres:5432/sicam',
			s3SecretAccessKey: 'sicam_s3_dev_secret_key',
		});

		expect(problems).toHaveLength(3);
		expect(problems.join(' ')).toContain('DATABASE_URL');
		expect(problems.join(' ')).toContain('DATABASE_MIGRATOR_URL');
		expect(problems.join(' ')).toContain('S3_SECRET_ACCESS_KEY');
	});

	it('em produção recusa Redis fora do Docker e sem senha', () => {
		expect(findProductionSecretProblems({ ...safe, redisUrl: 'redis://10.0.0.5:6379' })).toEqual(['REDIS_URL aponta para um Redis fora do Docker e não tem senha.']);
	});
});
