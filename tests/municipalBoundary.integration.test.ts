import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/config/dbConfig.js';
import { runMigrations } from '../src/config/db/runMigrations.js';
import { env } from '../src/config/env.js';
import cartographyRepository from '../src/repository/cartographyRepository.js';


describe('limite municipal dentro da moldura do mapa', () => {
	// Município fictício em uma região sem malha real, apagado no final
	const code = '9999999';

	// Só o usuário de migração pode escrever nas tabelas de território
	async function writeAsMigrator(statement: string, params: unknown[]): Promise<void> {
		const client = new pg.Client({ connectionString: env.DATABASE_MIGRATOR_URL });
		await client.connect();
		try {
			await client.query(statement, params);
		} finally {
			await client.end();
		}
	}

	beforeAll(async () => {
		await runMigrations();
		await writeAsMigrator(
			`INSERT INTO ibge_municipalities (ibge_code, uf_code, name, geom_4674, geom_simplified_4674, dataset_version)
			 SELECT $1, uf_code, 'Município fictício',
			        ST_Multi(ST_MakeEnvelope(-31, -1, -30, 0, 4674)), ST_Multi(ST_MakeEnvelope(-31, -1, -30, 0, 4674)), 'teste'
			 FROM ibge_states LIMIT 1
			 ON CONFLICT (ibge_code) DO NOTHING`,
			[code],
		);
	});

	afterAll(async () => {
		await writeAsMigrator('DELETE FROM ibge_municipalities WHERE ibge_code = $1', [code]);
		await closeDb();
	});

	it('devolve só o trecho do limite que passa pela moldura', async () => {
		const lines = await cartographyRepository.findMunicipalBoundaryLines([-30.2, -0.5, -29.8, -0.4]);

		expect(lines).toHaveLength(1);
		expect(lines[0]!.every(([lon]) => lon === -30)).toBe(true);
	});

	it('devolve vazio onde não há limite', async () => {
		expect(await cartographyRepository.findMunicipalBoundaryLines([-30.6, -0.6, -30.4, -0.4])).toEqual([]);
		expect(await cartographyRepository.findMunicipalBoundaryLines([-20, 10, -19, 11])).toEqual([]);
	});
});
