import { afterAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/config/dbConfig.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import cartographyRepository from '../src/repository/cartographyRepository.js';
import { insertCase, insertReadyRun, markDamage, query, utmBox } from './helpers/fixtures.js';

const LOT = utmBox(812_000, 8_593_000, 812_600, 8_593_600);

afterAll(async () => {
	await closeS3();
	await closeRedis();
	await closeDb();
});

describe('dados da execução para a prancha (PostGIS)', () => {
	it('sem dano nem ponto de referência, ambos vêm nulos; com os dois marcados, vêm preenchidos', async () => {
		const caseId = await insertCase(LOT, 'Caso fictício do pacote');
		const runId = await insertReadyRun(caseId, [LOT]);

		const plain = await cartographyRepository.findCartographyRunBundle(runId);
		expect(plain).toMatchObject({ damage: null, referencePoint: null });

		await markDamage(caseId);
		await query('UPDATE analysis_cases SET reference_point = ST_SetSRID(ST_MakePoint(-60.2, -12.7), 4674) WHERE id = $1', [caseId]);

		const annotated = await cartographyRepository.findCartographyRunBundle(runId);
		expect(annotated!.damage!.areaHa).toBeGreaterThan(0);
		expect(annotated!.referencePoint!.lonLat[0]).toBeCloseTo(-60.2, 6);
		expect(annotated!.referencePoint!.utm).toHaveLength(2);
	});

	it('execução inexistente devolve nulo', async () => {
		expect(await cartographyRepository.findCartographyRunBundle('00000000-0000-4000-8000-000000000000')).toBeNull();
		expect(await cartographyRepository.findRunImageContext('00000000-0000-4000-8000-000000000000')).toBeNull();
	});

	// A tela de ajuste precisa pedir ao INPE o mesmo recorte do pacote, então os dados têm de ser iguais
	it('a consulta curta da imagem de 2 m traz o mesmo lote da consulta do pacote', async () => {
		const runId = await insertReadyRun(await insertCase(LOT, 'Caso fictício da imagem'), [LOT]);

		const bundle = (await cartographyRepository.findCartographyRunBundle(runId))!;
		const context = (await cartographyRepository.findRunImageContext(runId))!;

		expect(context).toMatchObject({ seriesId: null, utmSrid: bundle.utmSrid, aoiGeoJson: bundle.aoiGeoJson, aoiBoundsUtm: bundle.aoiBoundsUtm });
		expect(context.t1AcquiredAt).toEqual(bundle.t1AcquiredAt);
	});
});
