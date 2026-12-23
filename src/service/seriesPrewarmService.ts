// Aquecimento do cache das imagens de 2 m: assim que a análise da série termina, as imagens do INPE de cada ano são
// baixadas em segundo plano, enquanto a pessoa revisa as marcações. Quando ela pedir o pacote, os recortes já estão
// guardados e a geração não espera o INPE (que dá só 3 conexões e uns 700 KB/s, o gargalo da geração do pacote).
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import { computeLockedCartographicFrame, MIN_SERIES_SCALE_DENOMINATOR } from '../utils/geo/cartography/scaleAndLayout.js';
import { prefetchCbersImages } from './seriesHighResImages.js';
import { loadSeriesData } from './seriesPackage/loadSeriesData.js';
import { computeSceneFrame } from './seriesPackage/sceneImages.js';
import { unionBbox } from './seriesPackage/sharpImages.js';
import { sceneDateOfYear } from './seriesPackageFormat.js';

// O recorte pedido ao INPE não depende da ampliação (só do enquadramento), então qualquer valor serve aqui
const PREWARM_UPSCALE = 2;

export interface PrewarmDependencies {
	loadData: typeof loadSeriesData;
	prefetch: typeof prefetchCbersImages;
}

const DEFAULT_DEPENDENCIES: PrewarmDependencies = { loadData: loadSeriesData, prefetch: prefetchCbersImages };

// Pede ao INPE o mesmo recorte que o pacote pedirá (mesma moldura, mesma data de cena por ano). Devolve quantos anos
// tinham imagem. Só vale para o foco no lote, o padrão; no modo "contexto" a moldura é outra e o pacote baixa na hora.
export async function prewarmSeriesHighResolution(
	seriesId: string,
	deps: PrewarmDependencies = DEFAULT_DEPENDENCIES,
): Promise<number> {
	const data = await deps.loadData(seriesId, async () => {});
	const { first, years, epochs } = data;
	const { frame } = await computeSceneFrame(data, { upscale: PREWARM_UPSCALE, focus: 'aoi' });
	const locked = computeLockedCartographicFrame(first.aoiBoundsUtm, 'A4', MIN_SERIES_SCALE_DENOMINATOR);
	return deps.prefetch({
		years,
		dateOfYear: (year) => sceneDateOfYear(epochs, year),
		utmSrid: first.utmSrid,
		aoiRings: first.aoiGeoJson.coordinates as Array<Array<[number, number]>>,
		fetchBboxUtm: unionBbox(frame.bboxUtm, locked.mapBboxUtm),
	});
}

// Séries aguardando ou em aquecimento, e a fila: um aquecimento por vez no processo, para várias séries não disputarem as
// 3 conexões do INPE entre si (e com a geração de pacotes de outras pessoas)
const scheduled = new Set<string>();
let queueTail: Promise<void> = Promise.resolve();

// Agenda o aquecimento de uma série. Nunca falha para quem chama: se der erro, só registra, e o pacote baixa as imagens
// na hora, como sempre fez. Desligado nos testes e quando a imagem de 2 m está desligada.
export function scheduleSeriesPrewarm(
	seriesId: string,
	options: { enabled?: boolean; run?: (seriesId: string) => Promise<number> } = {},
): Promise<void> {
	const enabled = options.enabled ?? (env.NODE_ENV !== 'test' && env.ENABLE_CBERS_IMAGERY);
	if (!enabled || scheduled.has(seriesId)) {
		return Promise.resolve();
	}
	const run = options.run ?? ((id: string) => prewarmSeriesHighResolution(id));
	scheduled.add(seriesId);
	const job = queueTail.then(async () => {
		const startedAt = Date.now();
		try {
			const found = await run(seriesId);
			logger.info({ seriesId, anosComImagem: found, ms: Date.now() - startedAt }, 'Aquecimento do cache das imagens de 2 m concluído.');
		} catch (error) {
			logger.warn({ err: error, seriesId }, 'Aquecimento do cache das imagens de 2 m falhou; o pacote baixa as imagens na hora.');
		} finally {
			scheduled.delete(seriesId);
		}
	});
	queueTail = job;
	return job;
}
