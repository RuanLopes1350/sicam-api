import { importPKCS8, importSPKI, jwtVerify, SignJWT, type KeyLike } from 'jose';
import type { StacProvider } from '../config/db/schema/enums.js';
import { env } from '../config/env.js';
import caseRepository from '../repository/caseRepository.js';
import { isAoiHazy } from '../utils/geo/haze.js';
import { computeAoiSclMetrics, type SclTileInput } from '../utils/geo/sclAnalyzer.js';
import { renderAoiCenteredScenePreview } from '../utils/geo/scenePreviewRenderer.js';
import {
	HttpStacCatalogAdapter,
	type NormalizedStacItem,
	type StacCatalogAdapter,
} from '../utils/geo/stacClient.js';
import { StacCircuitBreaker } from '../utils/helpers/antiSsrfHttp.js';
import { DomainError } from '../utils/helpers/domainError.js';
import { CaseIdParamsSchema, type AoiPolygonGeoJson } from '../utils/validation/caseValidation.js';
import {
	type ProviderWarning,
	type SceneCandidate,
	ScenePreviewQuerySchema,
	SceneSearchBodySchema,
	type TemporalWindow,
} from '../utils/validation/sceneValidation.js';

const MAX_WINDOW_SPAN_DAYS = 180;
const SCL_EVAL_CONCURRENCY = 4;

let previewPrivateKeyPromise: Promise<KeyLike> | null = null;
let previewPublicKeyPromise: Promise<KeyLike> | null = null;

async function getPreviewPrivateKey(): Promise<KeyLike> {
	if (!previewPrivateKeyPromise) {
		previewPrivateKeyPromise = importPKCS8(env.JWT_PRIVATE_KEY_PEM, 'EdDSA');
	}
	return previewPrivateKeyPromise;
}

async function getPreviewPublicKey(): Promise<KeyLike> {
	if (!previewPublicKeyPromise) {
		previewPublicKeyPromise = importSPKI(env.JWT_PUBLIC_KEY_PEM, 'EdDSA');
	}
	return previewPublicKeyPromise;
}

export interface PreviewTokenPayload {
	caseId: string;
	provider: StacProvider;
	collection: string;
	itemId: string;
	itemIds: string[];
}

export async function signScenePreviewToken(
	payload: Omit<PreviewTokenPayload, 'itemIds'> & { itemIds?: string[] },
): Promise<string> {
	const key = await getPreviewPrivateKey();
	const normalizedIds =
		payload.itemIds && payload.itemIds.length > 0 ? payload.itemIds : [payload.itemId];
	return new SignJWT({
		caseId: payload.caseId,
		provider: payload.provider,
		collection: payload.collection,
		itemId: payload.itemId,
		itemIds: normalizedIds,
	})
		.setProtectedHeader({ alg: 'EdDSA', typ: 'SICAM-PREVIEW' })
		.setIssuer(env.JWT_ISSUER)
		.setAudience('sicam-scene-preview')
		.setIssuedAt()
		.setExpirationTime('1h')
		.sign(key);
}

export async function verifyScenePreviewToken(token: string): Promise<PreviewTokenPayload> {
	const key = await getPreviewPublicKey();
	try {
		const { payload } = await jwtVerify(token, key, {
			algorithms: ['EdDSA'],
			issuer: env.JWT_ISSUER,
			audience: 'sicam-scene-preview',
		});

		if (
			typeof payload.caseId !== 'string' ||
			typeof payload.provider !== 'string' ||
			typeof payload.collection !== 'string' ||
			typeof payload.itemId !== 'string'
		) {
			throw new Error('Claims incompletas no token de preview.');
		}

		const rawItemIds = Array.isArray(payload.itemIds)
			? payload.itemIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
			: [];

		return {
			caseId: payload.caseId,
			provider: payload.provider as StacProvider,
			collection: payload.collection,
			itemId: payload.itemId,
			itemIds: rawItemIds.length > 0 ? rawItemIds : [payload.itemId],
		};
	} catch {
		throw new DomainError(
			'ERR_STAC_ITEM_INVALID',
			'Token de pré-visualização de cena inválido ou expirado.',
		);
	}
}

function validateTemporalWindow(window: TemporalWindow, fieldPrefix: 't0Window' | 't1Window'): {
	fromMs: number;
	toMs: number;
} {
	const fromMs = Date.parse(`${window.from}T00:00:00Z`);
	const toMs = Date.parse(`${window.to}T23:59:59Z`);

	if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs > toMs) {
		throw new DomainError(
			'ERR_VALIDATION_FAILED',
			`Janela temporal '${fieldPrefix}' inválida: 'from' deve ser anterior ou igual a 'to'.`,
			{
				invalidParams: [{ field: fieldPrefix, reason: 'INVALID_WINDOW_RANGE' }],
			},
		);
	}

	const spanDays = (toMs - fromMs) / 86_400_000;
	if (spanDays > MAX_WINDOW_SPAN_DAYS) {
		throw new DomainError(
			'ERR_VALIDATION_FAILED',
			`A janela temporal '${fieldPrefix}' excede o limite máximo de ${MAX_WINDOW_SPAN_DAYS} dias.`,
			{
				invalidParams: [
					{
						field: fieldPrefix,
						reason: 'MAX_WINDOW_SPAN_EXCEEDED',
						meta: { maxDays: MAX_WINDOW_SPAN_DAYS, requestedDays: Math.ceil(spanDays) },
					},
				],
			},
		);
	}

	return { fromMs, toMs };
}

// Executa tarefas assíncronas com teto estrito de concorrência (Spec Seção 2.2: 4 leituras paralelas)
async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let cursor = 0;

	async function runLane(): Promise<void> {
		while (true) {
			const index = cursor++;
			if (index >= items.length) return;
			results[index] = await worker(items[index]!);
		}
	}

	const lanes = Array.from({ length: Math.min(concurrency, items.length) }, () => runLane());
	await Promise.all(lanes);
	return results;
}

export type SclEvaluatorFn = (params: {
	aoiGeoJson: AoiPolygonGeoJson;
	utmSrid: number;
	sclTiles: ReadonlyArray<SclTileInput>;
	// Itens da passagem: a medida de fumaça lê a banda azul deles
	items?: ReadonlyArray<NormalizedStacItem>;
	// Não medir a fumaça agora: a resposta vem com `hazy: null`, e quem chamou mede depois, se precisar
	skipHaze?: boolean;
}) => Promise<{ aoiCloudPct: number; aoiCoveragePct: number; hazy?: boolean | null }>;

export type HazeCheckerFn = typeof isAoiHazy;

// Da mais limpa dentro da AOI para a mais nublada; empate pela cobertura e depois pela mais recente
function byCleanliness(a: SceneCandidate, b: SceneCandidate): number {
	if (a.aoiCloudPct !== b.aoiCloudPct) {
		return a.aoiCloudPct - b.aoiCloudPct;
	}
	if (a.aoiCoveragePct !== b.aoiCoveragePct) {
		return b.aoiCoveragePct - a.aoiCoveragePct;
	}
	return b.acquiredAt.localeCompare(a.acquiredAt);
}

// Nuvem e cobertura pela SCL; fumaça pela banda azul, porque a SCL não a enxerga.
// Uma leitura depois da outra, para não dobrar os pedidos simultâneos ao catálogo.
export async function evaluateSceneOverAoi(params: Parameters<SclEvaluatorFn>[0]) {
	const metrics = await computeAoiSclMetrics(params);
	if (params.skipHaze) {
		return { ...metrics, hazy: null };
	}
	const hazy = await isAoiHazy({ aoiGeoJson: params.aoiGeoJson, utmSrid: params.utmSrid, items: params.items! });
	return { ...metrics, hazy };
}

// RF-13: Deduplica reprocessamentos do mesmo tile MGRS e agrupa tiles adjacentes da mesma passagem em mosaico único
export function groupItemsIntoPassCandidates(items: ReadonlyArray<NormalizedStacItem>): Array<{
	candidateKey: string;
	provider: StacProvider;
	collection: string;
	passDateUtc: string;
	tiles: NormalizedStacItem[];
}> {
	const byPassKey = new Map<string, Map<string, NormalizedStacItem>>();

	for (const item of items) {
		const passKey = `${item.provider}:${item.collection}:${item.passDateUtc}`;
		let tileMap = byPassKey.get(passKey);
		if (!tileMap) {
			tileMap = new Map<string, NormalizedStacItem>();
			byPassKey.set(passKey, tileMap);
		}

		const prev = tileMap.get(item.mgrsTile);
		if (!prev) {
			tileMap.set(item.mgrsTile, item);
			continue;
		}

		// Mantém o item com baseline mais recente (evita duplicata _0_L2A vs _1_L2A no mesmo tile MGRS)
		const prevBase = Number.parseFloat(prev.processingBaseline ?? '0');
		const nextBase = Number.parseFloat(item.processingBaseline ?? '0');
		if (nextBase > prevBase || (nextBase === prevBase && item.id > prev.id)) {
			tileMap.set(item.mgrsTile, item);
		}
	}

	const groups: Array<{
		candidateKey: string;
		provider: StacProvider;
		collection: string;
		passDateUtc: string;
		tiles: NormalizedStacItem[];
	}> = [];

	for (const [candidateKey, tileMap] of byPassKey.entries()) {
		const tiles = Array.from(tileMap.values()).sort((a, b) => a.id.localeCompare(b.id));
		// Cada passagem só existe se teve ao menos um tile, então sempre há um primeiro
		const first = tiles[0]!;
		groups.push({
			candidateKey,
			provider: first.provider,
			collection: first.collection,
			passDateUtc: first.passDateUtc,
			tiles,
		});
	}

	// Prioriza pré-avaliação pelas cenas globalmente mais limpas antes de abrir os COGs SCL
	groups.sort((a, b) => {
		const avgA = a.tiles.reduce((acc, t) => acc + t.globalCloudPct, 0) / a.tiles.length;
		const avgB = b.tiles.reduce((acc, t) => acc + t.globalCloudPct, 0) / b.tiles.length;
		return avgA - avgB;
	});

	return groups;
}

export class SceneService {
	private catalogAdapter: StacCatalogAdapter;
	private sclEvaluator: SclEvaluatorFn;
	private hazeChecker: HazeCheckerFn;
	private readonly circuitBreaker: StacCircuitBreaker;

	constructor(deps?: {
		catalogAdapter?: StacCatalogAdapter;
		sclEvaluator?: SclEvaluatorFn;
		hazeChecker?: HazeCheckerFn;
		circuitBreaker?: StacCircuitBreaker;
	}) {
		this.catalogAdapter = deps?.catalogAdapter ?? new HttpStacCatalogAdapter();
		this.sclEvaluator = deps?.sclEvaluator ?? evaluateSceneOverAoi;
		this.hazeChecker = deps?.hazeChecker ?? isAoiHazy;
		this.circuitBreaker = deps?.circuitBreaker ?? new StacCircuitBreaker();
	}

	// Permite substituição limpa de adaptadores em testes de integração sem expor rotas internas
	setAdaptersForTesting(deps: {
		catalogAdapter?: StacCatalogAdapter;
		sclEvaluator?: SclEvaluatorFn;
		hazeChecker?: HazeCheckerFn;
		resetBreaker?: boolean;
	}): void {
		if (deps.catalogAdapter) this.catalogAdapter = deps.catalogAdapter;
		if (deps.sclEvaluator) this.sclEvaluator = deps.sclEvaluator;
		if (deps.hazeChecker) this.hazeChecker = deps.hazeChecker;
		if (deps.resetBreaker) this.circuitBreaker.reset();
	}

	async searchScenes(rawParams: unknown, rawBody: unknown) {
		const { caseId } = CaseIdParamsSchema.parse(rawParams);
		const body = SceneSearchBodySchema.parse(rawBody);

		const t0Range = validateTemporalWindow(body.t0Window, 't0Window');
		const t1Range = validateTemporalWindow(body.t1Window, 't1Window');

		if (t1Range.toMs <= t0Range.fromMs) {
			throw new DomainError(
				'ERR_TEMPORAL_ORDER_INVALID',
				'A janela temporal alvo (t1Window) deve conter datas posteriores ao início da janela base (t0Window).',
				{
					invalidParams: [{ field: 't1Window', reason: 'TEMPORAL_ORDER_INVALID' }],
				},
			);
		}

		const caseEnvelope = await caseRepository.findSpatialEnvelopeById(caseId);
		if (!caseEnvelope) {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Caso de análise não encontrado.');
		}

		const [t0Result, t1Result] = await Promise.all([
			this.searchWindow({
				caseId,
				envelope: caseEnvelope,
				window: body.t0Window,
				providers: body.providers,
				maxGlobalCloudPct: body.maxGlobalCloudPct,
				limit: body.limitPerWindow,
			}),
			this.searchWindow({
				caseId,
				envelope: caseEnvelope,
				window: body.t1Window,
				providers: body.providers,
				maxGlobalCloudPct: body.maxGlobalCloudPct,
				limit: body.limitPerWindow,
			}),
		]);

		if (!t0Result.anyProviderSucceeded && !t1Result.anyProviderSucceeded) {
			throw new DomainError(
				'ERR_UPSTREAM_STAC_UNAVAILABLE',
				'Todos os catálogos STAC consultados estão temporariamente indisponíveis.',
			);
		}

		const t0Candidates = t0Result.candidates;
		const t1Candidates = t1Result.candidates;
		const providerWarnings = new Map<StacProvider, ProviderWarning>();
		for (const w of [...t0Result.providerWarnings, ...t1Result.providerWarnings]) {
			providerWarnings.set(w.provider, w);
		}

		return {
			caseId,
			t0Candidates,
			t1Candidates,
			providerWarnings: Array.from(providerWarnings.values()),
		};
	}

	// Busca, filtra e ranqueia (menor nuvem real na AOI) candidatos de UMA janela temporal.
	// Reutilizada pela busca T0/T1 manual e pela seleção automática por ano das séries multitemporais.
	async searchWindow(params: {
		caseId: string;
		envelope: { aoiGeoJson: AoiPolygonGeoJson; utmSrid: number };
		window: TemporalWindow;
		providers: readonly StacProvider[];
		maxGlobalCloudPct: number;
		limit: number;
		// Só interessa a melhor cena (fora das datas excluídas): a fumaça é medida só até achá-la
		onlyNeedBest?: { excludeDates?: ReadonlySet<string> };
	}): Promise<{
		candidates: SceneCandidate[];
		providerWarnings: ProviderWarning[];
		anyProviderSucceeded: boolean;
		evaluatedGroups: number;
	}> {
		const { caseId, envelope, window, limit } = params;
		const uniqueProviders = Array.from(new Set(params.providers));
		const providerWarnings = new Map<StacProvider, ProviderWarning>();
		let anyProviderSucceeded = false;
		const rawItems: NormalizedStacItem[] = [];

		await Promise.all(
			uniqueProviders.map(async (provider) => {
				try {
					this.circuitBreaker.assertAvailable(provider);
					const items = await this.catalogAdapter.searchItems({
						provider,
						aoiGeoJson: envelope.aoiGeoJson,
						fromDate: window.from,
						toDate: window.to,
						maxGlobalCloudPct: params.maxGlobalCloudPct,
					});
					this.circuitBreaker.recordSuccess(provider);
					anyProviderSucceeded = true;
					rawItems.push(...items);
				} catch (err) {
					this.circuitBreaker.recordFailure(provider);
					providerWarnings.set(provider, {
						provider,
						code: 'PROVIDER_UNAVAILABLE',
						message:
							err instanceof Error
								? err.message
								: `Falha ao consultar o provedor '${provider}'.`,
					});
				}
			}),
		);

		// Limita a leitura das imagens aos candidatos pré-filtrados mais promissores
		const grouped = groupItemsIntoPassCandidates(rawItems);
		const batchSize = limit * 2;
		// Cenas cuja fumaça ainda não foi medida, com os blocos de onde medir
		const unchecked = new Map<SceneCandidate, NormalizedStacItem[]>();

		const evaluateGroup = async (group: (typeof grouped)[number]): Promise<SceneCandidate | null> => {
			try {
				const sclTiles: SclTileInput[] = group.tiles.map((t) => ({
					href: t.sclHref,
					projEpsg: t.projEpsg,
					isInpeBdc: t.provider === 'inpe_bdc',
				}));

				const metrics = await this.sclEvaluator({
					aoiGeoJson: envelope.aoiGeoJson,
					utmSrid: envelope.utmSrid,
					sclTiles,
					items: group.tiles,
					skipHaze: Boolean(params.onlyNeedBest),
				});

				if (metrics.aoiCoveragePct <= 0) {
					return null;
				}

				const primaryTile = group.tiles[0]!;
				const avgGlobalCloud = Number(
					(
						group.tiles.reduce((acc, t) => acc + t.globalCloudPct, 0) / group.tiles.length
					).toFixed(2),
				);

				const previewToken = await signScenePreviewToken({
					caseId,
					provider: group.provider,
					collection: group.collection,
					itemId: primaryTile.id,
					itemIds: group.tiles.map((t) => t.id),
				});

				const candidate = {
					candidateKey: group.candidateKey,
					provider: group.provider,
					collection: group.collection,
					itemIds: group.tiles.map((t) => t.id),
					isMultiTile: group.tiles.length > 1,
					acquiredAt: primaryTile.acquiredAt,
					globalCloudPct: avgGlobalCloud,
					aoiCloudPct: metrics.aoiCloudPct,
					aoiCoveragePct: metrics.aoiCoveragePct,
					hazy: metrics.hazy ?? false,
					processingBaseline: primaryTile.processingBaseline,
					boaOffsetApplied: group.tiles.some((t) => t.boaOffsetApplied),
					previewUrl: `/api/v1/cases/${caseId}/scenes/preview?token=${encodeURIComponent(previewToken)}`,
				};
				if (metrics.hazy === null) {
					unchecked.set(candidate, group.tiles);
				}
				return candidate;
			} catch {
				// Se a leitura HTTP Range de uma cena específica falhar, descarta apenas aquela cena candidata
				return null;
			}
		};

		// Se todas as cenas avaliadas têm fumaça, segue para as próximas: a limpa pode estar mais adiante
		const validCandidates: SceneCandidate[] = [];
		let evaluatedGroups = 0;
		do {
			const batch = grouped.slice(evaluatedGroups, evaluatedGroups + batchSize);
			evaluatedGroups += batch.length;
			const evaluated = await mapWithConcurrency(batch, SCL_EVAL_CONCURRENCY, evaluateGroup);
			validCandidates.push(...evaluated.filter((c): c is SceneCandidate => c !== null));
			if (params.onlyNeedBest) {
				await this.checkHazeUntilUsable(validCandidates, unchecked, envelope, params.onlyNeedBest.excludeDates);
			}
		} while (evaluatedGroups < grouped.length && validCandidates.length > 0 && validCandidates.every((c) => c.hazy));

		// RF-12: Ordena da cena mais limpa dentro da AOI para a mais nublada; as com fumaça vão para o fim
		validCandidates.sort((a, b) => Number(a.hazy) - Number(b.hazy) || byCleanliness(a, b));

		return {
			candidates: validCandidates.slice(0, limit),
			providerWarnings: Array.from(providerWarnings.values()),
			anyProviderSucceeded,
			evaluatedGroups,
		};
	}

	// Mede a fumaça da cena mais limpa para a mais nublada, algumas de cada vez, e para quando aparece uma sem fumaça
	// que possa ser usada: as seguintes não mudam a escolha, e cada medida é mais uma leitura no catálogo
	private async checkHazeUntilUsable(
		candidates: SceneCandidate[],
		unchecked: Map<SceneCandidate, NormalizedStacItem[]>,
		envelope: { aoiGeoJson: AoiPolygonGeoJson; utmSrid: number },
		excludeDates?: ReadonlySet<string>,
	): Promise<void> {
		const ordered = [...candidates].sort(byCleanliness);
		for (let start = 0; start < ordered.length; start += SCL_EVAL_CONCURRENCY) {
			const group = ordered.slice(start, start + SCL_EVAL_CONCURRENCY);
			await Promise.all(
				group.map(async (candidate) => {
					const items = unchecked.get(candidate);
					if (!items) {
						return;
					}
					unchecked.delete(candidate);
					try {
						candidate.hazy = await this.hazeChecker({ aoiGeoJson: envelope.aoiGeoJson, utmSrid: envelope.utmSrid, items });
					} catch {
						// Cena que não dá para ler sai da lista, como quando a medida é feita junto com a da nuvem
						candidates.splice(candidates.indexOf(candidate), 1);
					}
				}),
			);
			const usable = (c: SceneCandidate) => candidates.includes(c) && !c.hazy && !excludeDates?.has(c.acquiredAt.slice(0, 10));
			if (group.some(usable)) {
				return;
			}
		}
	}

	async getScenePreview(rawParams: unknown, rawQuery: unknown): Promise<{
		contentType: string;
		buffer: Buffer;
	}> {
		const { caseId } = CaseIdParamsSchema.parse(rawParams);
		const { token } = ScenePreviewQuerySchema.parse(rawQuery);

		const claims = await verifyScenePreviewToken(token);
		if (claims.caseId !== caseId) {
			throw new DomainError(
				'ERR_STAC_ITEM_INVALID',
				'O token de pré-visualização não pertence ao caso informado.',
			);
		}

		const [caseEnvelope, items] = await Promise.all([
			caseRepository.findSpatialEnvelopeById(caseId),
			Promise.all(
				claims.itemIds.map((itemId) =>
					this.catalogAdapter.getItem({
						provider: claims.provider,
						collection: claims.collection,
						itemId,
					}),
				),
			),
		]);

		if (caseEnvelope && items.length > 0) {
			try {
				const centered = await renderAoiCenteredScenePreview({
					aoiGeoJson: caseEnvelope.aoiGeoJson,
					utmSrid: caseEnvelope.utmSrid,
					provider: claims.provider,
					items: items.map((it) => it.raw),
				});
				if (centered) {
					return centered;
				}
			} catch {
				// Fallback para thumbnail bruto do catálogo caso o recorte COG falhe ou não possua assets ópticos
			}
		}

		const fallbackItem = items.find((it) => Boolean(it.thumbnailHref));
		if (!fallbackItem?.thumbnailHref) {
			throw new DomainError(
				'ERR_RESOURCE_NOT_FOUND',
				'Miniatura de pré-visualização indisponível para o item satelital selecionado.',
			);
		}

		return this.catalogAdapter.fetchAssetBytes(fallbackItem.thumbnailHref);
	}
}

export default new SceneService();
