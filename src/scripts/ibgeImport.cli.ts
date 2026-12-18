import { expandUfArg, importUfs, parseUfArg } from './ibgeImport.js';

// Ponto de partida do comando corepack pnpm ibge:import: só liga a importação ao terminal (conferido no roteiro manual)
const failed = await importUfs(expandUfArg(parseUfArg(process.argv.slice(2))));
process.exit(failed.length > 0 ? 1 : 0);
