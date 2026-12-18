// Uso: corepack pnpm legal:sync
import { closeDb } from '../config/dbConfig.js';
import { syncLegalLayers } from '../service/legalSyncService.js';

const result = await syncLegalLayers();
await closeDb();
process.exit(result.failed.length > 0 ? 1 : 0);
