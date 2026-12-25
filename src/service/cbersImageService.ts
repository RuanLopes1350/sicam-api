// Escolhe e baixa a imagem CBERS-4A usada como fundo de mapa. Os recortes ficam guardados no armazenamento
// privado para não baixar de novo. Falha de rede é tentada de novo e, se persistir, a exportação falha: uma
// falha passageira nunca pode virar, em silêncio, uma imagem borrada na carta.
import sharp from 'sharp';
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
import { estimateLotCloudPct } from '../utils/geo/cbersLotCloud.js';
import { readCbersL4Frame } from '../utils/geo/cbersL4Client.js';
import { projectCoords } from '../utils/geo/projRegistry.js';
import type { SafeFetchOptions } from '../utils/helpers/antiSsrfHttp.js';
import { DomainError } from '../utils/helpers/domainError.js';

// Abaixo disso a cena deixa um pedaço visível do mapa sem imagem
const MIN_VALID_PCT = 99;
// Acima disso a cena é descartada por nuvem (estimativa; o analista ainda confere a miniatura)
const MAX_CLOUD_PCT = 12;
// Com mais que este percentual do lote com cara de nuvem, há dúvida e o analista decide
const LOT_DOUBT_PCT = 3;
// A coleção fusionada pronta começa em 2023; de 2020 a 2022 só há as bandas separadas, que o SICAM funde
const FUSED_FIRST_DATE = '2023-01-01';
const L4_FIRST_DATE = '2020-01-01';
// Procura cenas até este número de dias antes e depois da data da cena do ano (pode cruzar o ano)
const SEARCH_WINDOW_DAYS = 150;
// Tentativas de cada busca ou leitura antes de desistir, e espera entre elas (multiplicada pela tentativa)
const READ_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1500;
// Muda quando o método de fusão muda, para recortes fundidos antes não serem reaproveitados do cache
const FUSION_CACHE_VERSION = 'fusao2';
// Mesma ideia para a imagem pronta do INPE: recortes guardados antes do ajuste de contraste não são reaproveitados
const READY_CACHE_VERSION = 'contraste1';
// Cenas testadas até achar uma que cubra a moldura
const MAX_ATTEMPTS = 6;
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
	// Tão apagada que não mostra o lote: a escolha automática passa para a próxima
	lowContrast?: boolean;
	// Veio sem a pancromática porque não cobre a moldura
	colorOnly?: boolean;
	// Preenchidos na escolha automática quando há dúvida de nuvem sobre o lote e ninguém decidiu ainda
	needsReview?: boolean;
	lotCloudPct?: number;
}

// O que o analista já respondeu sobre as cenas em dúvida (identificadores das cenas)
export interface SceneDecisions {
	approved: ReadonlySet<string>;
	rejected: ReadonlySet<string>;
}

export const NO_SCENE_DECISIONS: SceneDecisions = { approved: new Set(), rejected: new Set() };

// Respostas guardadas do analista, no formato que a busca de imagem usa
export function sceneDecisionsOf(reviews: ReadonlyArray<{ sceneId: string; decision: string | null }>): SceneDecisions {
	const decided = (decision: 'approved' | 'rejected') => new Set(reviews.filter((row) => row.decision === decision).map((row) => row.sceneId));
	return { approved: decided('approved'), rejected: decided('rejected') };
}

// 'auto' escolhe pela data; 'sentinel' não usa CBERS; qualquer outro valor é o identificador de uma cena
export type MainImageChoice = string;

// Anéis do lote em longitude e latitude (SIRGAS 2000): o primeiro é o contorno e os demais são buracos
export type LotRings = ReadonlyArray<ReadonlyArray<[number, number]>>;

// Percentual do lote com cara de nuvem na imagem
async function lotCloudPct(image: CbersImage, utmSrid: number, lotRings: LotRings): Promise<number> {
	const rgb = await sharp(image.png).removeAlpha().raw().toBuffer();
	const rings = lotRings.map((ring) => ring.map(([lon, lat]) => projectCoords('EPSG:4674', `EPSG:${utmSrid}`, lon, lat)));
	return estimateLotCloudPct({ rgb, widthPx: image.widthPx, heightPx: image.heightPx, bboxUtm: image.bboxUtm, rings });
}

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

// Coleções do INPE com imagem de 2 m na janela de datas: a pronta (2023 em diante) e a de bandas separadas (2020 em diante)
export function collectionsForWindow(toDate: string): string[] {
	const collections: string[] = [];
	if (toDate >= FUSED_FIRST_DATE) {
		collections.push(CBERS_COLLECTION);
	}
	if (toDate >= L4_FIRST_DATE) {
		collections.push(CBERS_L4_COLLECTION);
	}
	return collections;
}

function daysBetween(a: string, b: string): number {
	return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

function shiftDays(date: string, days: number): string {
	return new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);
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

	// Espera entre tentativas; nos testes vem do servidor simulado, para não atrasar a suíte
	private retryDelayMs(): number {
		return this.testFetchOptions ? (this.testFetchOptions.baseBackoffMs ?? 0) : RETRY_DELAY_MS;
	}

	// Falha passageira (rede, limite de requisições do INPE) é tentada de novo antes de valer como falha
	private async withRetries<T>(task: () => Promise<T>): Promise<T> {
		for (let attempt = 1; ; attempt++) {
			try {
				return await task();
			} catch (error) {
				if (attempt >= READ_ATTEMPTS) {
					throw error;
				}
				await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs() * attempt));
			}
		}
	}

	// Cenas das duas coleções num intervalo ao redor da data alvo, da mais próxima para a mais distante.
	// Se a mesma data existe nas duas, vale a pronta (do INPE) e não a fundida pelo SICAM.
	private async listScenes(request: CbersFrameRequest, targetDate: string): Promise<CbersScene[]> {
		const crs = `EPSG:${request.utmSrid}`;
		const [west, south] = projectCoords(crs, 'EPSG:4674', request.bboxUtm[0], request.bboxUtm[1]);
		const [east, north] = projectCoords(crs, 'EPSG:4674', request.bboxUtm[2], request.bboxUtm[3]);
		const fromDate = shiftDays(targetDate, -SEARCH_WINDOW_DAYS);
		const toDate = shiftDays(targetDate, SEARCH_WINDOW_DAYS);

		const found: CbersScene[] = [];
		for (const collection of collectionsForWindow(toDate)) {
			const scenes = await this.withRetries(() =>
				searchCbersScenes({ bbox: [west, south, east, north], fromDate, toDate, collection, safeFetchOptions: this.testFetchOptions }),
			);
			found.push(...scenes);
		}
		const readyDates = new Set(found.filter((scene) => !scene.l4Bands).map((scene) => scene.acquiredAt));
		const unique = found.filter((scene) => !scene.l4Bands || !readyDates.has(scene.acquiredAt));
		return unique.sort((a, b) => daysBetween(a.acquiredAt, targetDate) - daysBetween(b.acquiredAt, targetDate));
	}

	// Cenas da coleção L4 precisam de fusão; as demais já vêm coloridas
	private readFrame(scene: CbersScene, request: CbersFrameRequest, minValidPct: number): Promise<CbersFrame> {
		return scene.l4Bands
			? readCbersL4Frame(scene, request, { maxCloudPct: MAX_CLOUD_PCT, minValidPct, safeFetchOptions: this.testFetchOptions })
			: readCbersFrame(scene, request, this.testFetchOptions);
	}

	// Recortes em leitura agora, por chave do cache. Se a geração do pacote pede um recorte que o download em segundo plano
	// (aquecimento) ainda está baixando, os dois esperam o mesmo download em vez de gastarem as conexões do INPE duas vezes.
	private readonly inFlight = new Map<string, Promise<CbersImage>>();

	// `minValidPct` acima de zero avisa que uma cena que não cubra isso vai ser descartada: ela pode vir incompleta
	private readWithCache(scene: CbersScene, request: CbersFrameRequest, minValidPct = 0): Promise<CbersImage> {
		const bbox = request.bboxUtm.map((value) => Math.round(value)).join('_');
		const sceneKey = `${scene.l4Bands ? FUSION_CACHE_VERSION : READY_CACHE_VERSION}_${scene.id}`;
		const key = `cbers-cache/${sceneKey}_${request.utmSrid}_${bbox}_${request.widthPx}x${request.heightPx}.json`;
		const running = this.inFlight.get(key);
		if (running) {
			// Quem precisa da imagem inteira não aceita a incompleta que outra leitura buscou
			return running.then((image) => (image.colorOnly && !minValidPct ? this.readWithCache(scene, request) : image));
		}
		const started = this.loadFrameCached(scene, request, key, minValidPct).finally(() => this.inFlight.delete(key));
		this.inFlight.set(key, started);
		return started;
	}

	private async loadFrameCached(scene: CbersScene, request: CbersFrameRequest, key: string, minValidPct: number): Promise<CbersImage> {
		const common = {
			sceneId: scene.id,
			acquiredAt: scene.acquiredAt,
			fusedBySicam: Boolean(scene.l4Bands),
			widthPx: request.widthPx,
			heightPx: request.heightPx,
			bboxUtm: request.bboxUtm,
		};

		const readStart = Date.now();
		try {
			const stored = await storageRepository.getPrivateObjectBytes(key);
			const cached = JSON.parse(stored.buffer.toString('utf8')) as Omit<CbersFrame, 'png'> & { png: string };
			// Imagem guardada sem a pancromática só serve para quem vai descartá-la pela cobertura
			if (!cached.colorOnly || minValidPct) {
				// Recortes guardados antes da estimativa de nuvem valem como sem nuvem
				logger.info({ sceneId: scene.id, ms: Date.now() - readStart, cache: 'acerto' }, 'Recorte CBERS lido do cache.');
				const { validPct, cloudPct = 0, lowContrast = false, colorOnly } = cached;
				return { ...common, validPct, cloudPct, lowContrast, colorOnly, png: Buffer.from(cached.png, 'base64') };
			}
		} catch {
			// ainda não está guardado
		}

		const frame = await this.readFrame(scene, request, minValidPct);
		logger.info({ sceneId: scene.id, ms: Date.now() - readStart, cache: 'erro', fusionada: Boolean(scene.l4Bands) }, 'Recorte CBERS baixado do INPE.');
		try {
			await storageRepository.putPrivateObject({
				key,
				body: Buffer.from(
					JSON.stringify({ ...frame, png: frame.png.toString('base64') }),
				),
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
		// Com o lote, a escolha automática mede a nuvem sobre ele e marca a cena em dúvida
		lotRings?: LotRings;
		decisions?: SceneDecisions;
	}): Promise<CbersImage | null> {
		if (!this.isEnabled() || params.choice === 'sentinel') {
			return null;
		}
		const scenes = await this.listScenes(params.request, params.targetDate);
		if (params.choice !== 'auto') {
			const chosen = scenes.find((scene) => scene.id === params.choice);
			return chosen ? await this.withRetries(() => this.readWithCache(chosen, params.request)) : null;
		}

		// Cena que falha na leitura não encerra a busca: passa-se à próxima. Mas se nenhuma imagem limpa foi achada
		// e alguma leitura falhou, não dá para afirmar que não há imagem: a falha sobe, em vez de virar imagem borrada.
		// A nuvem sobre o lote nunca descarta sozinha: a cena em dúvida vai para o analista. Se ele recusou alguma,
		// procura-se primeiro a próxima sem dúvida; só sem nenhuma é que outra em dúvida é perguntada.
		const { approved, rejected } = params.decisions ?? NO_SCENE_DECISIONS;
		const hasRejection = scenes.some((scene) => rejected.has(scene.id));
		let failures = 0;
		let doubtful: CbersImage | null = null;
		for (const scene of scenes.filter((item) => !rejected.has(item.id)).slice(0, MAX_ATTEMPTS)) {
			let image: CbersImage;
			try {
				image = await this.withRetries(() => this.readWithCache(scene, params.request, MIN_VALID_PCT));
			} catch (error) {
				failures++;
				logger.warn({ err: error, sceneId: scene.id }, 'Imagem CBERS não pôde ser lida.');
				continue;
			}
			if (image.validPct < MIN_VALID_PCT || image.cloudPct > MAX_CLOUD_PCT || image.lowContrast) {
				continue;
			}
			if (!params.lotRings || approved.has(image.sceneId)) {
				return image;
			}
			const lotPct = await lotCloudPct(image, params.request.utmSrid, params.lotRings);
			if (lotPct <= LOT_DOUBT_PCT) {
				return image;
			}
			logger.info({ sceneId: image.sceneId, nuvemNoLote: Number(lotPct.toFixed(1)) }, 'Cena CBERS em dúvida de nuvem sobre o lote.');
			doubtful ??= { ...image, needsReview: true, lotCloudPct: lotPct };
			if (!hasRejection) {
				break;
			}
		}
		if (doubtful) {
			return doubtful;
		}
		if (failures > 0) {
			throw new DomainError(
				'ERR_UPSTREAM_STAC_UNAVAILABLE',
				`Não foi possível baixar ${failures} imagem(ns) de 2 m do INPE. Tente emitir de novo daqui a pouco.`,
			);
		}
		return null;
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
