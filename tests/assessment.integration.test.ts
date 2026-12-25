import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { ANALYSIS_PRESETS } from '../src/config/presets.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import { contourSides } from '../src/service/assessmentService.js';
import { computeContourVariants } from '../src/service/assessmentVariants.js';
import type { AoiPolygonGeoJson } from '../src/utils/validation/caseValidation.js';
import { insertCase, insertReadyRun, loginAs, query, utmBox } from './helpers/fixtures.js';

// Os contornos são calculados sobre satélite; aqui o cálculo é trocado por um resultado fixo
vi.mock('../src/service/assessmentVariants.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../src/service/assessmentVariants.js')>()),
	computeContourVariants: vi.fn(),
}));

// Lote de 1 km x 1 km, um desmatamento de 4 ha, uma alteração parcial encostada e outra longe
const lot = utmBox(805_000, 8_595_000, 806_000, 8_596_000);
const cleared = utmBox(805_100, 8_595_100, 805_300, 8_595_300);
const near = utmBox(805_310, 8_595_100, 805_370, 8_595_160);
const far = utmBox(805_700, 8_595_700, 805_800, 8_595_800);
const wider = utmBox(805_100, 8_595_100, 805_400, 8_595_300);

const variant = (polygon: AoiPolygonGeoJson, cutoff: number, areaHa: number) => ({
	cutoff,
	areaHa,
	geometry: { type: 'MultiPolygon' as const, coordinates: [polygon.coordinates] },
});
const VARIANTS = { current: variant(cleared, 0.42, 4), candidate: variant(wider, 0.5, 6) };

describe('Conferência da marcação pelos operadores', () => {
	let app: FastifyInstance;
	let analyst: Record<string, string>;
	let auditor: Record<string, string>;
	let analystId: string;
	let runId: string;
	let nearId: string;
	let farId: string;

	const createRun = async (algorithmParams: object = ANALYSIS_PRESETS.TECHNICAL_STANDARD) =>
		insertReadyRun(await insertCase(lot), [cleared, near, far], {
			algorithmParams,
			t0StacMetadata: { items: [{ raw: { id: 'T0' } }] },
			t1StacMetadata: { items: [{ raw: { id: 'T1' } }] },
			classes: ['deforestation', 'degradation', 'degradation'],
		});

	const get = (path: string, headers = analyst) => app.inject({ method: 'GET', url: `/api/v1${path}`, headers });
	const post = (payload: object, headers = analyst, run = runId) =>
		app.inject({ method: 'POST', url: `/api/v1/runs/${run}/assessments`, headers, payload });
	const lastContext = async (kind: string) =>
		(
			await query<{ context: Record<string, never>; answer: string }>(
				'SELECT context, answer FROM operator_assessments WHERE run_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT 1',
				[runId, kind],
			)
		)[0]!;

	beforeAll(async () => {
		await runMigrations();
		await runSeed();
		app = await buildApp();
		analyst = await loginAs(app, 'analyst');
		auditor = await loginAs(app, 'auditor');
		analystId = (await query<{ id: string }>("SELECT id FROM users WHERE email = 'analista@sicam.gov.br'"))[0]!.id;
		runId = await createRun();

		const rows = await query<{ id: string }>(
			"SELECT id FROM detected_features WHERE run_id = $1 AND feature_class = 'degradation' ORDER BY area_ha DESC",
			[runId],
		);
		[farId, nearId] = [rows[0]!.id, rows[1]!.id];
	});

	afterAll(async () => {
		await app.close();
		await closeDb();
		await closeRedis();
	});

	it('lista as alterações parciais da análise, sem respostas ainda', async () => {
		const response = await get(`/runs/${runId}/assessment`, auditor);

		expect(response.statusCode).toBe(200);
		const body = response.json();
		expect(body.partialChanges.map((change: { featureId: string }) => change.featureId)).toEqual([farId, nearId]);
		expect(body.references).toEqual([]);
		expect(body.answers).toEqual({ contour: null, partialChanges: {} });
	});

	it('exige login, análise existente e análise já calculada', async () => {
		expect((await app.inject({ method: 'GET', url: `/api/v1/runs/${runId}/assessment` })).statusCode).toBe(401);
		expect((await get(`/runs/${randomUUID()}/assessment`)).statusCode).toBe(404);
		const failed = await createRun();
		await query("UPDATE analysis_runs SET status = 'failed' WHERE id = $1", [failed]);
		expect((await get(`/runs/${failed}/assessment`)).statusCode).toBe(409);
	});

	it('não aceita escolher o contorno antes de ver a comparação', async () => {
		const response = await post({ kind: 'contour', answer: 'a' });

		expect(response.statusCode).toBe(409);
		expect(response.json().detail).toContain('Abra a comparação');
	});

	it('mostra os dois contornos sem dizer qual é qual e calcula uma vez só', async () => {
		vi.mocked(computeContourVariants).mockResolvedValue(VARIANTS);

		const first = (await get(`/runs/${runId}/assessment/comparison`)).json();
		const second = (await get(`/runs/${runId}/assessment/comparison`)).json();

		expect(computeContourVariants).toHaveBeenCalledTimes(1);
		expect(vi.mocked(computeContourVariants).mock.calls[0]![0]).toMatchObject({ utmSrid: 31980, t0Items: [{ id: 'T0' }], t1Items: [{ id: 'T1' }] });
		expect(second).toEqual(first);
		const sides = contourSides(runId, analystId);
		expect(first.comparison.identical).toBe(false);
		expect(first.comparison.a).toEqual({ geometry: VARIANTS[sides.a].geometry, revealed: null });
		expect(first.comparison.b).toEqual({ geometry: VARIANTS[sides.b].geometry, revealed: null });
		expect(first.unavailableReason).toBeNull();
	});

	it('não compara quando a análise já usa o corte candidato', async () => {
		const id = await createRun({ ...ANALYSIS_PRESETS.TECHNICAL_STANDARD, ndviClearedMax: 0.5 });

		const body = (await get(`/runs/${id}/assessment/comparison`)).json();

		expect(body.comparison).toBeNull();
		expect(body.unavailableReason).toContain('0,50');
	});

	it('grava a escolha, mostra os números depois dela e vale a última', async () => {
		const sides = contourSides(runId, analystId);
		expect((await post({ kind: 'contour', answer: 'a', note: ' borda certa ' })).statusCode).toBe(201);
		expect((await lastContext('contour')).answer).toBe(sides.a);
		expect((await get(`/runs/${runId}/assessment`)).json().answers.contour).toBe('a');

		const revealed = (await get(`/runs/${runId}/assessment/comparison`)).json().comparison;
		expect(revealed.a.revealed).toEqual({ cutoff: VARIANTS[sides.a].cutoff, areaHa: VARIANTS[sides.a].areaHa });

		await post({ kind: 'contour', answer: 'b' });
		expect((await get(`/runs/${runId}/assessment`)).json().answers.contour).toBe('b');
		await post({ kind: 'contour', answer: 'both' });
		expect((await get(`/runs/${runId}/assessment`)).json().answers.contour).toBe('both');
	});

	it('grava o que é cada alteração parcial, com a distância até o desmatamento', async () => {
		expect((await post({ kind: 'partial_change', featureId: nearId, answer: 'clearing_residue' })).statusCode).toBe(201);
		const nearContext = (await lastContext('partial_change')).context;
		expect(nearContext.distanceToDeforestationM).toBeGreaterThan(5);
		expect(nearContext.distanceToDeforestationM).toBeLessThan(15);

		await post({ kind: 'partial_change', featureId: farId, answer: 'fire' });
		expect((await get(`/runs/${runId}/assessment`)).json().answers.partialChanges).toEqual({
			[nearId]: 'clearing_residue',
			[farId]: 'fire',
		});
		expect((await post({ kind: 'partial_change', featureId: randomUUID(), answer: 'fire' })).statusCode).toBe(404);
	});

	it('mede quanto cada contorno bate com o desenho do operador', async () => {
		expect((await post({ kind: 'reference', answer: 'deforestation', geometry: wider })).statusCode).toBe(201);
		const context = (await lastContext('reference')).context as unknown as { areaHa: number; agreement: { current: number; candidate: number } };
		expect(context.areaHa).toBeCloseTo(6, 1);
		expect(context.agreement.candidate).toBeCloseTo(1, 2);
		expect(context.agreement.current).toBeCloseTo(4 / 6, 1);

		// Desenho longe de qualquer contorno: acerto zero
		await post({ kind: 'reference', answer: 'deforestation', geometry: far });
		expect((await lastContext('reference')).context.agreement).toEqual({ current: 0, candidate: 0 });

		await post({ kind: 'reference', answer: 'fire', geometry: far });
		expect((await lastContext('reference')).context.agreement).toBeNull();

		const references = (await get(`/runs/${runId}/assessment`)).json().references;
		expect(references).toHaveLength(3);
		expect(references[0]).toMatchObject({ answer: 'deforestation', geometry: { type: 'Polygon' } });
	});

	it('sem comparação calculada o desenho é guardado sem a medida de acerto', async () => {
		const id = await createRun();

		expect((await post({ kind: 'reference', answer: 'deforestation', geometry: cleared }, analyst, id)).statusCode).toBe(201);
		const rows = await query<{ context: { agreement: unknown } }>('SELECT context FROM operator_assessments WHERE run_id = $1', [id]);
		expect(rows[0]!.context.agreement).toBeNull();
	});

	it('recusa desenhos inválidos e respostas fora da lista', async () => {
		const [a, b, c, d] = cleared.coordinates[0]!;
		const crossed = { type: 'Polygon', coordinates: [[a, c, b, d, a]] };
		const outsideLot = utmBox(809_000, 8_599_000, 809_100, 8_599_100);
		const twoRings = { type: 'Polygon', coordinates: [cleared.coordinates[0], near.coordinates[0]] };
		const open = { type: 'Polygon', coordinates: [cleared.coordinates[0]!.slice(0, 4)] };

		for (const geometry of [crossed, outsideLot, twoRings, open, { type: 'Polygon', coordinates: [] }]) {
			const response = await post({ kind: 'reference', answer: 'deforestation', geometry });
			expect(response.statusCode, JSON.stringify(geometry).slice(0, 80)).toBe(422);
		}
		expect((await post({ kind: 'contour', answer: 'talvez' })).statusCode).toBe(400);
		expect((await post({ kind: 'contour', answer: 'a' }, auditor)).statusCode).toBe(403);
	});

	it('registra cada resposta na auditoria', async () => {
		const rows = await query<{ metadata: { kind: string } }>(
			"SELECT metadata FROM audit_logs WHERE action = 'assessment_recorded' AND entity_id = $1",
			[runId],
		);

		expect(new Set(rows.map((row) => row.metadata.kind))).toEqual(new Set(['contour', 'partial_change', 'reference']));
	});

	it('resume as respostas e exporta sem nomes', async () => {
		const summary = (await get('/assessments/summary', auditor)).json();
		expect(summary.reference.count).toBeGreaterThanOrEqual(4);
		expect(summary.partialChange.near.clearing_residue).toBeGreaterThanOrEqual(1);

		const exported = await get('/assessments/export');
		expect(exported.statusCode).toBe(200);
		const mine = exported.json().features.filter((f: { properties: { runId: string } }) => f.properties.runId === runId);
		expect(mine.length).toBeGreaterThanOrEqual(5);
		expect(exported.body).not.toContain('borda certa');
		expect(exported.body).not.toContain(analystId);
		expect((await get('/assessments/export', auditor)).statusCode).toBe(403);
	});
});
