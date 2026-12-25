// Dados fictícios usados pelos testes de integração: gravam direto no banco, sem worker nem satélite.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { withTransaction } from '../../src/config/dbConfig.js';
import { env } from '../../src/config/env.js';
import runRepository from '../../src/repository/runRepository.js';
import { projectCoords } from '../../src/utils/geo/projRegistry.js';
import type { AoiPolygonGeoJson } from '../../src/utils/validation/caseValidation.js';

// Retângulo em metros UTM (zona 20S) convertido para graus SIRGAS 2000
export function utmBox(eMin: number, nMin: number, eMax: number, nMax: number): AoiPolygonGeoJson {
	const corner = (e: number, n: number) => projectCoords('EPSG:31980', 'EPSG:4674', e, n);
	return {
		type: 'Polygon',
		coordinates: [[corner(eMin, nMin), corner(eMax, nMin), corner(eMax, nMax), corner(eMin, nMax), corner(eMin, nMin)]],
	};
}

export async function query<T extends pg.QueryResultRow>(sqlText: string, params: unknown[] = []): Promise<T[]> {
	const client = new pg.Client({ connectionString: env.DATABASE_URL });
	await client.connect();
	try {
		const result = await client.query<T>(sqlText, params);
		return result.rows;
	} finally {
		await client.end();
	}
}

export type DevRole = 'admin' | 'analyst' | 'auditor';

const DEV_LOGINS: Record<DevRole, { email: string; password: string }> = {
	admin: { email: 'admin@sicam.gov.br', password: 'Sicam@Admin2026!' },
	analyst: { email: 'analista@sicam.gov.br', password: 'Sicam@Analista2026!' },
	auditor: { email: 'auditor@sicam.gov.br', password: 'Sicam@Auditor2026!' },
};

// Devolve o cabeçalho Authorization de um dos usuários criados pelo seed
export async function loginAs(app: FastifyInstance, role: DevRole): Promise<Record<string, string>> {
	const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: DEV_LOGINS[role] });
	const body = response.json() as { accessToken: string };
	return { authorization: `Bearer ${body.accessToken}` };
}

export async function insertCase(aoi: AoiPolygonGeoJson, title = 'Caso de teste'): Promise<string> {
	const rows = await query<{ id: string }>(
		`
    INSERT INTO analysis_cases (title, aoi_geom, aoi_area_ha, aoi_perimeter_m, utm_srid, created_by)
    VALUES ($1, ST_SetSRID(ST_GeomFromGeoJSON($2), 4674), 1, 1, 31980,
            (SELECT id FROM users WHERE email = 'analista@sicam.gov.br'))
    RETURNING id
    `,
		[title, JSON.stringify(aoi)],
	);
	return rows[0]!.id;
}

// Parâmetros e cenas gravados na execução; o banco não deixa mudar depois de criada
export interface RunOverrides {
	algorithmParams?: object;
	t0StacMetadata?: object;
	t1StacMetadata?: object;
}

// Cria uma execução em processamento (ainda sem feições nem rasters)
export async function insertProcessingRun(caseId: string, overrides: RunOverrides = {}): Promise<string> {
	const runId = randomUUID();
	await query(
		`
    INSERT INTO analysis_runs (
      id, case_id, version, status,
      t0_provider, t0_collection, t0_item_ids, t0_acquired_at, t0_cloud_pct_aoi, t0_stac_metadata,
      t1_provider, t1_collection, t1_item_ids, t1_acquired_at, t1_cloud_pct_aoi, t1_stac_metadata,
      preset_name, algorithm_params, engine_version, executed_by
    )
    SELECT $1::uuid, $2::uuid, COALESCE(MAX(version), 0) + 1, 'vectorizing',
      'aws_earth_search', 'sentinel-2-l2a', ARRAY['T0'], '2024-08-14', 0, $3::jsonb,
      'aws_earth_search', 'sentinel-2-l2a', ARRAY['T1'], '2026-08-19', 0, $4::jsonb,
      'TECHNICAL_STANDARD', $5::jsonb, 'teste',
      (SELECT id FROM users WHERE email = 'analista@sicam.gov.br')
    FROM analysis_runs WHERE case_id = $2::uuid
    `,
		[runId, caseId, overrides.t0StacMetadata ?? {}, overrides.t1StacMetadata ?? {}, overrides.algorithmParams ?? {}],
	);
	return runId;
}

// Cria uma execução em processamento e grava as feições pelo mesmo método que o worker usa
// A classe de uma feição não muda depois de gravada: quem precisa de outra informa em `classes`, na mesma ordem
export async function insertReadyRun(
	caseId: string,
	polygons: AoiPolygonGeoJson[],
	overrides: RunOverrides & { classes?: Array<'deforestation' | 'degradation'> } = {},
): Promise<string> {
	const runId = await insertProcessingRun(caseId, overrides);

	await withTransaction(async (tx) => {
		await runRepository.completeRunInTransaction(
			{
				runId,
				utmSrid: 31980,
				aoiAreaHa: 100,
				aoiTotalPixels: 10_000,
				cloudMaskedPixels: 0,
				rasters: [],
				features: polygons.map((geomGeoJson, index) => ({
					featureClass: overrides.classes?.[index] ?? ('deforestation' as const),
					geomGeoJson,
					pixelCount: 100,
					meanNdviT0: 0.8,
					meanNdviT1: 0.2,
					meanDeltaNdvi: -0.6,
				})),
			} as unknown as Parameters<typeof runRepository.completeRunInTransaction>[0],
			tx,
		);
	});

	return runId;
}

// Marca como dano o próprio limite do lote; é o mínimo para a carta poder ser emitida
export async function markDamage(caseId: string): Promise<void> {
	await query('UPDATE analysis_cases SET damage_geom = ST_Multi(aoi_geom) WHERE id = $1', [caseId]);
}
