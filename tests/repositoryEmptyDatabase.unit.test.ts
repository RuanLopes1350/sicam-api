// Com o banco vazio, nenhum repositório pode quebrar por falta de linha: devolve vazio, nulo, zero, ou um DomainError.
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../src/utils/helpers/domainError.js';

// Banco de mentira que responde "nenhuma linha" para qualquer consulta (do Drizzle ou do pg)
const EMPTY = vi.hoisted(() => {
	const emptyResult = () => Object.assign([] as unknown[], { rows: [], rowCount: 0 });
	function chain(): unknown {
		return new Proxy(function () {}, {
			get: (_target, key) => {
				if (key === 'then') {
					return (resolve: (value: unknown) => void) => resolve(emptyResult());
				}
				return chain();
			},
			apply: () => chain(),
		});
	}
	const executor = chain();
	return { executor, pool: { query: async () => emptyResult(), connect: async () => ({ query: async () => emptyResult(), release: () => undefined }) } };
});

vi.mock('../src/config/dbConfig.js', () => ({
	getDb: () => EMPTY.executor,
	getPool: () => EMPTY.pool,
	withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(EMPTY.executor),
	closeDb: async () => undefined,
	checkDbReadiness: async () => true,
	schema: {},
}));

const REPOSITORIES = [
	['auditRepository', () => import('../src/repository/auditRepository.js')],
	['brandingRepository', () => import('../src/repository/brandingRepository.js')],
	['caseRepository', () => import('../src/repository/caseRepository.js')],
	['cartographyRepository', () => import('../src/repository/cartographyRepository.js')],
	['exportRepository', () => import('../src/repository/exportRepository.js')],
	['refreshTokenRepository', () => import('../src/repository/refreshTokenRepository.js')],
	['runRepository', () => import('../src/repository/runRepository.js')],
	['seriesExportRepository', () => import('../src/repository/seriesExportRepository.js')],
	['seriesRepository', () => import('../src/repository/seriesRepository.js')],
	['territoryRepository', () => import('../src/repository/territoryRepository.js')],
	['userRepository', () => import('../src/repository/userRepository.js')],
] as const;

function methodsOf(instance: object): string[] {
	const proto = Object.getPrototypeOf(instance) as object;
	return Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor' && typeof (instance as Record<string, unknown>)[name] === 'function');
}

// Argumento coringa: aceita qualquer leitura de campo, chamada ou iteração
function wildcard(): unknown {
	return new Proxy(function () {}, {
		get: (_t, key) => (key === 'then' ? undefined : key === Symbol.iterator ? function* () {} : key === Symbol.toPrimitive ? () => '1' : wildcard()),
		apply: () => wildcard(),
	});
}

describe('repositórios com o banco vazio', () => {
	it.each(REPOSITORIES)('%s não deixa escapar erro cru quando faltam linhas', async (_name, load) => {
		const module = (await load()) as Record<string, unknown>;
		const instance = (module.default ?? Object.values(module).find((value) => typeof value === 'object' && value !== null)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const crashes: string[] = [];

		for (const method of methodsOf(instance)) {
			const variants: Array<() => unknown[]> = [
				() => Array.from({ length: 4 }, wildcard),
				() => Array.from({ length: 4 }, () => EMPTY.executor),
				() => ['11111111-1111-4111-8111-111111111111', 1, 1, EMPTY.executor],
			];
			for (const makeArgs of variants) {
				try {
					await Promise.race([
						instance[method]!(...makeArgs()),
						new Promise((_resolve, reject) => setTimeout(() => reject(new Error('travou')), 3000)),
					]);
				} catch (error) {
					if (!(error instanceof DomainError)) crashes.push(`${method}: ${String(error)}`);
				}
			}
		}

		expect(crashes).toEqual([]);
	});
});
