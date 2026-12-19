import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import runRepository from '../src/repository/runRepository.js';
import exportService from '../src/service/exportService.js';
import { insertCase, insertReadyRun, loginAs, query, utmBox } from './helpers/fixtures.js';

// Passo de revisão antes de emitir: o sistema marca, uma pessoa confirma, e só então a carta sai
// (ou o analista aceita, de propósito, emitir sem revisar).
describe('Confirmação das marcações antes da emissão', () => {
	let app: FastifyInstance;
	let analyst: Record<string, string>;
	let auditor: Record<string, string>;

	// Cada teste usa um caso e uma execução novos, para um não atrapalhar o outro
	async function newReadyRun(): Promise<{ caseId: string; runId: string }> {
		const caseId = await insertCase(utmBox(807_000, 8_597_000, 807_500, 8_597_500));
		await query("UPDATE analysis_cases SET primary_municipality_name = 'Vilhena', state_uf = 'RO' WHERE id = $1", [caseId]);
		const runId = await insertReadyRun(caseId, [
			utmBox(807_100, 8_597_100, 807_200, 8_597_200),
			utmBox(807_250, 8_597_250, 807_300, 8_597_300),
		]);
		return { caseId, runId };
	}

	const requestExport = (runId: string, payload: Record<string, unknown> = {}) =>
		app.inject({
			method: 'POST',
			url: `/api/v1/runs/${runId}/export`,
			headers: { ...analyst, 'idempotency-key': randomUUID() },
			payload: { paperFormat: 'A4', ...payload },
		});

	const confirmAll = (runId: string, headers: Record<string, string> = analyst) =>
		app.inject({ method: 'POST', url: `/api/v1/runs/${runId}/features/confirm-all`, headers });

	beforeAll(async () => {
		await runMigrations();
		await runSeed();
		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		analyst = await loginAs(app, 'analyst');
		auditor = await loginAs(app, 'auditor');
		exportService.setAdaptersForTesting({ enqueueExportJobFn: async () => 'job-de-teste' });
	});

	afterAll(async () => {
		await app.close();
		await closeDb();
		await closeRedis();
	});

	it('recusa a emissão enquanto houver marcação sem revisão e diz quantas faltam', async () => {
		const { runId } = await newReadyRun();

		const response = await requestExport(runId);

		expect(response.statusCode).toBe(422);
		expect(response.json().code).toBe('ERR_EMISSION_BLOCKED');
		expect(response.json().detail).toContain('2 marcação(ões) automática(s) ainda sem revisão');
		expect(response.json().invalidParams[0]).toMatchObject({ field: 'acknowledgeUnreviewed', reason: 'FEATURES_NOT_REVIEWED' });
		const [run] = await query<{ status: string }>('SELECT status FROM analysis_runs WHERE id = $1', [runId]);
		expect(run!.status).toBe('ready_for_review');
	});

	it('confirmar todas grava quem confirmou, audita cada marcação e libera a emissão', async () => {
		const { runId } = await newReadyRun();

		const confirmed = await confirmAll(runId);

		expect(confirmed.statusCode).toBe(200);
		expect(confirmed.json()).toEqual({ runId, confirmedCount: 2 });
		const features = await query<{ review_status: string; reviewed_by: string | null }>(
			'SELECT review_status, reviewed_by FROM detected_features WHERE run_id = $1',
			[runId],
		);
		expect(features.map((feature) => feature.review_status)).toEqual(['confirmed', 'confirmed']);
		expect(features.every((feature) => feature.reviewed_by !== null)).toBe(true);
		const [audited] = await query<{ total: string }>(
			"SELECT count(*) AS total FROM audit_logs WHERE action = 'feature_reviewed' AND metadata->>'runId' = $1 AND metadata->>'confirmedInBulk' = 'true'",
			[runId],
		);
		expect(Number(audited!.total)).toBe(2);

		expect((await requestExport(runId)).statusCode).toBe(202);
	});

	it('confirmar de novo não muda nada e devolve zero', async () => {
		const { runId } = await newReadyRun();
		await confirmAll(runId);

		const again = await confirmAll(runId);

		expect(again.statusCode).toBe(200);
		expect(again.json().confirmedCount).toBe(0);
	});

	it('marcação descartada como ruído não conta como pendente, e a confirmada à mão também não', async () => {
		const { runId } = await newReadyRun();
		await query(
			"UPDATE detected_features SET review_status = 'dismissed_noise', dismissal_reason = 'Sombra de nuvem sobre a mata.', reviewed_by = (SELECT id FROM users LIMIT 1), reviewed_at = now() WHERE id = (SELECT id FROM detected_features WHERE run_id = $1 ORDER BY feature_sequence LIMIT 1)",
			[runId],
		);
		await query(
			"UPDATE detected_features SET review_status = 'confirmed' WHERE run_id = $1 AND review_status = 'auto_detected'",
			[runId],
		);

		expect((await requestExport(runId)).statusCode).toBe(202);
	});

	it('emitir sem revisar só vale com o aceite explícito, e o aceite fica na auditoria', async () => {
		const { runId } = await newReadyRun();

		const response = await requestExport(runId, { acknowledgeUnreviewed: true });

		expect(response.statusCode).toBe(202);
		const [audit] = await query<{ metadata: Record<string, unknown> }>(
			"SELECT metadata FROM audit_logs WHERE action = 'export_requested' AND entity_id = $1",
			[runId],
		);
		expect(audit!.metadata).toMatchObject({ unreviewedFeatureCount: 2, acknowledgedUnreviewed: true });
	});

	it('com tudo revisado, o aceite não é registrado', async () => {
		const { runId } = await newReadyRun();
		await confirmAll(runId);

		await requestExport(runId, { acknowledgeUnreviewed: true });

		const [audit] = await query<{ metadata: Record<string, unknown> }>(
			"SELECT metadata FROM audit_logs WHERE action = 'export_requested' AND entity_id = $1",
			[runId],
		);
		expect(audit!.metadata).toMatchObject({ unreviewedFeatureCount: 0, acknowledgedUnreviewed: false });
	});

	it('a contagem de marcações pendentes soma as execuções pedidas e vale zero sem nenhuma', async () => {
		const first = await newReadyRun();
		const second = await newReadyRun();
		await confirmAll(second.runId);

		expect(await runRepository.countUnreviewedFeatures([first.runId, second.runId])).toBe(2);
		expect(await runRepository.countUnreviewedFeatures([second.runId])).toBe(0);
		expect(await runRepository.countUnreviewedFeatures([])).toBe(0);
	});

	it('só o analista confirma, e a execução precisa existir e estar em revisão', async () => {
		const { runId } = await newReadyRun();

		expect((await confirmAll(runId, auditor)).statusCode).toBe(403);
		expect((await confirmAll(randomUUID())).statusCode).toBe(404);

		await query("UPDATE analysis_runs SET status = 'exporting' WHERE id = $1", [runId]);
		expect((await confirmAll(runId)).statusCode).toBe(409);
	});
});
