import { logger } from '../loggerConfig.js';
import { runMigrations } from './runMigrations.js';

// Ponto de partida do comando corepack pnpm db:migrate (e do container migrator): só liga as migrations ao terminal
runMigrations()
	.then(() => {
		logger.info('Todas as migrations SQL foram sincronizadas.');
		process.exit(0);
	})
	.catch((err) => {
		logger.error({ err }, 'Falha ao aplicar migrations SQL.');
		process.exit(1);
	});
