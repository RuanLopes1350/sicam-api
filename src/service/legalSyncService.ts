// Atualiza a cópia local das bases legais. Uma camada com problema não impede as outras.
import { logger } from '../config/loggerConfig.js';
import { legalRepository } from '../repository/legalRepository.js';
import type { SafeFetchOptions } from '../utils/helpers/antiSsrfHttp.js';
import { LEGAL_LAYERS } from '../utils/geo/legal/legalLayers.js';
import { fetchLegalLayer } from '../utils/geo/legal/sedamWfsClient.js';

export interface LegalSyncResult {
	imported: Record<string, number>;
	failed: string[];
}

export async function syncLegalLayers(safeFetchOptions: SafeFetchOptions = {}): Promise<LegalSyncResult> {
	const result: LegalSyncResult = { imported: {}, failed: [] };

	for (const layer of LEGAL_LAYERS) {
		try {
			const features = await fetchLegalLayer(layer, safeFetchOptions);
			// Camada vazia costuma ser falha do servidor: mantemos a cópia anterior
			if (features.length === 0) throw new Error('A camada veio vazia.');
			await legalRepository.replaceLayer(layer.key, features, new Date());
			result.imported[layer.key] = features.length;
			logger.info({ layer: layer.key, features: features.length }, 'Base legal atualizada.');
		} catch (err) {
			result.failed.push(layer.key);
			logger.error({ err, layer: layer.key }, 'Falha ao atualizar base legal.');
		}
	}
	return result;
}
