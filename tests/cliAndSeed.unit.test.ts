import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALL_BRAZILIAN_UFS, expandUfArg, importUfs, parseUfArg } from '../src/scripts/ibgeImport.js';
import territoryService from '../src/service/territoryService.js';
import { buildSeedOperators, runSeed } from '../src/seeds/seedOperators.js';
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

describe('operadores iniciais em produção', () => {
	const production = { NODE_ENV: 'production', SEED_ADMIN_EMAIL: ' chefe@exemplo.org ', SEED_ADMIN_PASSWORD: 'uma-senha-bem-longa-123' };

	it('fora de produção entrega os três usuários de desenvolvimento', () => {
		expect(buildSeedOperators({ NODE_ENV: 'development' }).map((operator) => operator.role)).toEqual(['admin', 'analyst', 'auditor']);
		expect(buildSeedOperators({}).length).toBe(3);
	});

	it('em produção cria só o administrador, com o e-mail e a senha do ambiente', () => {
		const [admin, ...others] = buildSeedOperators({ ...production, SEED_ADMIN_NAME: ' Maria ' });

		expect(others).toEqual([]);
		expect(admin).toMatchObject({ email: 'chefe@exemplo.org', password: 'uma-senha-bem-longa-123', role: 'admin', fullName: 'Maria' });
		expect(buildSeedOperators(production)[0]!.fullName).toBe('Administrador');
	});

	it('em produção recusa e-mail ausente, senha curta ou a senha de exemplo do repositório', () => {
		expect(() => buildSeedOperators({ ...production, SEED_ADMIN_EMAIL: undefined })).toThrow('SEED_ADMIN_EMAIL');
		expect(() => buildSeedOperators({ ...production, SEED_ADMIN_PASSWORD: 'curta' })).toThrow('SEED_ADMIN_PASSWORD');
		expect(() => buildSeedOperators({ ...production, SEED_ADMIN_PASSWORD: undefined })).toThrow('SEED_ADMIN_PASSWORD');
		expect(() => buildSeedOperators({ ...production, SEED_ADMIN_PASSWORD: 'Sicam@Admin2026!' })).toThrow('SEED_ADMIN_PASSWORD');
		expect(() => buildSeedOperators({ ...production, SEED_ADMIN_PASSWORD: 'Sicam@Analista2026!' })).toThrow('SEED_ADMIN_PASSWORD');
	});
});
