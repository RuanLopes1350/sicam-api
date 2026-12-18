// Escolhe e baixa a imagem CBERS-4A usada como fundo de mapa. Os recortes ficam guardados no armazenamento
// privado para não baixar de novo. Falha de rede nunca derruba a exportação: sem CBERS, usa-se outra imagem.
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import { storageRepository } from '../repository/storageRepository.js';
import {
	CBERS_COLLECTION,
	CBERS_L4_COLLECTION,
	CBERS_PIXEL_M,
	type CbersFrame,
	type CbersFrameRequest,
	type CbersScene,
	readCbersFrame,
	searchCbersScenes,
} from '../utils/geo/cbersClient.js';
import { readCbersL4Frame } from '../utils/geo/cbersL4Client.js';
import { projectCoords } from '../utils/geo/projRegistry.js';
import type { SafeFetchOptions } from '../utils/helpers/antiSsrfHttp.js';

// Abaixo disso a cena deixa um pedaço visível do mapa sem imagem
const MIN_VALID_PCT = 99;
// Acima disso a cena é descartada por nuvem (estimativa; o analista ainda confere a miniatura)
const MAX_CLOUD_PCT = 12;
// A coleção fusionada pronta começa em 2023; de 2020 a 2022 só há as bandas separadas, que o SICAM funde
const FUSED_FIRST_YEAR = 2023;
const L4_FIRST_YEAR = 2020;
// Muda quando o método de fusão muda, para recortes fundidos antes não serem reaproveitados do cache
const FUSION_CACHE_VERSION = 'fusao2';
// Cenas testadas até achar uma que cubra a moldura
const MAX_ATTEMPTS = 4;
const MAX_OPTIONS = 6;
const MAX_SIDE_PX = 2048;
const MIN_SIDE_PX = 64;

export interface CbersImage {
	sceneId: string;
	acquiredAt: string;
	png: Buffer;
	validPct: number;
	// Estimativa do percentual da moldura com cara de nuvem
	cloudPct: number;
	// Verdadeiro quando o SICAM fez a fusão da pancromática com as cores (coleção L4)
	fusedBySicam: boolean;
	widthPx: number;
	heightPx: number;
	bboxUtm: [number, number, number, number];
}

// 'auto' escolhe pela data; 'sentinel' não usa CBERS; qualquer outro valor é o identificador de uma cena
export type MainImageChoice = string;

// Tamanho em pixels do recorte: a resolução nativa de 2 m, limitada para não gerar imagens enormes
export function buildCbersFrameRequest(
	utmSrid: number,
	bboxUtm: [number, number, number, number],
	maxSidePx: number = MAX_SIDE_PX,
): CbersFrameRequest {
	const widthM = bboxUtm[2] - bboxUtm[0];
	const heightM = bboxUtm[3] - bboxUtm[1];
	const longSideM = Math.max(widthM, heightM);
	const pixelM = Math.max(CBERS_PIXEL_M, longSideM / maxSidePx);

	return {
		utmSrid,
		bboxUtm,
		widthPx: Math.max(MIN_SIDE_PX, Math.round(widthM / pixelM)),
		heightPx: Math.max(MIN_SIDE_PX, Math.round(heightM / pixelM)),
	};
}

// Coleção do INPE que tem imagem de 2 m para o ano; null antes de 2020
export function collectionForYear(year: number): string | null {
	if (year >= FUSED_FIRST_YEAR) {
		return CBERS_COLLECTION;
	}
	return year >= L4_FIRST_YEAR ? CBERS_L4_COLLECTION : null;
}

function daysBetween(a: string, b: string): number {
	return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

export class CbersImageService {
	private testFetchOptions: SafeFetchOptions | undefined;

	// Nos testes o serviço fica desligado até receber um servidor simulado
	setFetchForTesting(options: SafeFetchOptions | null): void {
		this.testFetchOptions = options ?? undefined;
	}

	isEnabled(): boolean {
		return env.ENABLE_CBERS_IMAGERY && (env.NODE_ENV !== 'test' || this.testFetchOptions !== undefined);
	}

	// Cenas do mesmo ano da data alvo, da mais próxima para a mais distante
	private async listScenes(request: CbersFrameRequest, targetDate: string): Promise<CbersScene[]> {
		const crs = `EPSG:${request.utmSrid}`;
		const [west, south] = projectCoords(crs, 'EPSG:4674', request.bboxUtm[0], request.bboxUtm[1]);
		const [east, north] = projectCoords(crs, 'EPSG:4674', request.bboxUtm[2], request.bboxUtm[3]);
		const year = targetDate.slice(0, 4);
		const collection = collectionForYear(Number(year));
		if (!collection) {
			return [];
		}

		const scenes = await searchCbersScenes({
			bbox: [west, south, east, north],
			fromDate: `${year}-01-01`,
			toDate: `${year}-12-31`,
			collection,
			safeFetchOptions: this.testFetchOptions,
		});
		return scenes.sort((a, b) => daysBetween(a.acquiredAt, targetDate) - daysBetween(b.acquiredAt, targetDate));
	}

	// Cenas da coleção L4 precisam de fusão; as demais já vêm coloridas
	private readFrame(scene: CbersScene, request: CbersFrameRequest): Promise<CbersFrame> {
		return scene.l4Bands
			? readCbersL4Frame(scene, request, { maxCloudPct: MAX_CLOUD_PCT, safeFetchOptions: this.testFetchOptions })
			: readCbersFrame(scene, request, this.testFetchOptions);
	}

	private async readWithCache(scene: CbersScene, request: CbersFrameRequest): Promise<CbersImage> {
		const bbox = request.bboxUtm.map((value) => Math.round(value)).join('_');
		const sceneKey = scene.l4Bands ? `${FUSION_CACHE_VERSION}_${scene.id}` : scene.id;
		const key = `cbers-cache/${sceneKey}_${request.utmSrid}_${bbox}_${request.widthPx}x${request.heightPx}.json`;
		const common = {
			sceneId: scene.id,
			acquiredAt: scene.acquiredAt,
			fusedBySicam: Boolean(scene.l4Bands),
			widthPx: request.widthPx,
			heightPx: request.heightPx,
			bboxUtm: request.bboxUtm,
		};

		try {
			const stored = await storageRepository.getPrivateObjectBytes(key);
			const cached = JSON.parse(stored.buffer.toString('utf8')) as { validPct: number; cloudPct?: number; png: string };
			// Recortes guardados antes da estimativa de nuvem valem como sem nuvem
			return { ...common, validPct: cached.validPct, cloudPct: cached.cloudPct ?? 0, png: Buffer.from(cached.png, 'base64') };
		} catch {
			// ainda não está guardado
		}

		const frame = await this.readFrame(scene, request);
		try {
			await storageRepository.putPrivateObject({
				key,
				body: Buffer.from(JSON.stringify({ validPct: frame.validPct, cloudPct: frame.cloudPct, png: frame.png.toString('base64') })),
				contentType: 'application/json',
				metadata: { artifact: 'cbers-crop-cache' },
			});
		} catch (error) {
			logger.warn({ err: error }, 'Recorte CBERS não pôde ser guardado.');
		}
		return { ...common, ...frame };
	}

	async findImage(params: {
		choice: MainImageChoice;
		request: CbersFrameRequest;
		targetDate: string;
	}): Promise<CbersImage | null> {
		if (!this.isEnabled() || params.choice === 'sentinel') {
			return null;
		}
		try {
			const scenes = await this.listScenes(params.request, params.targetDate);
			if (params.choice !== 'auto') {
				const chosen = scenes.find((scene) => scene.id === params.choice);
				return chosen ? await this.readWithCache(chosen, params.request) : null;
			}
			for (const scene of scenes.slice(0, MAX_ATTEMPTS)) {
				const image = await this.readWithCache(scene, params.request);
				if (image.validPct >= MIN_VALID_PCT && image.cloudPct <= MAX_CLOUD_PCT) {
					return image;
				}
			}
			return null;
		} catch (error) {
			logger.warn({ err: error }, 'Imagem CBERS indisponível.');
			return null;
		}
	}

	// Miniaturas do próprio lote, para o analista ver se há nuvem (o catálogo não informa)
	async listOptions(params: { request: CbersFrameRequest; targetDate: string }): Promise<CbersImage[]> {
		if (!this.isEnabled()) {
			return [];
		}
		const scenes = await this.listScenes(params.request, params.targetDate);
		const images: CbersImage[] = [];
		for (const scene of scenes.slice(0, MAX_OPTIONS)) {
			try {
				const image = await this.readWithCache(scene, params.request);
				if (image.validPct > 0) {
					images.push(image);
				}
			} catch (error) {
				logger.warn({ err: error, sceneId: scene.id }, 'Miniatura CBERS indisponível.');
			}
		}
		return images;
	}
}

export default new CbersImageService();
