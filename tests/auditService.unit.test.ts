import { beforeEach, describe, expect, it, vi } from 'vitest';
import auditService from '../src/service/auditService.js';

// O repositório é de mentira: aqui se confere a paginação e a forma da resposta
const mocks = vi.hoisted(() => ({ audit: { findPaginated: vi.fn(), insert: vi.fn() } }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));

const row = (seqId: number, overrides: Record<string, unknown> = {}) => ({
	seqId, actorUserId: 'u1', actorFullName: 'Analista', actorRegistrationCode: 'ANA-1', action: 'auth_login_success',
	entityType: 'user', entityId: null, ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'c1', metadata: {},
	occurredAt: new Date('2026-12-17T10:00:00Z'), ...overrides,
});

describe('trilha de auditoria', () => {
	beforeEach(() => {
		vi.resetAllMocks();
	});

	it('grava o registro, com ou sem transação', async () => {
		await auditService.record({ action: 'auth_login_success' } as never);
		await auditService.record({ action: 'auth_login_success' } as never, 'tx' as never);

		expect(mocks.audit.insert).toHaveBeenNthCalledWith(1, { action: 'auth_login_success' }, undefined);
		expect(mocks.audit.insert).toHaveBeenNthCalledWith(2, { action: 'auth_login_success' }, 'tx');
	});

	it('sem mais páginas, não devolve cursor; ator sem nome ou matrícula vira texto vazio; sem ator vira nulo', async () => {
		mocks.audit.findPaginated.mockResolvedValue([
			row(3, { actorFullName: null, actorRegistrationCode: null }),
			row(2, { actorUserId: null }),
		]);

		const result = await auditService.listAuditLogs({ limit: '5' });

		expect(result.nextCursorSeqId).toBeNull();
		expect(result.items[0]).toMatchObject({ actor: { fullName: '', registrationCode: '' }, occurredAt: '2026-12-17T10:00:00.000Z' });
		expect(result.items[1]!.actor).toBeNull();
	});

	it('com mais registros do que o limite, corta o excedente e devolve o cursor do último item mostrado', async () => {
		mocks.audit.findPaginated.mockResolvedValue([row(30), row(20), row(10)]);

		const result = await auditService.listAuditLogs({ limit: '2' });

		expect(result.items.map((item) => item.seqId)).toEqual([30, 20]);
		expect(result.nextCursorSeqId).toBe(20);
	});

	it('converte as datas do filtro', async () => {
		mocks.audit.findPaginated.mockResolvedValue([]);

		await auditService.listAuditLogs({ from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' });

		expect(mocks.audit.findPaginated).toHaveBeenCalledWith(expect.objectContaining({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-02-01T00:00:00Z') }));
	});
});
