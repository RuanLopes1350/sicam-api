import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Os testes de integração usam um banco do Redis só deles (/9). Sem isso, o worker de desenvolvimento ligado
// (pnpm worker:dev) consome os jobs dos testes e causa falhas intermitentes. Uma REDIS_URL passada de fora vale como veio.
function testRedisUrl(): string {
	if (process.env.REDIS_URL) {
		return process.env.REDIS_URL;
	}
	let base = 'redis://localhost:6379';
	try {
		const found = /^REDIS_URL=(.+)$/m.exec(readFileSync('.env', 'utf8'));
		if (found) {
			base = found[1]!.trim();
		}
	} catch {
		// sem .env: vale o endereço padrão
	}
	return `${base.replace(/\/\d+$/, '').replace(/\/$/, '')}/9`;
}

export default defineConfig({
	test: {
		environment: 'node',
		env: { REDIS_URL: testRedisUrl() },
		globals: false,
		include: ['tests/**/*.test.ts'],
		// Apaga, ao final da rodada, o que os testes criaram no banco e no armazenamento de desenvolvimento
		globalSetup: ['tests/globalCleanup.ts'],
		// Várias suítes abrem o Chromium ao mesmo tempo; com a medição de cobertura ligada a máquina fica lenta
		testTimeout: 60_000,
		hookTimeout: 60_000,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'json-summary'],
			include: ['src/**/*.ts'],
			exclude: [
				// Arquivos que só reexportam outros
				'src/utils/geo/core/index.ts',
				'src/utils/geo/cartography/index.ts',
				// Pontos de partida de processos (sobem servidor, fila ou exportam o OpenAPI): conferidos no roteiro de testes manuais
				'src/server.ts',
				'src/worker.ts',
				'src/docs/exportOpenApi.ts',
				// Definição das tabelas: as chaves estrangeiras são funções que só o gerador de migrations executa
				'src/config/db/schema/**',
				// Comandos de terminal: só ligam uma função já testada (seed, migrations, IBGE, acurácia, bases legais)
				'src/seeds/index.ts',
				'src/config/db/migrate.ts',
				'src/scripts/ibgeImport.cli.ts',
				'src/scripts/accuracyReport.cli.ts',
				'src/scripts/legalSync.cli.ts',
				'src/scripts/phase4/**/*.cli.ts',
			],
			// Piso atual da API inteira: só pode subir. A meta do plano é 100%
			thresholds: {
				lines: 100,
				functions: 100,
				statements: 100,
				branches: 100,
			},
		},
	},
});
