import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import exportService from '../src/service/exportService.js';
import { assertDetectionsReviewed, assertReadyForEmission, findEmissionBlockers } from '../src/utils/validation/emissionRules.js';
import { insertCase, insertReadyRun, loginAs, markDamage, query, utmBox } from './helpers/fixtures.js';

describe('Regras para emitir a carta', () => {
	const ready = { municipalityName: 'Vilhena', stateUf: 'RO' };

	it('não há bloqueio com município e UF preenchidos, mesmo sem dano marcado', () => {
		expect(findEmissionBlockers(ready)).toEqual([]);
		expect(() => assertReadyForEmission(ready)).not.toThrow();
	});

	it('sem município ou sem UF (ou com UF em branco), bloqueia e explica o motivo', () => {
		const blockers = findEmissionBlockers({ municipalityName: null, stateUf: null });
		expect(blockers.map((blocker) => blocker.reason)).toEqual(['MUNICIPALITY_MISSING']);
		expect(findEmissionBlockers({ ...ready, stateUf: '  ' })).toHaveLength(1);
		expect(findEmissionBlockers({ ...ready, municipalityName: '' })).toHaveLength(1);
		expect(() => assertReadyForEmission({ municipalityName: null, stateUf: null })).toThrow(/sem município ou UF/);
	});

	it('sem marcação pendente, ou com o aceite do analista, a revisão não bloqueia', () => {
		expect(() => assertDetectionsReviewed(0, false)).not.toThrow();
		expect(() => assertDetectionsReviewed(4, true)).not.toThrow();
	});

	it('com marcação pendente e sem aceite, bloqueia dizendo quantas faltam', () => {
		expect(() => assertDetectionsReviewed(4, false)).toThrow(/4 marcação\(ões\) automática\(s\) ainda sem revisão/);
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

	it('recusa sem município, mantendo a execução em revisão', async () => {
		const response = await requestExport();

		expect(response.statusCode).toBe(422);
		expect(response.json().code).toBe('ERR_EMISSION_BLOCKED');
		expect(response.json().invalidParams).toHaveLength(1);
		const [run] = await query<{ status: string }>('SELECT status FROM analysis_runs WHERE id = $1', [runId]);
		expect(run!.status).toBe('ready_for_review');
	});

	it('aceita depois que o município é preenchido, sem exigir dano marcado', async () => {
		await query("UPDATE analysis_cases SET primary_municipality_name = 'Vilhena', state_uf = 'RO' WHERE id = $1", [caseId]);
		// Aqui só o município está em teste: as marcações já contam como revisadas (a regra da revisão tem teste próprio)
		await query("UPDATE detected_features SET review_status = 'confirmed' WHERE run_id = $1", [runId]);

		expect((await requestExport()).statusCode).toBe(202);
	});
});
