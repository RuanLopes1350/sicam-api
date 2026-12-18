// Banco de dados que falha em qualquer uso. Serve para testar o caminho de erro dos repositórios:
// quase todos recebem o executor por parâmetro e traduzem a falha em DomainError.
import type { DbExecutor } from '../../src/config/dbConfig.js';

export const brokenDb = new Proxy(
	{},
	{
		get() {
			return () => {
				throw new Error('banco de dados fora do ar (simulado)');
			};
		},
	},
) as unknown as DbExecutor;

// Executor que responde sempre o mesmo resultado, para testar como o repositório lê a resposta
export function fixedResultDb(result: unknown): DbExecutor {
	return { execute: async () => result } as unknown as DbExecutor;
}
