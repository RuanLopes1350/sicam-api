import { closeDb } from '../config/dbConfig.js';
import { logger } from '../config/loggerConfig.js';
import { runSeed } from './seedOperators.js';

// Ponto de partida do comando corepack pnpm db:seed: só liga o seed ao terminal (conferido no roteiro manual)
runSeed()
	.then(async () => {
		await closeDb();
		logger.info('Seed inicial concluído com sucesso.');
		process.exit(0);
	})
	.catch(async (err) => {
		logger.error({ err }, 'Falha ao executar seed inicial.');
		await closeDb();
		process.exit(1);
	});
