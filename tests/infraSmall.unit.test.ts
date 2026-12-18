import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Cada bloco abaixo troca só o que a peça testada usa de fora (disco, banco, S3, internet)
const fsMock = vi.hoisted(() => ({ readdir: vi.fn(), readFile: vi.fn() }));
const pgMock = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), end: vi.fn() }));
const s3Mock = vi.hoisted(() => ({ send: vi.fn(), destroy: vi.fn() }));

vi.mock('node:fs/promises', () => fsMock);
vi.mock('pg', () => ({
	default: {
		Client: class {
			query = pgMock.query;
			connect = pgMock.connect;
			end = pgMock.end;
		},
	},
}));
vi.mock('@aws-sdk/client-s3', () => ({
	S3Client: class {
		send = s3Mock.send;
		destroy = s3Mock.destroy;
	},
	HeadBucketCommand: class {},
	CreateBucketCommand: class {},
}));

const { runMigrations } = await import('../src/config/db/runMigrations.js');
const { checkS3Readiness, closeS3, ensurePrivateBucket, getS3Client } = await import('../src/config/s3Config.js');

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

afterEach(() => vi.clearAllMocks());

describe('aplicação das migrations', () => {
	beforeEach(() => {
		fsMock.readdir.mockResolvedValue(['0002_b.sql', '0001_a.sql', 'leia-me.txt']);
		fsMock.readFile.mockImplementation(async (file: string) => (file.endsWith('0001_a.sql') ? 'SELECT 1;' : 'SELECT 2;'));
	});

	it('pula a migration já aplicada, aplica a nova e fecha a conexão', async () => {
		pgMock.query.mockImplementation(async (sql: string, params?: string[]) => {
			if (sql.includes('SELECT checksum')) {
				return params![0] === '0001_a.sql' ? { rowCount: 1, rows: [{ checksum: sha('SELECT 1;') }] } : { rowCount: 0, rows: [] };
			}
			return { rowCount: 0, rows: [] };
		});

		await runMigrations('postgres://fake');

		const sqls = pgMock.query.mock.calls.map((call) => String(call[0]));
		expect(sqls).toContain('SELECT 2;');
		expect(sqls).not.toContain('SELECT 1;');
		expect(sqls).toContain('COMMIT');
		expect(pgMock.end).toHaveBeenCalled();
	});

	it('recusa uma migration já aplicada cujo conteúdo mudou', async () => {
		pgMock.query.mockImplementation(async (sql: string) =>
			sql.includes('SELECT checksum') ? { rowCount: 1, rows: [{ checksum: 'outro-hash' }] } : { rowCount: 0, rows: [] },
		);

		await expect(runMigrations('postgres://fake')).rejects.toThrow('Divergência de checksum na migration 0001_a.sql');
		expect(pgMock.end).toHaveBeenCalled();
	});

	it('desfaz a transação quando o SQL da migration falha', async () => {
		pgMock.query.mockImplementation(async (sql: string) => {
			if (sql === 'SELECT 1;') throw new Error('sintaxe');
			return { rowCount: 0, rows: [] };
		});

		await expect(runMigrations('postgres://fake')).rejects.toThrow('sintaxe');
		expect(pgMock.query.mock.calls.map((call) => String(call[0]))).toContain('ROLLBACK');
	});

	it('usa a conexão do migrador do ambiente quando nenhuma é informada', async () => {
		pgMock.query.mockResolvedValue({ rowCount: 1, rows: [{ checksum: sha('SELECT 1;') }] });
		fsMock.readdir.mockResolvedValue([]);

		await runMigrations();

		expect(pgMock.connect).toHaveBeenCalled();
	});
});

describe('bucket privado do S3', () => {
	afterEach(() => closeS3());

	it('reaproveita o cliente e fecha com segurança mesmo sem cliente', () => {
		closeS3();
		expect(getS3Client()).toBe(getS3Client());
		closeS3();
		expect(s3Mock.destroy).toHaveBeenCalledTimes(1);
	});

	it('não cria o bucket quando ele já existe', async () => {
		s3Mock.send.mockResolvedValue({});

		await ensurePrivateBucket();

		expect(s3Mock.send).toHaveBeenCalledTimes(1);
	});

	it('cria o bucket quando o servidor diz que ele não existe', async () => {
		for (const failure of [{ $metadata: { httpStatusCode: 404 } }, { name: 'NotFound' }, { name: 'NoSuchBucket' }]) {
			s3Mock.send.mockReset();
			s3Mock.send.mockRejectedValueOnce(failure).mockResolvedValueOnce({});

			await ensurePrivateBucket();

			expect(s3Mock.send).toHaveBeenCalledTimes(2);
		}
	});

	it('repassa qualquer outro erro do S3', async () => {
		s3Mock.send.mockRejectedValue(new Error('sem rede'));

		await expect(ensurePrivateBucket()).rejects.toThrow('sem rede');
		s3Mock.send.mockRejectedValue(undefined);
		await expect(ensurePrivateBucket()).rejects.toBeUndefined();
	});

	it('o teste de saúde cria o bucket na primeira vez e depois só confere', async () => {
		s3Mock.send.mockResolvedValue({});
		closeS3();

		expect(await checkS3Readiness()).toBe(true);
		expect(await checkS3Readiness()).toBe(true);
		expect(s3Mock.send).toHaveBeenCalledTimes(2);
	});
});
