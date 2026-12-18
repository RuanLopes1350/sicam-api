import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb } from '../src/config/dbConfig.js';
import { closeRedis } from '../src/config/redisConfig.js';
import { closeS3 } from '../src/config/s3Config.js';
import { buildApp } from '../src/app.js';
import { loginAs, query } from './helpers/fixtures.js';

const PASSWORD = 'Senha-Ficticia-2026!';
const COOKIE = 'refresh_token';

let app: FastifyInstance;
let adminHeaders: Record<string, string>;
const tag = randomUUID().slice(0, 6);

// Cadastra um operador fictício e devolve o que a API respondeu
async function createUser(role: 'admin' | 'analyst' | 'auditor', suffix: string) {
	const response = await app.inject({
		method: 'POST',
		url: '/api/v1/users',
		headers: adminHeaders,
		payload: { fullName: `Operador ${suffix}`, registrationCode: `R-${tag}-${suffix}`, email: `op-${tag}-${suffix}@teste.local`, password: PASSWORD, role },
	});
	return { response, email: `op-${tag}-${suffix}@teste.local`, id: (response.json() as { id?: string }).id! };
}

// Cada login sai de um IP diferente, para o limite de tentativas por IP não atrapalhar
let nextIp = 1;

async function login(email: string, password = PASSWORD, ip = `10.77.${Math.floor(nextIp / 250)}.${(nextIp++ % 250) + 1}`) {
	return app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password }, remoteAddress: ip });
}

function refreshCookieOf(response: { cookies: Array<{ name: string; value: string }> }): string {
	return response.cookies.find((cookie) => cookie.name === COOKIE)!.value;
}

function refresh(cookie: string | null) {
	return app.inject({ method: 'POST', url: '/api/v1/auth/refresh', cookies: cookie ? { [COOKIE]: cookie } : {} });
}

describe('autenticação e operadores', () => {
	beforeAll(async () => {
		app = await buildApp({ silentLogs: true, useMemoryRateLimit: true });
		await app.ready();
		adminHeaders = await loginAs(app, 'admin');
	});

	afterAll(async () => {
		await app.close();
		closeS3();
		await closeRedis();
		await closeDb();
	});

	it('recusa login de e-mail desconhecido, senha errada e conta desativada, sem dizer qual', async () => {
		const { email, id } = await createUser('analyst', 'a');

		const unknown = await login(`ninguem-${tag}@teste.local`);
		const wrongPassword = await login(email, 'senha-errada-123');
		await app.inject({ method: 'PATCH', url: `/api/v1/users/${id}`, headers: adminHeaders, payload: { active: false } });
		const inactive = await login(email);

		for (const response of [unknown, wrongPassword, inactive]) {
			expect(response.statusCode).toBe(401);
			expect(response.json().detail).toBe('Credenciais inválidas ou conta desativada.');
		}
		const reasons = await query<{ reason: string }>(
			"SELECT metadata->>'reason' AS reason FROM audit_logs WHERE action = 'auth_login_failed' AND entity_id = $1 ORDER BY occurred_at",
			[id],
		);
		expect(reasons.map((row) => row.reason)).toEqual(['INVALID_PASSWORD', 'USER_INACTIVE']);
	});

	it('renova a sessão trocando o cookie e revoga a família quando um cookie velho é reutilizado', async () => {
		const { email } = await createUser('analyst', 'b');
		const first = refreshCookieOf(await login(email));

		const renewed = await refresh(first);
		expect(renewed.statusCode).toBe(200);
		expect(renewed.json().accessToken).toBeTruthy();
		const second = refreshCookieOf(renewed);
		expect(second).not.toBe(first);

		const reused = await refresh(first);
		expect(reused.statusCode).toBe(401);
		expect(reused.json().type).toContain('token-reuse-detected');
	});

	it('recusa renovação sem cookie, com cookie curto, desconhecido, expirado ou de conta desativada', async () => {
		const { email, id } = await createUser('analyst', 'c');

		expect((await refresh(null)).statusCode).toBe(401);
		expect((await refresh('curto')).statusCode).toBe(401);
		expect((await refresh('x'.repeat(40))).statusCode).toBe(401);

		const expired = refreshCookieOf(await login(email));
		await query("UPDATE refresh_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE user_id = $1", [id]);
		const expiredResponse = await refresh(expired);
		expect(expiredResponse.statusCode).toBe(401);
		expect(expiredResponse.json().detail).toMatch(/expirada/);

		const active = refreshCookieOf(await login(email));
		await query('UPDATE users SET active = false WHERE id = $1', [id]);
		const inactiveResponse = await refresh(active);
		expect(inactiveResponse.statusCode).toBe(401);
		expect(inactiveResponse.json().detail).toMatch(/desativado/);
	});

	it('logout revoga o cookie enviado e funciona também sem cookie', async () => {
		const { email } = await createUser('auditor', 'd');
		const session = await login(email);
		const headers = { authorization: `Bearer ${session.json().accessToken}` };
		const cookie = refreshCookieOf(session);

		const withCookie = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers, cookies: { [COOKIE]: cookie } });
		const withoutCookie = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers });

		expect(withCookie.json()).toEqual({ revoked: true });
		expect(withoutCookie.statusCode).toBe(200);
		expect((await refresh(cookie)).statusCode).toBe(401);
		expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout' })).statusCode).toBe(401);
	});

	it('administrador cadastra, lista com filtros, edita e desativa operadores', async () => {
		const created = await createUser('analyst', 'e');
		expect(created.response.statusCode).toBe(201);
		expect((await createUser('analyst', 'e')).response.statusCode).toBe(409);

		const byRole = await app.inject({ method: 'GET', url: '/api/v1/users?role=auditor&active=true', headers: adminHeaders });
		const everyone = await app.inject({ method: 'GET', url: '/api/v1/users', headers: adminHeaders });
		expect((byRole.json().items as Array<{ role: string }>).every((user) => user.role === 'auditor')).toBe(true);
		expect(everyone.json().items.length).toBeGreaterThan(byRole.json().items.length);

		const edited = await app.inject({ method: 'PATCH', url: `/api/v1/users/${created.id}`, headers: adminHeaders, payload: { fullName: 'Nome Novo Fictício', role: 'auditor' } });
		expect(edited.json()).toMatchObject({ fullName: 'Nome Novo Fictício', role: 'auditor' });

		const session = await login(created.email);
		const deactivated = await app.inject({ method: 'PATCH', url: `/api/v1/users/${created.id}`, headers: adminHeaders, payload: { active: false } });
		expect(deactivated.statusCode).toBe(200);
		expect((await refresh(refreshCookieOf(session))).statusCode).toBe(401);
	});

	it('não deixa o administrador desativar a si mesmo nem editar quem não existe', async () => {
		const me = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'admin@sicam.gov.br', password: 'Sicam@Admin2026!' } });
		const adminId = (me.json() as { user: { id: string } }).user.id;

		const self = await app.inject({ method: 'PATCH', url: `/api/v1/users/${adminId}`, headers: adminHeaders, payload: { active: false } });
		const missing = await app.inject({ method: 'PATCH', url: `/api/v1/users/${randomUUID()}`, headers: adminHeaders, payload: { fullName: 'Quem Não Existe' } });

		expect(self.statusCode).toBe(400);
		expect(missing.statusCode).toBe(404);
	});

	it('devolve os dados do operador logado em /auth/me', async () => {
		const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: adminHeaders });

		expect(me.statusCode).toBe(200);
		expect(me.json()).toMatchObject({ email: 'admin@sicam.gov.br', role: 'admin' });
	});

	it('publica a especificação OpenAPI fora de produção', async () => {
		const spec = await app.inject({ method: 'GET', url: '/docs/openapi.json' });

		expect(spec.statusCode).toBe(200);
		expect(spec.json().openapi).toMatch(/^3\./);
	});
});
