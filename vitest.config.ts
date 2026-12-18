import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		environment: 'node',
		globals: false,
		include: ['tests/**/*.test.ts'],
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
