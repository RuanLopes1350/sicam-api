import { importPKCS8, SignJWT } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { requireAuth } from '../src/middlewares/requireAuth.js';
import authService from '../src/service/authService.js';
import { hashPassword, signAccessToken, verifyAccessToken, verifyPassword } from '../src/utils/helpers/crypto.js';

// Banco e auditoria são de mentira; a criptografia (senha e token) é de verdade
const mocks = vi.hoisted(() => ({
	users: { findByEmailWithHash: vi.fn(), findById: vi.fn(), touchLastLogin: vi.fn() },
	tokens: { create: vi.fn(), findByTokenHash: vi.fn(), markRotated: vi.fn(), revokeById: vi.fn(), revokeOpenByFamilyId: vi.fn() },
	audit: { record: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: async (work: (tx: unknown) => Promise<unknown>) => work('tx') }));
vi.mock('../src/repository/userRepository.js', () => ({ default: mocks.users }));
vi.mock('../src/repository/refreshTokenRepository.js', () => ({ default: mocks.tokens }));
vi.mock('../src/service/auditService.js', () => ({ default: mocks.audit }));

const user = { id: 'user-1', fullName: 'Analista Teste', registrationCode: 'ANA-1', email: 'ana@teste.local', role: 'analyst', active: true };
// Contexto sem user-agent (nem todo cliente envia)
const ctxWithoutAgent = { ipAddress: '127.0.0.1', correlationId: 'corr-1' } as never;

describe('senha e token de acesso', () => {
	it('senha confere, não confere, e hash inválido vale como senha errada', async () => {
		const hash = await hashPassword('segredo-de-teste');

		expect(await verifyPassword(hash, 'segredo-de-teste')).toBe(true);
		expect(await verifyPassword(hash, 'outro')).toBe(false);
		expect(await verifyPassword('isto-nao-e-um-hash', 'segredo-de-teste')).toBe(false);
	});

	it('token de acesso volta com os dados e recusa token sem os dados obrigatórios', async () => {
		const token = await signAccessToken({ sub: 'user-1', role: 'analyst', registrationCode: 'ANA-1' });
		expect(await verifyAccessToken(token)).toEqual({ sub: 'user-1', role: 'analyst', registrationCode: 'ANA-1' });

		const key = await importPKCS8(env.JWT_PRIVATE_KEY_PEM, 'EdDSA');
		const forged = await new SignJWT({ role: 'analyst' })
			.setProtectedHeader({ alg: 'EdDSA' })
			.setSubject('user-1')
			.setIssuer(env.JWT_ISSUER)
			.setAudience(env.JWT_AUDIENCE)
			.setExpirationTime('1h')
			.sign(key);

		await expect(verifyAccessToken(forged)).rejects.toThrow('Claims obrigatórias ausentes');
	});
});

describe('proteção das rotas', () => {
	beforeEach(() => vi.resetAllMocks());

	const call = (authorization: string | undefined, roles?: readonly ('admin' | 'analyst' | 'auditor')[]) => {
		const request = { headers: { authorization }, authUser: null } as never;
		// O gancho do Fastify é assíncrono; o tipo dele aceita também a forma com retorno de chamada
		const hook = requireAuth(roles) as unknown as (request: unknown, reply: unknown) => Promise<void>;
		return hook(request, {});
	};

	it('recusa cabeçalho ausente, sem "Bearer", token vazio e token inválido', async () => {
		await expect(call(undefined)).rejects.toThrow('ausente ou malformado');
		await expect(call('Basic abc')).rejects.toThrow('ausente ou malformado');
		await expect(call('Bearer    ')).rejects.toThrow('Token de acesso ausente');
		await expect(call('Bearer lixo')).rejects.toThrow('inválido, expirado');
	});

	it('recusa operador inexistente, desativado ou de perfil não permitido', async () => {
		const token = await signAccessToken({ sub: 'user-1', role: 'analyst', registrationCode: 'ANA-1' });

		mocks.users.findById.mockResolvedValueOnce(null);
		await expect(call(`Bearer ${token}`)).rejects.toThrow('inexistente ou com credenciais revogadas');

		mocks.users.findById.mockResolvedValueOnce({ ...user, active: false });
		await expect(call(`Bearer ${token}`)).rejects.toThrow('inexistente ou com credenciais revogadas');

		mocks.users.findById.mockResolvedValueOnce(user);
		await expect(call(`Bearer ${token}`, ['admin'])).rejects.toMatchObject({ errorCode: 'ERR_FORBIDDEN_ROLE' });
	});

	it('aceita perfil permitido, lista de perfis vazia ou ausente', async () => {
		const token = await signAccessToken({ sub: 'user-1', role: 'analyst', registrationCode: 'ANA-1' });
		mocks.users.findById.mockResolvedValue(user);

		await expect(call(`Bearer ${token}`, ['analyst'])).resolves.toBeUndefined();
		await expect(call(`Bearer ${token}`, [])).resolves.toBeUndefined();
		await expect(call(`Bearer ${token}`)).resolves.toBeUndefined();
	});
});

describe('serviço de autenticação', () => {
	beforeEach(() => vi.resetAllMocks());

	it('login sem user-agent grava o dispositivo como nulo', async () => {
		mocks.users.findByEmailWithHash.mockResolvedValue({ ...user, passwordHash: await hashPassword('senha-de-teste-123') });

		const result = await authService.login({ email: 'ANA@teste.local', password: 'senha-de-teste-123' }, ctxWithoutAgent);

		expect(mocks.tokens.create).toHaveBeenCalledWith(expect.objectContaining({ userAgent: null }), 'tx');
		expect(result.response.user.email).toBe('ana@teste.local');
	});

	it('renovação exige um cookie com pelo menos 16 caracteres', async () => {
		await expect(authService.refresh(undefined, ctxWithoutAgent)).rejects.toThrow('ausente ou inválido');
		await expect(authService.refresh('   curto   ', ctxWithoutAgent)).rejects.toThrow('ausente ou inválido');
	});

	it('renovação sem user-agent grava o novo token com dispositivo nulo', async () => {
		mocks.tokens.findByTokenHash.mockResolvedValue({ id: 'tok-1', userId: 'user-1', familyId: 'fam-1', replacedById: null, revokedAt: null, expiresAt: new Date(Date.now() + 60_000) });
		mocks.users.findById.mockResolvedValue(user);
		mocks.tokens.create.mockResolvedValue({ id: 'tok-2' });

		const result = await authService.refresh('um-cookie-bem-comprido-123', ctxWithoutAgent);

		expect(mocks.tokens.create).toHaveBeenCalledWith(expect.objectContaining({ userAgent: null, familyId: 'fam-1' }), 'tx');
		expect(mocks.tokens.markRotated).toHaveBeenCalledWith('tok-1', 'tok-2', 'tx');
		expect(result.response.accessToken).toBeTruthy();
	});
});
