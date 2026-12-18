import { beforeEach, describe, expect, it, vi } from 'vitest';
import { legalRepository } from '../src/repository/legalRepository.js';

// Conexão com o banco de mentira: aqui se confere o desfazer da transação e as camadas desconhecidas
const mocks = vi.hoisted(() => ({
	query: vi.fn(),
	client: { query: vi.fn(), release: vi.fn() },
}));
vi.mock('../src/config/dbConfig.js', () => ({ getPool: () => ({ query: mocks.query, connect: async () => mocks.client }) }));

describe('base legal no banco', () => {
	beforeEach(() => vi.resetAllMocks());

	it('falha no meio da troca desfaz tudo (ROLLBACK), devolve o erro e libera a conexão', async () => {
		mocks.client.query.mockImplementation(async (sql: string) => {
			if (sql.startsWith('DELETE')) throw new Error('disco cheio');
		});

		await expect(legalRepository.replaceLayer('embargos', [], new Date())).rejects.toThrow('disco cheio');

		expect(mocks.client.query).toHaveBeenCalledWith('ROLLBACK');
		expect(mocks.client.release).toHaveBeenCalled();
	});

	it('troca a camada em lotes e confirma (COMMIT)', async () => {
		await legalRepository.replaceLayer('embargos', [{ reference: '1', referenceDate: null, geometry: {} }] as never, new Date());

		const statements = mocks.client.query.mock.calls.map(([sql]) => String(sql).trim().split(' ')[0]);
		expect(statements).toEqual(['BEGIN', 'DELETE', 'INSERT', 'INSERT', 'COMMIT']);
	});

	it('camada que não está no catálogo aparece com a própria chave como rótulo', async () => {
		mocks.query
			.mockResolvedValueOnce({ rows: [{ layer_key: 'camada-antiga', fetched_at: new Date('2026-12-17T12:00:00Z') }] })
			.mockResolvedValueOnce({ rows: [{ layer_key: 'camada-antiga', reference: 'X', reference_date: null, lot_ha: 5, damage_ha: null }] });

		const crossing = await legalRepository.findCrossing({ aoiGeoJson: {}, damageGeoJson: null, utmSrid: 31980 });

		expect(crossing!.overlaps).toEqual([{ label: 'camada-antiga', reference: 'X', referenceDate: null, lotHa: 5, damageHa: null }]);
	});
});
