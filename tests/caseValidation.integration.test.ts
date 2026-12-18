import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import { loginAs } from './helpers/fixtures.js';

type Ring = Array<[number, number]>;

// Quadrado de `size` graus a partir do canto sudoeste, como anel fechado
function ring(lon: number, lat: number, size: number): Ring {
	return [[lon, lat], [lon + size, lat], [lon + size, lat + size], [lon, lat + size], [lon, lat]];
}

describe('validação de geometria e filtros de casos', () => {
	let app: FastifyInstance;
	let headers: Record<string, string>;
	let caseId: string;

	// Motivo (reason) do primeiro parâmetro recusado na resposta de erro
	const reasonOf = (response: { json: () => { invalidParams?: Array<{ reason: string }> } }) => response.json().invalidParams?.[0]?.reason;

	const createCase = (coordinates: unknown, title = 'Caso de teste de geometria') =>
		app.inject({ method: 'POST', url: '/api/v1/cases', headers, payload: { title, aoiGeoJson: { type: 'Polygon', coordinates } } });

	const annotate = (payload: object, id = caseId) =>
		app.inject({ method: 'PUT', url: `/api/v1/cases/${id}/annotations`, headers, payload });

	beforeAll(async () => {
		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		await app.ready();
		headers = await loginAs(app, 'analyst');
		const created = await createCase([ring(-60.2, -12.7, 0.01)]);
		caseId = created.json().id as string;
	});

	afterAll(async () => {
		await app.close();
		closeS3();
		await closeRedis();
		await closeDb();
	});

	it('recusa área sem anel, com poucos vértices, anel aberto e coordenadas fora do Brasil', async () => {
		const empty = await createCase([]);
		const fewVertices = await createCase([[[-60.2, -12.7], [-60.1, -12.7], [-60.2, -12.7]]]);
		const open = await createCase([[[-60.2, -12.7], [-60.1, -12.7], [-60.1, -12.6], [-60.2, -12.6]]]);
		const abroad = await createCase([ring(10, 10, 0.01)]);

		expect([empty, fewVertices, open, abroad].map((response) => response.statusCode)).toEqual([422, 422, 422, 422]);
		expect([empty, fewVertices, open, abroad].map(reasonOf)).toEqual(['EMPTY_RINGS', 'TOO_FEW_VERTICES', 'RING_NOT_CLOSED', 'OUTSIDE_BRAZIL_BOUNDS']);
	});

	it('recusa área que não cabe na grade de 10 m', async () => {
		// faixa fina na diagonal: poucos hectares, mas a caixa que a envolve passa muito do teto de pixels
		const response = await createCase([[[-60.5, -12.9], [-60.499, -12.9], [-59.999, -12.4], [-60.0, -12.4], [-60.5, -12.9]]]);

		expect(response.statusCode).toBe(422);
		expect(reasonOf(response)).toBe('GRID_PIXEL_LIMIT_EXCEEDED');
	});

	it('recusa dano sem polígonos, com polígonos demais, com buraco, aberto, fora do Brasil ou com vértices demais', async () => {
		const damage = (coordinates: unknown) => ({ damageGeoJson: { type: 'MultiPolygon', coordinates }, referencePoint: null });
		const tooMany = Array.from({ length: 21 }, () => [ring(-60.198, -12.698, 0.001)]);
		const withHole = [[ring(-60.198, -12.698, 0.004), ring(-60.197, -12.697, 0.001)]];
		const open = [[[[-60.198, -12.698], [-60.196, -12.698], [-60.196, -12.696], [-60.198, -12.696]]]];
		const abroad = [[ring(10, 10, 0.001)]];
		const manyVertices = [[Array.from({ length: 503 }, (_, i) => [-60.198 + (i % 2) * 0.0001, -12.698 + i * 0.000001] as [number, number])]];
		manyVertices[0]![0]!.push(manyVertices[0]![0]![0]!);

		const results = await Promise.all([[], tooMany, withHole, open, abroad, manyVertices].map((coordinates) => annotate(damage(coordinates))));

		expect(results.map((response) => response.statusCode)).toEqual([422, 422, 422, 422, 422, 422]);
		expect(results.map(reasonOf)).toEqual(['EMPTY_GEOMETRY', 'TOO_MANY_POLYGONS', 'HOLES_NOT_ALLOWED', 'RING_NOT_CLOSED', 'OUTSIDE_BRAZIL_BOUNDS', 'MAX_VERTICES_EXCEEDED']);
	});

	it('recusa ponto de referência fora do Brasil e caso inexistente; aceita dano que toca o lote', async () => {
		expect(reasonOf(await annotate({ damageGeoJson: null, referencePoint: [10, 10] }))).toBe('OUTSIDE_BRAZIL_BOUNDS');
		expect((await annotate({ damageGeoJson: null, referencePoint: null }, randomUUID())).statusCode).toBe(404);

		const saved = await annotate({ damageGeoJson: { type: 'MultiPolygon', coordinates: [[ring(-60.199, -12.699, 0.002)]] }, referencePoint: null });
		expect(saved.statusCode).toBe(200);
	});

	it('filtro por região (bbox) recusa formato e limites inválidos', async () => {
		const list = (bbox: string) => app.inject({ method: 'GET', url: `/api/v1/cases?bbox=${bbox}`, headers });

		expect(reasonOf(await list('a,b,c,d'))).toBe('INVALID_BBOX_FORMAT');
		expect(reasonOf(await list('-60,-12,-61,-11'))).toBe('INVALID_BBOX_BOUNDS');
		expect((await list('-61,-13,-60,-12')).statusCode).toBe(200);
	});

	it('detalhe e edição de caso inexistente devolvem 404', async () => {
		const missing = randomUUID();

		expect((await app.inject({ method: 'GET', url: `/api/v1/cases/${missing}`, headers })).statusCode).toBe(404);
		expect((await app.inject({ method: 'PATCH', url: `/api/v1/cases/${missing}`, headers, payload: { title: 'Novo título' } })).statusCode).toBe(404);
	});
});
