import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_BRAZILIAN_UFS, expandUfArg, importUfs, parseUfArg } from '../src/scripts/ibgeImport.js';
import territoryService from '../src/service/territoryService.js';
import { runSeed } from '../src/seeds/seedOperators.js';
import userRepository from '../src/repository/userRepository.js';
import auditService from '../src/service/auditService.js';

vi.mock('../src/service/territoryService.js', () => ({ default: { importIbgeStateFromApi: vi.fn() } }));
vi.mock('../src/config/dbConfig.js', () => ({
	closeDb: vi.fn(),
	withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
}));
vi.mock('../src/repository/userRepository.js', () => ({ default: { findByEmailWithHash: vi.fn(), create: vi.fn() } }));
vi.mock('../src/service/auditService.js', () => ({ default: { record: vi.fn() } }));
vi.mock('../src/utils/helpers/crypto.js', () => ({ hashPassword: vi.fn(async () => 'hash') }));

afterEach(() => vi.clearAllMocks());

describe('importação do IBGE pelo terminal', () => {
	it('lê a UF de --uf=XX, de --uf XX ou usa RO por padrão', () => {
		expect(parseUfArg(['--uf=MT'])).toBe('MT');
		expect(parseUfArg(['x', '--uf', 'AC'])).toBe('AC');
		expect(parseUfArg(['--uf'])).toBe('RO');
		expect(parseUfArg(['', '--outra'])).toBe('RO');
		expect(parseUfArg([])).toBe('RO');
	});

	it('expande ALL, listas e espaços', () => {
		expect(expandUfArg('all')).toEqual([...ALL_BRAZILIAN_UFS]);
		expect(expandUfArg(' ro, ac ,, mt ')).toEqual(['RO', 'AC', 'MT']);
	});

	it('importa cada UF e devolve as que falharam', async () => {
		vi.mocked(territoryService.importIbgeStateFromApi).mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('IBGE fora do ar'));

		expect(await importUfs(['RO', 'AC'])).toEqual(['AC']);
		expect(await importUfs([])).toEqual([]);
	});
});

describe('operadores iniciais (seed)', () => {
	it('cria só os operadores que ainda não existem', async () => {
		vi.mocked(userRepository.findByEmailWithHash).mockResolvedValueOnce({ id: 'ja-existe' } as never).mockResolvedValue(null as never);
		vi.mocked(userRepository.create).mockResolvedValue({ id: 'novo' } as never);

		await runSeed();

		expect(userRepository.create).toHaveBeenCalledTimes(2);
		expect(auditService.record).toHaveBeenCalledTimes(2);
	});
});
