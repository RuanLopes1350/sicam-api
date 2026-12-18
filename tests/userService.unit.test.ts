import { beforeEach, describe, expect, it, vi } from 'vitest';
import userService from '../src/service/userService.js';

// Banco e auditoria são de mentira; aqui se testa a corrida em que o operador some entre a leitura e a gravação
const mocks = vi.hoisted(() => ({
	users: { findById: vi.fn(), updateById: vi.fn() },
	tokens: { revokeOpenByUserId: vi.fn() },
	audit: { record: vi.fn() },
}));
vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: async (work: (tx: unknown) => Promise<unknown>) => work('tx') }));
vi.mock('../src/repository/userRepository.js', () => ({ default: mocks.users }));
vi.mock('../src/repository/refreshTokenRepository.js', () => ({ default: mocks.tokens }));
vi.mock('../src/service/auditService.js', () => ({ default: mocks.audit }));

const USER_ID = '5b7e6a52-1c3c-4d58-9a43-0c0d7a1f4a11';
const ADMIN_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';

describe('edição de operador', () => {
	beforeEach(() => vi.resetAllMocks());

	it('operador apagado entre a leitura e a gravação vira "não encontrado"', async () => {
		mocks.users.findById.mockResolvedValue({ id: USER_ID, active: true });
		mocks.users.updateById.mockResolvedValue(null);

		await expect(
			userService.updateUser({ userId: USER_ID }, { fullName: 'Nome Novo' }, ADMIN_ID, { ipAddress: '127.0.0.1', correlationId: 'c' } as never),
		).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});
