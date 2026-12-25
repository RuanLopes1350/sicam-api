import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import { insertCase, insertReadyRun, loginAs, query, utmBox } from './helpers/fixtures.js';

// Ajuste manual dos vértices de um polígono detectado, guardando o original
describe('Ajuste de vértices do polígono detectado', () => {
	let app: FastifyInstance;
	let analyst: Record<string, string>;
	let auditor: Record<string, string>;
	let runId: string;
	let featureId: string;
	let originalAreaHa: number;

	// Lote de 1 km x 1 km; o polígono detectado tem 200 m x 200 m (4 ha)
	const lot = utmBox(805_000, 8_595_000, 806_000, 8_596_000);
	const detected = utmBox(805_100, 8_595_100, 805_300, 8_595_300);
	const bigger = utmBox(805_100, 8_595_100, 805_400, 8_595_300); // 6 ha
	const evenBigger = utmBox(805_100, 8_595_100, 805_500, 8_595_300); // 8 ha

	const put = (geomGeoJson: unknown, headers = analyst, feature = featureId, run = runId) =>
		app.inject({
			method: 'PUT',
			url: `/api/v1/runs/${run}/features/${feature}/geometry`,
			headers,
			payload: { geomGeoJson },
		});

	beforeAll(async () => {
		await runMigrations();
		await runSeed();
		app = await buildApp();
		analyst = await loginAs(app, 'analyst');
		auditor = await loginAs(app, 'auditor');

		const caseId = await insertCase(lot);
		runId = await insertReadyRun(caseId, [detected]);
		const rows = await query<{ id: string; area_ha: string }>('SELECT id, area_ha FROM detected_features WHERE run_id = $1', [runId]);
		featureId = rows[0]!.id;
		originalAreaHa = Number(rows[0]!.area_ha);
	});

	afterAll(async () => {
		await app.close();
		await closeDb();
		await closeRedis();
	});

	it('o editor recebe a imagem de 2 m da análise (nula com o CBERS desligado) e exige login', async () => {
		const url = `/api/v1/runs/${runId}/sharp-image`;

		const response = await app.inject({ method: 'GET', url, headers: auditor });
		expect(response.statusCode).toBe(200);
		expect(response.json()).toEqual({ image: null });
		expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
		expect((await app.inject({ method: 'GET', url: `/api/v1/runs/${randomUUID()}/sharp-image`, headers: analyst })).statusCode).toBe(404);
	});

	it('grava o novo contorno, recalcula área e totais e guarda o original', async () => {
		const response = await put(bigger);
		expect(response.statusCode).toBe(200);

		const { feature, updatedSummary } = response.json();
		expect(feature.isAdjusted).toBe(true);
		expect(feature.areaHa).toBeCloseTo(6, 1);
		expect(feature.originalAreaHa).toBeCloseTo(originalAreaHa, 4);
		expect(feature.originalGeometry.type).toBe('Polygon');
		expect(feature.adjustedAt).not.toBeNull();
		expect(updatedSummary.deforestationHa).toBeCloseTo(6, 1);
	});

	it('mantém o primeiro original depois de um segundo ajuste', async () => {
		const { feature } = (await put(evenBigger)).json();

		expect(feature.areaHa).toBeCloseTo(8, 1);
		expect(feature.originalAreaHa).toBeCloseTo(originalAreaHa, 4);
	});

	it('volta ao polígono detectado quando recebe null', async () => {
		const { feature, updatedSummary } = (await put(null)).json();

		expect(feature.isAdjusted).toBe(false);
		expect(feature.originalGeometry).toBeNull();
		expect(feature.adjustedAt).toBeNull();
		expect(feature.areaHa).toBeCloseTo(originalAreaHa, 4);
		expect(updatedSummary.deforestationHa).toBeCloseTo(originalAreaHa, 4);
	});

	it('desfazer sem ajuste anterior não muda nada', async () => {
		const { feature } = (await put(null)).json();

		expect(feature.areaHa).toBeCloseTo(originalAreaHa, 4);
		expect(feature.isAdjusted).toBe(false);
	});

	it('registra o ajuste na auditoria com as áreas antes e depois', async () => {
		const rows = await query<{ metadata: { newAreaHa: number; restoredOriginal: boolean } }>(
			"SELECT metadata FROM audit_logs WHERE action = 'feature_geometry_adjusted' AND entity_id = $1",
			[featureId],
		);

		expect(rows.length).toBeGreaterThanOrEqual(3);
		expect(rows.some((row) => row.metadata.restoredOriginal)).toBe(true);
	});

	it('recusa contornos inválidos', async () => {
		const openRing = { type: 'Polygon', coordinates: [detected.coordinates[0]!.slice(0, 4)] };
		const bowtie = utmBox(805_100, 8_595_100, 805_300, 8_595_300);
		const [a, b, c, d] = bowtie.coordinates[0]!;
		const crossed = { type: 'Polygon', coordinates: [[a, c, b, d, a]] };
		const outsideLot = utmBox(809_000, 8_599_000, 809_100, 8_599_100);
		const outsideBrazil = { type: 'Polygon', coordinates: [[[10, 10], [11, 10], [11, 11], [10, 10]]] };
		const manyPoints = Array.from({ length: 600 }, (_, i) => [-60 + i * 0.000001, -12]);
		const tooMany = { type: 'Polygon', coordinates: [[...manyPoints, manyPoints[0]]] };

		const cases: Array<[unknown, string]> = [
			[openRing, 'RING_NOT_CLOSED'],
			[{ type: 'Polygon', coordinates: [] }, 'EMPTY_GEOMETRY'],
			[crossed, 'INVALID_POSTGIS_TOPOLOGY'],
			[outsideLot, 'OUTSIDE_AOI'],
			[outsideBrazil, 'OUTSIDE_BRAZIL_BOUNDS'],
			[tooMany, 'MAX_VERTICES_EXCEEDED'],
		];

		for (const [polygon, reason] of cases) {
			const response = await put(polygon);
			expect(response.statusCode, reason).toBeGreaterThanOrEqual(400);
			expect(JSON.stringify(response.json()), reason).toContain(reason);
		}
	});

	it('exige perfil de analista e uma feição existente', async () => {
		expect((await put(bigger, auditor)).statusCode).toBe(403);
		expect((await put(bigger, analyst, randomUUID())).statusCode).toBe(404);
		expect((await put(bigger, analyst, featureId, randomUUID())).statusCode).toBe(404);
	});

	it('o banco não deixa mudar a área sem mudar a geometria', async () => {
		await expect(query('UPDATE detected_features SET area_ha = 99 WHERE id = $1', [featureId])).rejects.toThrow(
			/só mudam junto com a geometria/,
		);
	});

	it('bloqueia o ajuste quando a execução não está mais em revisão', async () => {
		await query("UPDATE analysis_runs SET status = 'failed' WHERE id = $1", [runId]);
		expect((await put(bigger)).statusCode).toBe(409);

		const caseId = await insertCase(lot);
		const frozenRunId = await insertReadyRun(caseId, [detected]);
		await query("UPDATE analysis_runs SET status = 'frozen' WHERE id = $1", [frozenRunId]);
		const response = await put(bigger, analyst, featureId, frozenRunId);
		expect(response.statusCode).toBe(409);
		expect(JSON.stringify(response.json())).toContain('ERR_RUN_FROZEN');
	});
});
