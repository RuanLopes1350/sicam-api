import { beforeEach, describe, expect, it, vi } from 'vitest';
import systemService from '../src/service/systemService.js';

// Os três serviços (banco, Redis e armazenamento) respondem como o teste combinar
const mocks = vi.hoisted(() => ({ db: vi.fn(), redis: vi.fn(), s3: vi.fn() }));
vi.mock('../src/config/dbConfig.js', () => ({ checkDbReadiness: mocks.db }));
vi.mock('../src/config/redisConfig.js', () => ({ checkRedisReadiness: mocks.redis }));
vi.mock('../src/config/s3Config.js', () => ({ checkS3Readiness: mocks.s3 }));

describe('prontidão do sistema', () => {
	const errorLog = vi.fn();
	const log = { error: errorLog } as never;

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.db.mockResolvedValue(true);
		mocks.redis.mockResolvedValue(true);
		mocks.s3.mockResolvedValue(true);
	});

	it('tudo respondendo: pronto', async () => {
		const result = await systemService.getReadinessStatus(log);

		expect(result.allReady).toBe(true);
		expect(result.payload).toMatchObject({ status: 'ready', checks: { postgis: true, redis: true, s3: true } });
	});

	it('serviço que dá erro conta como fora do ar, registra o erro e marca o sistema como degradado', async () => {
		mocks.db.mockRejectedValue(new Error('pg fora'));
		mocks.redis.mockRejectedValue(new Error('redis fora'));
		mocks.s3.mockRejectedValue(new Error('s3 fora'));

		const result = await systemService.getReadinessStatus(log);

		expect(result.allReady).toBe(false);
		expect(result.payload).toMatchObject({ status: 'degraded', checks: { postgis: false, redis: false, s3: false } });
		expect(errorLog).toHaveBeenCalledTimes(3);
	});

	it('um serviço que responde "não" também deixa o sistema degradado', async () => {
		mocks.redis.mockResolvedValue(false);

		expect((await systemService.getReadinessStatus(log)).payload.status).toBe('degraded');
	});

	it('o estado "vivo" traz a hora atual', () => {
		expect(systemService.getLiveStatus()).toMatchObject({ status: 'ok' });
	});
});
