import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../config/loggerConfig.js';
import territoryService from '../service/territoryService.js';

function parseUfArg(argv: string[]): string {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) continue;
		if (arg.startsWith('--uf=')) {
			return arg.slice('--uf='.length);
		}
		if (arg === '--uf' && argv[i + 1]) {
			return argv[i + 1] ?? 'RO';
		}
	}
	return 'RO';
}

export const ALL_BRAZILIAN_UFS = [
	'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
	'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
] as const;

// Aceita --uf=RO, --uf=RO,AC,MT ou --uf=ALL (as 27 UFs)
export function expandUfArg(raw: string): string[] {
	const trimmed = raw.trim().toUpperCase();
	if (trimmed === 'ALL') {
		return [...ALL_BRAZILIAN_UFS];
	}
	return trimmed
		.split(',')
		.map((u) => u.trim())
		.filter((u) => u.length > 0);
}

const isDirectRun =
	process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
	const ufs = expandUfArg(parseUfArg(process.argv.slice(2)));
	(async () => {
		const failed: string[] = [];
		for (const uf of ufs) {
			try {
				await territoryService.importIbgeStateFromApi(uf);
			} catch (err) {
				failed.push(uf);
				logger.error({ err, uf }, 'Falha ao importar malha territorial do IBGE.');
			}
		}
		if (failed.length > 0) {
			logger.error({ failed }, 'Importação IBGE concluída com falhas; repita para as UFs listadas.');
			process.exit(1);
		}
		process.exit(0);
	})();
}
