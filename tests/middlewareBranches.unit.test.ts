import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkIdempotencyOrReplay } from '../src/middlewares/idempotency.js';
import systemController from '../src/controller/systemController.js';

const mocks = vi.hoisted(() => ({ redisGet: vi.fn(), ready: vi.fn() }));
vi.mock('../src/config/redisConfig.js', () => ({ getRedis: () => ({ get: mocks.redisGet }) }));
vi.mock('../src/service/systemService.js', () => ({ default: { getReadinessStatus: mocks.ready } }));

const KEY = '3b1f8a52-7c1d-4e0a-9d3c-1f2a3b4c5d6e';

function fakeReply() {
	const reply = { code: vi.fn(), send: vi.fn() };
	reply.code.mockReturnValue(reply);
	return reply;
}

describe('idempotência sem usuário autenticado e sem corpo', () => {
	beforeEach(() => vi.resetAllMocks());

	it('usa "anonymous" na chave e aceita requisição sem corpo', async () => {
		mocks.redisGet.mockResolvedValue(null);

		const result = await checkIdempotencyOrReplay({ headers: { 'idempotency-key': ` ${KEY.toUpperCase()} ` } } as never, fakeReply() as never, 'escopo');

		expect(result.redisKey).toBe(`sicam:idemp:escopo:anonymous:${KEY}`);
		expect(result.replayed).toBe(false);
	});

	it('recusa cabeçalho ausente ou que não é UUID v4', async () => {
		await expect(checkIdempotencyOrReplay({ headers: {} } as never, fakeReply() as never, 'x')).rejects.toThrow('Idempotency-Key');
		await expect(checkIdempotencyOrReplay({ headers: { 'idempotency-key': 'abc' } } as never, fakeReply() as never, 'x')).rejects.toThrow('Idempotency-Key');
	});
});

describe('prontidão do sistema', () => {
	beforeEach(() => vi.resetAllMocks());

	it('responde 200 quando tudo está pronto e 503 quando algo falta', async () => {
		const ok = fakeReply();
		mocks.ready.mockResolvedValueOnce({ allReady: true, payload: { status: 'ok' } });
		await systemController.ready({ log: {} } as never, ok as never);

		const down = fakeReply();
		mocks.ready.mockResolvedValueOnce({ allReady: false, payload: { status: 'degraded' } });
		await systemController.ready({ log: {} } as never, down as never);

		expect(ok.code).toHaveBeenCalledWith(200);
		expect(down.code).toHaveBeenCalledWith(503);
	});
});
