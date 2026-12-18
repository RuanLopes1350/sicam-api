import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import exportService from '../src/service/exportService.js';
import { assertReadyForEmission, findEmissionBlockers } from '../src/utils/validation/emissionRules.js';
import { insertCase, insertReadyRun, loginAs, markDamage, query, utmBox } from './helpers/fixtures.js';

describe('Regras para emitir a carta', () => {
	const ready = { hasDamage: true, municipalityName: 'Vilhena', stateUf: 'RO' };

	it('não há bloqueio com dano marcado e município preenchido', () => {
		expect(findEmissionBlockers(ready)).toEqual([]);
		expect(() => assertReadyForEmission(ready)).not.toThrow();
	});

	it('lista tudo o que falta de uma vez', () => {
		const blockers = findEmissionBlockers({ hasDamage: false, municipalityName: null, stateUf: null });
		expect(blockers.map((blocker) => blocker.reason)).toEqual(['DAMAGE_NOT_MARKED', 'MUNICIPALITY_MISSING']);
		expect(findEmissionBlockers({ ...ready, stateUf: '  ' })).toHaveLength(1);
		expect(() => assertReadyForEmission({ ...ready, hasDamage: false })).toThrow(/marque o dano ambiental/);
	});
});

describe('Bloqueio de emissão na API', () => {
	let app: FastifyInstance;
	let analyst: Record<string, string>;
	let caseId: string;
	let runId: string;

	const requestExport = () =>
		app.inject({
			method: 'POST',
			url: `/api/v1/runs/${runId}/export`,
			headers: { ...analyst, 'idempotency-key': randomUUID() },
			payload: { paperFormat: 'A4' },
		});

	beforeAll(async () => {
		await runMigrations();
		await runSeed();
		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		analyst = await loginAs(app, 'analyst');
		caseId = await insertCase(utmBox(807_000, 8_597_000, 807_500, 8_597_500));
		runId = await insertReadyRun(caseId, [utmBox(807_100, 8_597_100, 807_200, 8_597_200)]);
		exportService.setAdaptersForTesting({ enqueueExportJobFn: async () => 'job-de-teste' });
	});

	afterAll(async () => {
		await app.close();
		await closeDb();
		await closeRedis();
	});

	it('recusa sem dano e município, mantendo a execução em revisão', async () => {
		const response = await requestExport();

		expect(response.statusCode).toBe(422);
		expect(response.json().code).toBe('ERR_EMISSION_BLOCKED');
		expect(response.json().invalidParams).toHaveLength(2);
		const [run] = await query<{ status: string }>('SELECT status FROM analysis_runs WHERE id = $1', [runId]);
		expect(run!.status).toBe('ready_for_review');
	});

	it('aceita depois que o dano é marcado e o município preenchido', async () => {
		await markDamage(caseId);
		await query("UPDATE analysis_cases SET primary_municipality_name = 'Vilhena', state_uf = 'RO' WHERE id = $1", [caseId]);

		expect((await requestExport()).statusCode).toBe(202);
	});
});
