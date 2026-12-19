import { afterEach, describe, expect, it, vi } from 'vitest';

// Segredos próprios (não são os de exemplo do repositório): sem eles a produção se recusa a subir
const PRODUCTION_SECRETS = {
	DATABASE_URL: 'postgresql://app_runtime:Zk3pQ9vL2mN8xR4tYb7cW1sD@postgres:5432/sicam',
	DATABASE_MIGRATOR_URL: 'postgresql://app_migrator:Hj6fT2nB5qM9kP3wXe8rA4vC@postgres:5432/sicam',
	S3_SECRET_ACCESS_KEY: 'u7Gd2Ls9Vx4Qm1Nb6Tz3Hy8KcP5eRj0W',
	REDIS_URL: 'redis://redis:6379',
};

// Cada teste carrega o módulo de novo com variáveis de ambiente diferentes
async function loadEnv(vars: Record<string, string>) {
	vi.resetModules();
	for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
	return (await import('../src/config/env.js')).env;
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.resetModules();
});

describe('variáveis de ambiente', () => {
	it('fora de produção gera as chaves JWT sozinho quando elas não vêm no ambiente', async () => {
		const env = await loadEnv({ NODE_ENV: 'test', JWT_ED25519_PRIVATE_KEY_B64: '', JWT_ED25519_PUBLIC_KEY_B64: '' });

		expect(env.JWT_PRIVATE_KEY_PEM).toContain('PRIVATE KEY');
		expect(env.JWT_PUBLIC_KEY_PEM).toContain('PUBLIC KEY');
	});

	it('usa as chaves informadas em base64', async () => {
		const env = await loadEnv({
			NODE_ENV: 'test',
			JWT_ED25519_PRIVATE_KEY_B64: Buffer.from('privada').toString('base64'),
			JWT_ED25519_PUBLIC_KEY_B64: Buffer.from('publica').toString('base64'),
		});

		expect(env.JWT_PRIVATE_KEY_PEM).toBe('privada');
		expect(env.JWT_PUBLIC_KEY_PEM).toBe('publica');
	});

	it('em produção exige as chaves, força cookie seguro e desliga a rota do OpenAPI', async () => {
		await expect(loadEnv({ NODE_ENV: 'production', JWT_ED25519_PRIVATE_KEY_B64: '', JWT_ED25519_PUBLIC_KEY_B64: '', ...PRODUCTION_SECRETS })).rejects.toThrow('RNF-01');

		const env = await loadEnv({
			NODE_ENV: 'production',
			ENABLE_OPENAPI_ROUTE: 'true',
			COOKIE_SECURE: 'false',
			JWT_ED25519_PRIVATE_KEY_B64: Buffer.from('a').toString('base64'),
			JWT_ED25519_PUBLIC_KEY_B64: Buffer.from('b').toString('base64'),
			...PRODUCTION_SECRETS,
		});
		expect(env.COOKIE_SECURE).toBe(true);
		expect(env.ENABLE_OPENAPI_ROUTE).toBe(false);
	});

	it('em produção recusa subir com as senhas de exemplo do repositório', async () => {
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		await loadEnv({
			NODE_ENV: 'production',
			JWT_ED25519_PRIVATE_KEY_B64: Buffer.from('a').toString('base64'),
			JWT_ED25519_PUBLIC_KEY_B64: Buffer.from('b').toString('base64'),
		}).catch(() => undefined);

		expect(error).toHaveBeenCalledWith('Configuração insegura para produção:', expect.stringContaining('DATABASE_URL'));
		expect(exit).toHaveBeenCalledWith(1);
	});

	it('valor inválido mostra o erro e encerra o processo', async () => {
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

		await loadEnv({ NODE_ENV: 'test', PORT: 'abc' }).catch(() => undefined);

		expect(error).toHaveBeenCalled();
		expect(exit).toHaveBeenCalledWith(1);
	});
});

describe('log', () => {
	it('em desenvolvimento usa a saída formatada e nos demais ambientes usa JSON puro', async () => {
		vi.resetModules();
		vi.stubEnv('NODE_ENV', 'development');
		const development = (await import('../src/config/loggerConfig.js')).loggerOptions;
		expect(development.transport).toMatchObject({ target: 'pino-pretty' });

		vi.resetModules();
		vi.stubEnv('NODE_ENV', 'test');
		const test = (await import('../src/config/loggerConfig.js')).loggerOptions;
		expect(test.transport).toBeUndefined();
	});
});
