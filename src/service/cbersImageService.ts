// Escolhe e baixa a imagem CBERS-4A usada como fundo de mapa. Os recortes ficam guardados no armazenamento
// privado para não baixar de novo. Falha de rede nunca derruba a exportação: sem CBERS, usa-se outra imagem.
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import { storageRepository } from '../repository/storageRepository.js';
import { type CbersFrameRequest, type CbersScene, CBERS_PIXEL_M, readCbersFrame, searchCbersScenes } from '../utils/geo/cbersClient.js';
import { projectCoords } from '../utils/geo/projRegistry.js';
import type { SafeFetchOptions } from '../utils/helpers/antiSsrfHttp.js';

// Abaixo disso a cena deixa um pedaço visível do mapa sem imagem
const MIN_VALID_PCT = 99;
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

		const scenes = await searchCbersScenes({
			bbox: [west, south, east, north],
			fromDate: `${year}-01-01`,
			toDate: `${year}-12-31`,
			safeFetchOptions: this.testFetchOptions,
		});
		return scenes.sort((a, b) => daysBetween(a.acquiredAt, targetDate) - daysBetween(b.acquiredAt, targetDate));
	}

	private async readWithCache(scene: CbersScene, request: CbersFrameRequest): Promise<CbersImage> {
		const bbox = request.bboxUtm.map((value) => Math.round(value)).join('_');
		const key = `cbers-cache/${scene.id}_${request.utmSrid}_${bbox}_${request.widthPx}x${request.heightPx}.json`;
		const common = {
			sceneId: scene.id,
			acquiredAt: scene.acquiredAt,
			widthPx: request.widthPx,
			heightPx: request.heightPx,
			bboxUtm: request.bboxUtm,
		};

		try {
			const stored = await storageRepository.getPrivateObjectBytes(key);
			const cached = JSON.parse(stored.buffer.toString('utf8')) as { validPct: number; png: string };
			return { ...common, validPct: cached.validPct, png: Buffer.from(cached.png, 'base64') };
		} catch {
			// ainda não está guardado
		}

		const frame = await readCbersFrame(scene, request, this.testFetchOptions);
		try {
			await storageRepository.putPrivateObject({
				key,
				body: Buffer.from(JSON.stringify({ validPct: frame.validPct, png: frame.png.toString('base64') })),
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
				if (image.validPct >= MIN_VALID_PCT) {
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
