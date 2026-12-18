import { describe, expect, it, vi } from 'vitest';
import territoryRepository from '../src/repository/territoryRepository.js';

// Conexão de mentira em que a carga falha e o ROLLBACK também falha (a conexão caiu)
const mocks = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), end: vi.fn() }));
vi.mock('pg', () => {
	class FakeClient {
		connect = mocks.connect;
		query = mocks.query;
		end = mocks.end;
	}
	return { default: { Client: FakeClient, Pool: class {} }, Client: FakeClient, Pool: class {} };
});

describe('carga do IBGE com a conexão caindo', () => {
	it('devolve o erro original mesmo quando o ROLLBACK falha, e fecha a conexão', async () => {
		mocks.query.mockImplementation(async (sql: string) => {
			if (sql === 'ROLLBACK') throw new Error('conexão perdida');
			if (sql !== 'BEGIN') throw new Error('falha na carga');
		});

		await expect(
			territoryRepository.upsertStateAndMunicipalities({ uf: 'RO', ibgeStateId: 11, stateName: 'Rondônia', stateGeometryJson: '{}', datasetVersion: 'teste', municipalities: [] } as never),
		).rejects.toThrow();

		expect(mocks.query).toHaveBeenCalledWith('ROLLBACK');
		expect(mocks.end).toHaveBeenCalled();
	});
});
