import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { closeDb } from '../src/config/dbConfig.js';
import { env } from '../src/config/env.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import territoryRepository from '../src/repository/territoryRepository.js';
import territoryService from '../src/service/territoryService.js';
import { brokenDb, fixedResultDb } from './helpers/brokenDb.js';
import { loginAs } from './helpers/fixtures.js';

// Estado e município fictícios, longe de qualquer dado real
const UF = 'ZY';
const STATE_ID = 98;
const CITY_CODE = '9999997';

function square(west: number, south: number, size: number) {
	return {
		type: 'MultiPolygon',
		coordinates: [[[[west, south], [west + size, south], [west + size, south + size], [west, south + size], [west, south]]]],
	};
}

// IBGE simulado: responde pelo endereço pedido
function fakeIbge(overrides: { emptyState?: boolean } = {}) {
	const requests: string[] = [];
	const handler = async (input: unknown) => {
		const url = String(input);
		requests.push(url);
		if (url.endsWith(`/estados/${UF}`)) return Response.json({ id: STATE_ID, sigla: UF, nome: 'Estado Fictício' });
		if (url.endsWith('/municipios')) return Response.json([{ id: 9999997, nome: 'Cidade Fictícia' }]);
		if (url.includes('intrarregiao=municipio')) {
			return Response.json({
				type: 'FeatureCollection',
				features: [
					{ type: 'Feature', properties: { codarea: CITY_CODE }, geometry: square(-40, -3, 0.5) },
					{ type: 'Feature', properties: { codarea: '9999996' }, geometry: square(-40.6, -3, 0.2) },
					{ type: 'Feature', properties: { codarea: 'invalido' }, geometry: square(-41, -3, 0.2) },
					{ type: 'Feature', properties: { CD_MUN: '9999995' }, geometry: null },
					{ type: 'Feature', properties: { id: 9999994 }, geometry: square(-41.5, -3, 0.2) },
					{ type: 'Feature', geometry: square(-41, -3, 0.2) },
				],
			});
		}
		return Response.json({
			type: 'FeatureCollection',
			features: overrides.emptyState ? [] : [{ type: 'Feature', geometry: square(-40.6, -3, 1.2) }],
		});
	};
	return { handler, requests };
}

async function removeFictionalTerritory() {
	const migrator = new pg.Client({ connectionString: env.DATABASE_MIGRATOR_URL });
	await migrator.connect();
	await migrator.query('DELETE FROM ibge_municipalities WHERE uf_code = $1', [UF]);
	await migrator.query('DELETE FROM ibge_states WHERE uf_code = $1', [UF]);
	await migrator.end();
}

describe('malha territorial do IBGE', () => {
	let app: FastifyInstance;
	let headers: Record<string, string>;

	beforeAll(async () => {
		await removeFictionalTerritory();
		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		await app.ready();
		headers = await loginAs(app, 'analyst');
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	afterAll(async () => {
		await removeFictionalTerritory();
		await app.close();
		closeS3();
		await closeRedis();
		await closeDb();
	});

	it('importa o estado e os municípios válidos e ignora os que têm código ou geometria ruins', async () => {
		vi.stubGlobal('fetch', fakeIbge().handler);

		const result = await territoryService.importIbgeStateFromApi(` ${UF.toLowerCase()} `);

		expect(result).toEqual({ ufCode: UF, municipalitiesImported: 3 });
	});

	it('importar de novo é seguro (não duplica)', async () => {
		vi.stubGlobal('fetch', fakeIbge().handler);

		expect((await territoryService.importIbgeStateFromApi(UF)).municipalitiesImported).toBe(3);
	});

	it('recusa UF mal escrita e estado sem malha', async () => {
		vi.stubGlobal('fetch', fakeIbge({ emptyState: true }).handler);

		await expect(territoryService.importIbgeStateFromApi('R1')).rejects.toThrow(/Código UF inválido/);
		await expect(territoryService.importIbgeStateFromApi(UF)).rejects.toThrow(/Malha estadual vazia/);
	});

	it('tenta de novo quando o IBGE falha uma vez e desiste na terceira', async () => {
		const ibge = fakeIbge();
		let failures = 0;
		vi.stubGlobal('fetch', async (input: unknown) => {
			if (failures++ < 1) return new Response('erro', { status: 500 });
			return ibge.handler(input);
		});
		await expect(territoryService.importIbgeStateFromApi(UF)).resolves.toMatchObject({ ufCode: UF });

		vi.stubGlobal('fetch', async () => new Response('erro', { status: 503 }));
		await expect(territoryService.importIbgeStateFromApi(UF)).rejects.toThrow(/HTTP 503/);
	}, 30_000);

	it('lista estados e busca municípios pela API', async () => {
		const states = await app.inject({ method: 'GET', url: '/api/v1/territories/states', headers });
		const zy = (states.json().items as Array<{ ufCode: string; name: string }>).find((state) => state.ufCode === UF);
		expect(zy?.name).toBe('Estado Fictício');

		const search = await app.inject({ method: 'GET', url: `/api/v1/territories/municipalities?uf=${UF}&q=Cidade`, headers });
		expect(search.json().items).toEqual([expect.objectContaining({ ibgeCode: CITY_CODE, name: 'Cidade Fictícia', ufCode: UF })]);

		const withoutFilters = await app.inject({ method: 'GET', url: '/api/v1/territories/municipalities?limit=1', headers });
		expect(withoutFilters.json().items).toHaveLength(1);
	});

	it('devolve a geometria de município, estado e país, e 404 quando não existe', async () => {
		const city = await app.inject({ method: 'GET', url: `/api/v1/territories/municipalities/${CITY_CODE}/geometry`, headers });
		const state = await app.inject({ method: 'GET', url: `/api/v1/territories/states/${UF}/geometry`, headers });
		const country = await app.inject({ method: 'GET', url: '/api/v1/territories/country/geometry', headers });
		const countryAgain = await app.inject({ method: 'GET', url: '/api/v1/territories/country/geometry', headers });

		expect(city.json().properties).toMatchObject({ ibgeCode: CITY_CODE, ufCode: UF });
		expect(state.json().properties).toMatchObject({ kind: 'state', name: 'Estado Fictício' });
		expect(country.json().properties).toMatchObject({ kind: 'country', name: 'Brasil' });
		expect(countryAgain.statusCode).toBe(200);

		const missingCity = await app.inject({ method: 'GET', url: `/api/v1/territories/municipalities/${randomUUID().slice(0, 7).replace(/\D/g, '1').padEnd(7, '1')}/geometry`, headers });
		const missingState = await app.inject({ method: 'GET', url: '/api/v1/territories/states/QQ/geometry', headers });
		expect(missingCity.statusCode).toBe(404);
		expect(missingState.statusCode).toBe(404);
	});
});

describe('repositório territorial sem banco ou com tabela vazia', () => {
	it('traduz a falha do banco em erro de domínio em todas as consultas', async () => {
		const calls = [
			() => territoryRepository.findAllStates(brokenDb),
			() => territoryRepository.findLoadedUfSummaries(brokenDb),
			() => territoryRepository.findStateGeometry('RO', brokenDb),
			() => territoryRepository.findCountryOutline(brokenDb),
			() => territoryRepository.findMunicipalityGeometry('1100304', brokenDb),
			() => territoryRepository.searchMunicipalities({ limit: 5 }, brokenDb),
		];

		for (const call of calls) {
			await expect(call()).rejects.toMatchObject({ errorCode: 'ERR_INTERNAL_SERVER_ERROR' });
		}
	});

	it('carga com geometria inválida desfaz tudo e devolve erro de domínio', async () => {
		await expect(
			territoryRepository.upsertStateAndMunicipalities({
				uf: UF,
				ibgeStateId: STATE_ID,
				stateName: 'Estado Fictício',
				stateGeometryJson: 'isto não é GeoJSON',
				datasetVersion: 'TESTE',
				municipalities: [],
			}),
		).rejects.toMatchObject({ errorCode: expect.any(String) });
	});

	it('contorno do país: sem estados carregados devolve nulo', async () => {
		expect(await territoryRepository.findCountryOutline(fixedResultDb({ rows: [] }))).toBeNull();
		expect(await territoryRepository.findCountryOutline(fixedResultDb({ rows: [{ geometry_json: null }] }))).toBeNull();
	});

	it('serviço responde 404 quando não há malha nacional', async () => {
		const spy = vi.spyOn(territoryRepository, 'findCountryOutline').mockResolvedValue(null);
		const service = new (territoryService.constructor as new () => typeof territoryService)();

		await expect(service.getCountryOutline()).rejects.toThrow(/Malha nacional indisponível/);
		spy.mockRestore();
	});
});
