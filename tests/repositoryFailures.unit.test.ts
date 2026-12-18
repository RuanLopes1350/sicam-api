// Com o banco fora do ar, todo método de repositório deve falhar com DomainError (nunca com erro cru do driver).
import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '../src/utils/helpers/domainError.js';

const BROKEN = vi.hoisted(() => {
	const fail = () => {
		throw new Error('banco de dados fora do ar (simulado)');
	};
	const executor = new Proxy({}, { get: () => fail });
	return { executor, pool: new Proxy({}, { get: () => fail }) };
});

vi.mock('../src/config/dbConfig.js', () => ({
	getDb: () => BROKEN.executor,
	getPool: () => BROKEN.pool,
	withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(BROKEN.executor),
	closeDb: async () => undefined,
	checkDbReadiness: async () => false,
	schema: {},
}));

// Argumento coringa: aceita qualquer leitura de campo, chamada ou iteração
function wildcard(): unknown {
	const target = function () {};
	return new Proxy(target, {
		// "then" precisa ser indefinido: se não, "await" no coringa nunca termina
		get: (_t, key) => (key === 'then' ? undefined : key === Symbol.iterator ? function* () {} : key === Symbol.toPrimitive ? () => '1' : wildcard()),
		apply: () => wildcard(),
	});
}

const REPOSITORIES = [
	['auditRepository', () => import('../src/repository/auditRepository.js')],
	['brandingRepository', () => import('../src/repository/brandingRepository.js')],
	['caseRepository', () => import('../src/repository/caseRepository.js')],
	['exportRepository', () => import('../src/repository/exportRepository.js')],
	['refreshTokenRepository', () => import('../src/repository/refreshTokenRepository.js')],
	['runRepository', () => import('../src/repository/runRepository.js')],
	['seriesExportRepository', () => import('../src/repository/seriesExportRepository.js')],
	['seriesRepository', () => import('../src/repository/seriesRepository.js')],
	['userRepository', () => import('../src/repository/userRepository.js')],
	['cartographyRepository', () => import('../src/repository/cartographyRepository.js')],
] as const;

function methodsOf(instance: object): string[] {
	const proto = Object.getPrototypeOf(instance) as object;
	return Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor' && typeof (instance as Record<string, unknown>)[name] === 'function');
}

describe('repositórios com o banco fora do ar', () => {
	it.each(REPOSITORIES)('%s traduz a falha em DomainError', async (_name, load) => {
		const module = (await load()) as Record<string, unknown>;
		const instance = (module.default ?? Object.values(module).find((value) => typeof value === 'object' && value !== null)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const outcomes: Array<{ method: string; error: unknown }> = [];

		for (const method of methodsOf(instance)) {
			// Três formas de chamar: com todos os argumentos coringa (o "banco" também vira coringa), só com os
			// obrigatórios (aí o repositório usa o banco padrão, que está quebrado de propósito) e com o banco
			// quebrado passado no lugar de todos os argumentos (métodos que recebem a transação de fora)
			const requiredArgs = instance[method]!.length;
			const callVariants: Array<() => unknown[]> = [
				() => Array.from({ length: 4 }, wildcard),
				() => Array.from({ length: requiredArgs }, wildcard),
				() => Array.from({ length: 4 }, () => BROKEN.executor),
			];
			for (const makeArgs of callVariants) {
				try {
					await Promise.race([
						instance[method]!(...makeArgs()),
						new Promise((_resolve, reject) => setTimeout(() => reject(new Error('travou')), 3000)),
					]);
				} catch (error) {
					outcomes.push({ method, error });
				}
			}
		}

		const notTranslated = outcomes.filter((outcome) => !(outcome.error instanceof DomainError)).map((outcome) => `${outcome.method}: ${String(outcome.error)}`);
		expect(notTranslated).toEqual([]);
	});
});
