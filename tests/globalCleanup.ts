// Limpeza no fim da suíte de testes. Os testes de integração usam o MESMO banco e o MESMO armazenamento de
// desenvolvimento e criam casos, execuções, séries, pacotes e usuários. Sem limpar, a lista de casos de quem usa o
// sistema enche de "Série fictícia" a cada rodada.
//
// Como funciona: o setup anota a hora de início; o teardown apaga tudo que foi criado DEPOIS dela. Por isso não crie
// casos à mão enquanto a suíte roda (o que nascer nesse intervalo também será apagado). Os três usuários de
// desenvolvimento (admin, analista e auditor) nunca são apagados.
import { readFileSync } from 'node:fs';
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';

const DEV_EMAILS = ['admin@sicam.gov.br', 'analista@sicam.gov.br', 'auditor@sicam.gov.br'];
// Objetos que os testes guardam fora das pastas de casos
const TEST_OBJECT_PREFIX = 'tests/';
// Tabelas com gatilho que impede apagar linhas (auditoria, execução congelada, pacote emitido...)
const GUARDED_TABLES = ['audit_logs', 'analysis_runs', 'detected_features', 'export_packages', 'raster_assets'];

function readEnvFile(): Record<string, string> {
	try {
		return Object.fromEntries(
			readFileSync('.env', 'utf8')
				.split('\n')
				.filter((line) => /^[A-Z0-9_]+=/.test(line))
				.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]),
		);
	} catch {
		return {};
	}
}

const env = { ...readEnvFile(), ...process.env } as Record<string, string | undefined>;
let startedAt: Date | null = null;

// Pede ao banco a hora atual: assim a comparação usa o relógio do próprio banco, o mesmo que grava created_at
async function databaseNow(client: pg.Client): Promise<Date> {
	const { rows } = await client.query<{ now: Date }>('select now() as now');
	return rows[0]!.now;
}

function connect(): pg.Client {
	return new pg.Client({ connectionString: env.DATABASE_MIGRATOR_URL ?? env.DATABASE_URL });
}

export async function setup(): Promise<void> {
	const client = connect();
	try {
		await client.connect();
		// Folga de 2 s para trás: não deixa passar um registro criado no instante da largada
		startedAt = new Date((await databaseNow(client)).getTime() - 2000);
	} catch {
		// Sem banco (rodada só de testes unitários): não há o que limpar
		startedAt = null;
	} finally {
		await client.end().catch(() => undefined);
	}
}

const COLLECT_KEYS_SQL = `
	select storage_bucket as bucket, storage_key as key from raster_assets where run_id in (select id from t_runs)
	union select storage_bucket, pdf_storage_key from export_packages where run_id in (select id from t_runs)
	union select storage_bucket, zip_storage_key from export_packages where run_id in (select id from t_runs)
	union select storage_bucket, pdf_storage_key from series_exports where series_id in (select id from t_series)
	union select storage_bucket, zip_storage_key from series_exports where series_id in (select id from t_series)`;

// Apaga as linhas criadas desde a largada e devolve as chaves dos arquivos delas no armazenamento
async function deleteRowsCreatedSince(client: pg.Client, since: Date): Promise<{ keys: string[]; summary: Record<string, number> }> {
	await client.query('begin');
	try {
		for (const table of GUARDED_TABLES) {
			await client.query(`alter table ${table} disable trigger user`);
		}
		await client.query('create temp table t_cases on commit drop as select id from analysis_cases where created_at >= $1', [since]);
		await client.query('create temp table t_series on commit drop as select id from analysis_series where queued_at >= $1 or case_id in (select id from t_cases)', [since]);
		await client.query('create temp table t_runs on commit drop as select id from analysis_runs where queued_at >= $1 or case_id in (select id from t_cases) or series_id in (select id from t_series)', [since]);
		await client.query('create temp table t_users on commit drop as select id from users where created_at >= $1 and email <> all($2)', [since, DEV_EMAILS]);

		const keys = (await client.query<{ key: string | null }>(COLLECT_KEYS_SQL)).rows.map((row) => row.key).filter((key): key is string => Boolean(key));
		const count = async (sql: string, params: unknown[] = []) => (await client.query(sql, params)).rowCount ?? 0;
		const summary: Record<string, number> = {};
		summary.poligonos = await count('delete from detected_features where run_id in (select id from t_runs)');
		summary.imagens = await count('delete from raster_assets where run_id in (select id from t_runs)');
		summary.pacotes = await count('delete from export_packages where run_id in (select id from t_runs)');
		summary.pacotesDeSerie = await count('delete from series_exports where series_id in (select id from t_series)');
		summary.execucoes = await count('delete from analysis_runs where id in (select id from t_runs)');
		summary.epocas = await count('delete from analysis_series_epochs where series_id in (select id from t_series)');
		summary.series = await count('delete from analysis_series where id in (select id from t_series)');
		summary.casos = await count('delete from analysis_cases where id in (select id from t_cases)');
		summary.auditoria = await count('delete from audit_logs where occurred_at >= $1 or actor_user_id in (select id from t_users)', [since]);
		summary.sessoes = await count('delete from refresh_tokens where created_at >= $1 or user_id in (select id from t_users)', [since]);
		summary.usuarios = await count('delete from users where id in (select id from t_users)');

		for (const table of GUARDED_TABLES) {
			await client.query(`alter table ${table} enable trigger user`);
		}
		await client.query('commit');
		return { keys, summary };
	} catch (error) {
		await client.query('rollback');
		throw error;
	}
}

// Apaga do armazenamento os arquivos das linhas removidas e a pasta de objetos dos testes
async function deleteStoredObjects(keys: string[]): Promise<number> {
	if (!env.S3_ENDPOINT || !env.S3_BUCKET) {
		return 0;
	}
	const client = new S3Client({
		endpoint: env.S3_ENDPOINT,
		region: env.S3_REGION,
		forcePathStyle: true,
		credentials: { accessKeyId: env.S3_ACCESS_KEY_ID ?? '', secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '' },
	});
	const all = new Set(keys);
	let token: string | undefined;
	do {
		const listed = await client.send(new ListObjectsV2Command({ Bucket: env.S3_BUCKET, Prefix: TEST_OBJECT_PREFIX, ContinuationToken: token }));
		for (const object of listed.Contents ?? []) {
			all.add(object.Key!);
		}
		token = listed.NextContinuationToken;
	} while (token);

	const list = [...all];
	for (let first = 0; first < list.length; first += 500) {
		await client.send(new DeleteObjectsCommand({ Bucket: env.S3_BUCKET, Delete: { Objects: list.slice(first, first + 500).map((Key) => ({ Key })), Quiet: true } }));
	}
	return list.length;
}

export async function teardown(): Promise<void> {
	if (!startedAt) {
		return;
	}
	const client = connect();
	try {
		await client.connect();
		const { keys, summary } = await deleteRowsCreatedSince(client, startedAt);
		const objects = await deleteStoredObjects(keys).catch((error) => {
			console.warn('[limpeza dos testes] arquivos do armazenamento não foram apagados:', String(error).slice(0, 200));
			return 0;
		});
		console.log(`[limpeza dos testes] apagado do banco: ${JSON.stringify(summary)}; arquivos no armazenamento: ${objects}`);
	} catch (error) {
		console.warn('[limpeza dos testes] não foi possível limpar o banco:', String(error).slice(0, 300));
	} finally {
		await client.end().catch(() => undefined);
	}
}
