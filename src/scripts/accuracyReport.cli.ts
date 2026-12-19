// Uso: corepack pnpm accuracy:report --dir=caminho/da/pasta [--year-tolerance=1]
// Cada arquivo .json da pasta é um ReferenceCase (ver accuracyMetrics.ts).
// Mostra as métricas do grupo de treino e do grupo de teste separadas.
import { closeDb } from '../config/dbConfig.js';
import { buildAccuracyReport, parseDirArg, parseYearToleranceArg } from './accuracyReport.js';

// Ponto de partida do comando: só liga o relatório ao terminal (conferido no roteiro manual)
const dir = parseDirArg(process.argv.slice(2));
if (!dir) {
	console.error('Informe a pasta: --dir=caminho');
	process.exit(2);
}
console.log(await buildAccuracyReport(dir, { yearTolerance: parseYearToleranceArg(process.argv.slice(2)) }));
await closeDb();
