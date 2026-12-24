import { createHash } from 'node:crypto';
import { withTransaction } from '../config/dbConfig.js';
import type { SeriesEpochStatus } from '../config/db/schema/series.js';
import type { SeriesComparisonMode } from '../config/db/schema/series.js';
import { env } from '../config/env.js';
import { logger } from '../config/loggerConfig.js';
import auditRepository from '../repository/auditRepository.js';
import caseRepository from '../repository/caseRepository.js';
import runEventsRepository from '../repository/runEventsRepository.js';
import type { StoredRunStacMetadata } from '../repository/runRepository.js';
import seriesRepository from '../repository/seriesRepository.js';
import { resolveAndValidateAlgorithmParams } from '../utils/geo/core/ndviClassifier.js';
import { DomainError } from '../utils/helpers/domainError.js';
import type { AuthenticatedUser, RequestClientContext } from '../utils/helpers/requestGuard.js';
import { CaseIdParamsSchema } from '../utils/validation/caseValidation.js';
import {
	buildCreateSeriesBodySchema,
	SeriesIdParamsSchema,
} from '../utils/validation/seriesValidation.js';
import { storageRepository } from '../repository/storageRepository.js';
import type { SeriesPlanSummary } from '../config/db/schema/series.js';
import { buildAnnualSummary } from './annualHistoryPlan.js';
import type { YearMask } from '../utils/geo/core/temporalRule.js';
import { MIN_SERIES_YEAR } from '../utils/validation/seriesValidation.js';
import { anchorFailureNote, historicalAnchorNote, legalAnchorNote } from './anchorNotes.js';
import { type AnchorMeasurer, measureAnchor } from './anchorService.js';
import { LEGAL_ANCHOR_YEAR } from '../utils/geo/core/anchorClassification.js';
import { measureForestCover, type ForestCoverMeasurer } from './forestCoverService.js';
import { clearedAreaPixels, forestInClearedPixels } from '../utils/geo/core/forestCover.js';
import {
	isAnomalousForestDrop,
	type BackToForestDecision,
	decideBackToForest,
	type ForestObservation,
} from './seriesPlanningRules.js';
import runService from './runService.js';
import sceneService from './sceneService.js';

type SeriesRow = NonNullable<Awaited<ReturnType<typeof seriesRepository.findSeriesForPlanning>>>;
type CaseEnvelope = NonNullable<Awaited<ReturnType<typeof caseRepository.findSpatialEnvelopeById>>>;

// Anos com a cena sendo escolhida ao mesmo tempo: é só espera de rede (catálogo e leitura da nuvem), então paralelizar
// encurta o planejamento sem custar CPU. Configurável (SERIES_EPOCH_CONCURRENCY) para servidor pequeno.
const EPOCH_SELECTION_CONCURRENCY = env.SERIES_EPOCH_CONCURRENCY;
// Anos avaliados em paralelo na busca adaptativa (custo extra: no máx. N-1 anos medidos além do necessário)
const ANOMALY_MAX_ALTERNATIVES = 2;
const FOREST_WALK_BATCH = 3;
const EPOCH_CANDIDATE_LIMIT = 5;
const WORKER_CLIENT_IP = '127.0.0.1';

// ---------- Regras puras (testáveis sem rede/banco) ----------

export function seasonWindowForYear(
	year: number,
	season: { start: string; end: string },
	today: Date = new Date(),
): { from: string; to: string } | null {
	const from = `${year}-${season.start}`;
	let to = `${year}-${season.end}`;
	const todayIso = today.toISOString().slice(0, 10);
	if (from > todayIso) {
		return null; // a estação deste ano ainda não começou
	}
	if (to > todayIso) {
		to = todayIso; // estação em curso: só até hoje
	}
	return { from, to };
}

export interface PairEpoch {
	id: string;
	year: number;
}

// Define quais comparações (de -> para) gerar a partir das épocas utilizáveis.
// consecutive: cada ano contra o ano utilizável seguinte (mostra QUANDO a mudança ocorreu)
// to_reference: cada ano anterior contra o ano de referência (a situação atual)
export function buildComparisonPairs(
	selected: readonly PairEpoch[],
	mode: SeriesComparisonMode,
): Array<{ from: PairEpoch; to: PairEpoch }> {
	const sorted = [...selected].sort((a, b) => a.year - b.year);
	if (sorted.length < 2) return [];
	const reference = sorted[sorted.length - 1]!;
	const pairs = new Map<string, { from: PairEpoch; to: PairEpoch }>();
	const add = (from: PairEpoch, to: PairEpoch) => pairs.set(`${from.id}:${to.id}`, { from, to });

	if (mode === 'consecutive' || mode === 'both') {
		for (let i = 0; i < sorted.length - 1; i++) add(sorted[i]!, sorted[i + 1]!);
	}
	if (mode === 'to_reference' || mode === 'both') {
		for (let i = 0; i < sorted.length - 1; i++) add(sorted[i]!, reference);
	}
	return [...pairs.values()];
}

export interface EpochSelectionDecision {
	status: Extract<SeriesEpochStatus, 'selected' | 'unusable'>;
	rejectionReason: string | null;
}

export function decideEpochCandidate(
	candidate: { aoiCloudPct: number; aoiCoveragePct: number; hazy?: boolean },
	limits: { maxAoiCloudPct: number; minAoiCoveragePct: number },
): EpochSelectionDecision {
	if (candidate.aoiCoveragePct < limits.minAoiCoveragePct) {
		return {
			status: 'unusable',
			rejectionReason: `LOW_AOI_COVERAGE: melhor cena cobre ${candidate.aoiCoveragePct}% da AOI (mínimo ${limits.minAoiCoveragePct}%).`,
		};
	}
	if (candidate.hazy) {
		// As cenas com fumaça vêm no fim da lista: se a melhor tem, não sobrou nenhuma sem
		return {
			status: 'unusable',
			rejectionReason: 'SMOKE_OR_HAZE: todas as cenas do período têm fumaça ou névoa sobre a área; o cálculo apontaria desmatamento que não existe.',
		};
	}
	if (candidate.aoiCloudPct > limits.maxAoiCloudPct) {
		return {
			status: 'unusable',
			rejectionReason: `HIGH_AOI_CLOUD: melhor cena tem ${candidate.aoiCloudPct}% de nuvem na AOI (máximo ${limits.maxAoiCloudPct}%).`,
		};
	}
	return { status: 'selected', rejectionReason: null };
}

async function mapWithConcurrency<T>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const lane = async () => {
		while (cursor < items.length) {
			const item = items[cursor++]!;
			await worker(item);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
}

function countValid(mask: Uint8Array): number {
	let n = 0;
	for (let i = 0; i < mask.length; i++) if (mask[i] !== 0) n++;
	return n;
}

const num = (v: string | number | null | undefined): number | null =>
	v === null || v === undefined ? null : Number(v);

// ---------- Service ----------

// Anos que a série vai cobrir, conforme a estratégia pedida
function resolveSeriesYears(
	body: { strategy: string; years?: number[]; referenceYear?: number },
	currentYear: number,
): { years: number[]; referenceYear: number } {
	const referenceYear = body.referenceYear ?? currentYear;

	if (body.strategy === 'back_to_forest') {
		// os anos são decididos durante o planejamento
		return { years: [], referenceYear };
	}
	if (body.strategy === 'annual_history') {
		const years: number[] = [];
		for (let year = MIN_SERIES_YEAR; year <= referenceYear; year++) years.push(year);
		return { years, referenceYear };
	}
	const years = [...body.years!].sort((a, b) => a - b);
	return { years, referenceYear: years[years.length - 1]! };
}

export class SeriesService {
	private forestMeasurer: ForestCoverMeasurer = measureForestCover;
	private anchorMeasurer: AnchorMeasurer = measureAnchor;

	setAnchorMeasurerForTesting(measurer: AnchorMeasurer | null): void {
		this.anchorMeasurer = measurer ?? measureAnchor;
	}

	setForestMeasurerForTesting(measurer: ForestCoverMeasurer | null): void {
		this.forestMeasurer = measurer ?? measureForestCover;
	}

	async createSeries(
		rawParams: unknown,
		rawBody: unknown,
		actor: AuthenticatedUser,
		ctx: RequestClientContext,
	) {
		const { caseId } = CaseIdParamsSchema.parse(rawParams);
		const body = buildCreateSeriesBodySchema().parse(rawBody);

		const { params: algorithmParams, isCustomParams } = resolveAndValidateAlgorithmParams(
			body.presetName,
			body.customParams,
		);

		const caseEnvelope = await caseRepository.findSpatialEnvelopeById(caseId);
		if (!caseEnvelope) {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Caso de análise não encontrado.');
		}

		const currentYear = new Date().getUTCFullYear();
		const { years, referenceYear } = resolveSeriesYears(body, currentYear);

		const created = await withTransaction(async (tx) => {
			await seriesRepository.lockUserAndCase(actor.id, caseId, tx);

			const active = await seriesRepository.countActiveSeriesByUser(actor.id, tx);
			if (active >= env.MAX_ACTIVE_RUNS_PER_USER) {
				throw new DomainError(
					'ERR_CONCURRENT_JOBS_LIMIT',
					`Limite de ${env.MAX_ACTIVE_RUNS_PER_USER} séries simultâneas atingido para este operador.`,
				);
			}

			const seriesNumber = await seriesRepository.getNextSeriesNumber(caseId, tx);
			const series = await seriesRepository.createSeriesWithEpochs(
				{
					caseId,
					seriesNumber,
					referenceYear,
					anchorYears: [...body.anchorYears].sort((a, b) => a - b),
					years,
					seasonStart: body.season.start,
					seasonEnd: body.season.end,
					providers: Array.from(new Set(body.providers)),
					maxGlobalCloudPct: body.maxGlobalCloudPct,
					maxAoiCloudPct: body.maxAoiCloudPct,
					minAoiCoveragePct: body.minAoiCoveragePct,
					comparisonMode: body.comparisonMode,
					presetName: body.presetName,
					isCustomParams,
					algorithmParams,
					engineVersion: env.ENGINE_VERSION,
					createdBy: actor.id,
					strategy: body.strategy,
					yearsBeforeClearing: body.yearsBeforeClearing,
					minGainPct: body.minGainPct,
					minYear: Math.min(body.minYear, referenceYear),
				},
				tx,
			);

			await auditRepository.insert(
				{
					actorUserId: actor.id,
					action: 'series_created',
					entityType: 'analysis_series',
					entityId: series.id,
					ipAddress: ctx.ipAddress,
					userAgent: ctx.userAgent,
					correlationId: ctx.correlationId,
					metadata: {
						caseId,
						seriesNumber,
						years,
						strategy: body.strategy,
						referenceYear,
						comparisonMode: body.comparisonMode,
						presetName: body.presetName,
					},
				},
				tx,
			);
			return series;
		});

		try {
			const jobId = await runEventsRepository.enqueueSeriesPlanningJob({
				seriesId: created.id,
				caseId,
				correlationId: ctx.correlationId,
			});
			await seriesRepository.attachJobId(created.id, jobId);
		} catch (err) {
			await seriesRepository.markFailed(
				created.id,
				'ERR_QUEUE_ENQUEUE_FAILED',
				'Falha ao enfileirar o planejamento da série no Redis/BullMQ.',
			);
			throw err instanceof DomainError
				? err
				: new DomainError(
						'ERR_SERVICE_UNAVAILABLE',
						'Fila de planejamento de séries temporariamente indisponível.',
					);
		}

		return {
			seriesId: created.id,
			caseId: created.caseId,
			seriesNumber: created.seriesNumber,
			status: created.status,
			years: created.years,
			statusUrl: `/api/v1/series/${created.id}`,
		};
	}

	// Escolhe a melhor cena do ano (estação seca) e persiste o resultado na época.
	private async resolveEpochScene(
		series: SeriesRow,
		caseEnvelope: CaseEnvelope,
		epoch: { id: string; year: number },
		// Datas (YYYY-MM-DD) já descartadas: busca uma cena alternativa e só grava se houver uma utilizável
		excludeDates?: ReadonlySet<string>,
	): Promise<boolean> {
		const season = { start: series.seasonStart, end: series.seasonEnd };
		const alternative = excludeDates !== undefined;
		try {
			const window = seasonWindowForYear(epoch.year, season);
			if (!window) {
				if (alternative) return false;
				await seriesRepository.updateEpoch(epoch.id, {
					status: 'no_scene',
					rejectionReason: 'SEASON_NOT_STARTED: a estação seca deste ano ainda não começou.',
				});
				return true;
			}

			const result = await sceneService.searchWindow({
				caseId: series.caseId,
				envelope: caseEnvelope,
				window,
				providers: series.providers,
				maxGlobalCloudPct: Number(series.maxGlobalCloudPct),
				limit: EPOCH_CANDIDATE_LIMIT,
				onlyNeedBest: { excludeDates },
			});

			if (!result.anyProviderSucceeded) {
				if (alternative) return false;
				await seriesRepository.updateEpoch(epoch.id, {
					status: 'error',
					rejectionReason: 'PROVIDERS_UNAVAILABLE: nenhum catálogo STAC respondeu.',
				});
				return true;
			}

			const best = excludeDates
				? result.candidates.find((c) => !excludeDates.has(c.acquiredAt.slice(0, 10)))
				: result.candidates[0];
			if (!best) {
				if (alternative) return false;
				await seriesRepository.updateEpoch(epoch.id, {
					status: 'no_scene',
					candidatesEvaluated: result.evaluatedGroups,
					rejectionReason: `NO_SCENES_IN_WINDOW: nenhuma cena utilizável entre ${window.from} e ${window.to}.`,
				});
				return true;
			}

			const decision = decideEpochCandidate(best, {
				maxAoiCloudPct: Number(series.maxAoiCloudPct),
				minAoiCoveragePct: Number(series.minAoiCoveragePct),
			});
			const common = {
				provider: best.provider,
				collection: best.collection,
				itemIds: best.itemIds,
				acquiredAt: new Date(best.acquiredAt),
				aoiCloudPct: best.aoiCloudPct,
				aoiCoveragePct: best.aoiCoveragePct,
				candidatesEvaluated: result.evaluatedGroups,
			};

			if (decision.status === 'unusable') {
				if (alternative) return false;
				await seriesRepository.updateEpoch(epoch.id, {
					status: 'unusable',
					...common,
					rejectionReason: decision.rejectionReason,
				});
				return true;
			}

			// Revalida a cena escolhida no provedor (Zero Trust) e guarda os metadados STAC completos
			const meta = await runService.verifySceneSelectionOnProvider({
				selection: {
					provider: best.provider,
					collection: best.collection,
					itemIds: best.itemIds,
				},
				field: 't0',
				aoiGeoJson: caseEnvelope.aoiGeoJson,
				aoiBbox: caseEnvelope.bbox,
				utmSrid: caseEnvelope.utmSrid,
			});

			await seriesRepository.updateEpoch(epoch.id, {
				status: 'selected',
				...common,
				aoiCloudPct: meta.aoiCloudPct,
				aoiCoveragePct: meta.aoiCoveragePct,
				sceneMetadata: meta as unknown as Record<string, unknown>,
			});
			return true;
		} catch (err) {
			logger.error({ err, seriesId: series.id, year: epoch.year }, 'Falha ao selecionar cena da época.');
			if (alternative) return false;
			await seriesRepository.updateEpoch(epoch.id, {
				status: 'error',
				rejectionReason: `SELECTION_ERROR: ${err instanceof Error ? err.message : 'erro desconhecido'}`.slice(0, 300),
			});
			return true;
		}
	}

	// Estratégia adaptativa (Fase 2): do ano de referência para trás, mede a cobertura de mata de cada ano
	// utilizável até aplicar a regra `decideBackToForest`. Cada época é checkpointada (retry não refaz o já medido).
	private async planBackToForestEpochs(series: SeriesRow, caseEnvelope: CaseEnvelope): Promise<void> {
		const rule = {
			yearsBeforeClearing: series.yearsBeforeClearing,
			minGainPct: Number(series.minGainPct),
		};
		const startYear = series.referenceYear;
		// Máscaras de mata por ano ficam só em memória durante o planejamento (um byte por pixel da grade)
		const masks = new Map<string, Uint8Array>();
		const observations: ForestObservation[] = [];
		let referenceMask: Uint8Array | null = null;
		let referenceDate: string | null = null;
		let clearedPixels = 0;
		let decision: BackToForestDecision = { done: false };

		// Anos em lotes (seleção de cena + leitura das bandas em paralelo); a regra é aplicada em ordem
		// cronológica reversa, então o resultado é idêntico ao do percurso sequencial.
		const measureEpoch = async (epoch: Awaited<ReturnType<typeof seriesRepository.ensureEpoch>>) => {
			const t0 = Date.now();
			const measured = await this.forestMeasurer({
				aoiGeoJson: caseEnvelope.aoiGeoJson,
				utmSrid: caseEnvelope.utmSrid,
				provider: epoch.provider!,
				sceneMetadata: epoch.sceneMetadata as unknown as StoredRunStacMetadata,
				algorithmParams: series.algorithmParams,
			});
			masks.set(epoch.id, measured.forestMask);
			await seriesRepository.setEpochForestCover(epoch.id, measured.forestCoverPct, measured.validPct, null);
			logger.info(
				{ seriesId: series.id, year: epoch.year, forestCoverPct: measured.forestCoverPct, ms: Date.now() - t0 },
				'Cobertura de mata medida.',
			);
			return measured;
		};

		// Ano antigo com muito menos mata que o seguinte = cena suspeita. Tenta cenas alternativas do mesmo ano;
		// se nenhuma for coerente, mantém a original (a queda pode ser real) e registra o aviso no plano.
		const anomalyNotes: string[] = [];
		const handleAnomaly = async (
			epoch: Awaited<ReturnType<typeof seriesRepository.ensureEpoch>>,
			newerCoverPct: number,
		) => {
			const originalCover = Number(epoch.forestCoverPct);
			const originalDate = epoch.acquiredAt ? epoch.acquiredAt.toISOString().slice(0, 10) : '?';
			const original = { epoch, mask: masks.get(epoch.id)! };
			const tried = new Set<string>(epoch.acquiredAt ? [originalDate] : []);
			for (let attempt = 0; attempt < ANOMALY_MAX_ALTERNATIVES; attempt++) {
				const found = await this.resolveEpochScene(series, caseEnvelope, epoch, tried);
				if (!found) break;
				masks.delete(epoch.id);
				const fresh = await seriesRepository.ensureEpoch(series.id, epoch.year);
				const newDate = fresh.acquiredAt ? fresh.acquiredAt.toISOString().slice(0, 10) : '?';
				tried.add(newDate);
				await measureEpoch(fresh);
				const after = await seriesRepository.ensureEpoch(series.id, epoch.year);
				const newCover = Number(after.forestCoverPct);
				if (!isAnomalousForestDrop(newCover, newerCoverPct)) {
					anomalyNotes.push(
						`Cena de ${epoch.year} (${originalDate}) com cobertura de mata atípica (${originalCover}% contra ${newerCoverPct}% no ano seguinte); substituída pela cena de ${newDate} (${newCover}%).`,
					);
					return after;
				}
			}
			// Sem alternativa coerente: restaura a cena original
			await seriesRepository.updateEpoch(epoch.id, {
				status: 'selected',
				provider: original.epoch.provider,
				collection: original.epoch.collection,
				itemIds: original.epoch.itemIds,
				acquiredAt: original.epoch.acquiredAt,
				aoiCloudPct: num(original.epoch.aoiCloudPct),
				aoiCoveragePct: num(original.epoch.aoiCoveragePct),
				sceneMetadata: original.epoch.sceneMetadata,
				candidatesEvaluated: original.epoch.candidatesEvaluated,
				forestCoverPct: originalCover,
				forestValidPct: Number(original.epoch.forestValidPct),
			});
			masks.set(epoch.id, original.mask);
			anomalyNotes.push(
				`Cena de ${epoch.year} (${originalDate}) tem cobertura de mata atípica (${originalCover}% contra ${newerCoverPct}% no ano seguinte) e não houve cena alternativa coerente: interprete esse ano com cautela.`,
			);
			return await seriesRepository.ensureEpoch(series.id, epoch.year);
		};

		const prepareYear = async (year: number) => {
			let epoch = await seriesRepository.ensureEpoch(series.id, year);
			if (epoch.status === 'pending' || epoch.status === 'error') {
				await this.resolveEpochScene(series, caseEnvelope, epoch);
				epoch = await seriesRepository.ensureEpoch(series.id, year);
			}
			if (epoch.status === 'selected' && epoch.sceneMetadata && !masks.has(epoch.id)) {
				await measureEpoch(epoch);
				epoch = await seriesRepository.ensureEpoch(series.id, year);
			}
			return epoch;
		};

		for (let top = startYear; top >= series.minYear && !decision.done; top -= FOREST_WALK_BATCH) {
			const years: number[] = [];
			for (let y = top; y > top - FOREST_WALK_BATCH && y >= series.minYear; y--) years.push(y);
			const epochs = await Promise.all(years.map((y) => prepareYear(y)));

			for (let epoch of epochs) {
				if (epoch.status === 'error') {
					throw new DomainError(
						'ERR_UPSTREAM_STAC_UNAVAILABLE',
						`Não foi possível consultar cenas de ${epoch.year}; nova tentativa será feita.`,
					);
				}
				const newer = observations[observations.length - 1];
				if (
					epoch.status === 'selected' &&
					newer &&
					epoch.forestCoverPct != null &&
					isAnomalousForestDrop(Number(epoch.forestCoverPct), newer.forestCoverPct)
				) {
					epoch = await handleAnomaly(epoch, newer.forestCoverPct);
				}
				const mask = masks.get(epoch.id);
				if (epoch.status === 'selected' && mask && epoch.forestCoverPct != null && epoch.forestValidPct != null) {
					let gainPx = 0;
					let gainPct: number | null = null;
					if (!referenceMask) {
						referenceMask = mask; // primeira época utilizável = ano de referência
						referenceDate = epoch.acquiredAt ? epoch.acquiredAt.toISOString() : null;
						clearedPixels = clearedAreaPixels(mask);
					} else {
						gainPx = forestInClearedPixels(referenceMask, mask);
						gainPct = clearedPixels > 0 ? Number(((gainPx / clearedPixels) * 100).toFixed(2)) : 0;
						await seriesRepository.setEpochForestCover(
							epoch.id,
							Number(epoch.forestCoverPct),
							Number(epoch.forestValidPct),
							gainPct,
						);
					}
					observations.push({
						epochId: epoch.id,
						year: epoch.year,
						forestCoverPct: Number(epoch.forestCoverPct),
						validPct: Number(epoch.forestValidPct),
						forestInClearedPx: gainPx,
					});
				}
				decision = decideBackToForest(observations, clearedPixels, rule, epoch.year === series.minYear);
				if (decision.done) break;
			}
		}
		// Com "esgotado" = true a regra sempre conclui; o cast só informa isso ao TypeScript
		const finalDecision = (
			decision.done ? decision : decideBackToForest(observations, clearedPixels, rule, true)
		) as Extract<BackToForestDecision, { done: true }>;

		finalDecision.summary.notes.push(...anomalyNotes);
		finalDecision.summary.clearedAreaPct =
			observations[0] && referenceMask
				? Number(((clearedPixels / Math.max(1, countValid(referenceMask))) * 100).toFixed(2))
				: null;

		// Âncoras (Landsat): 2008 separa a área hoje sem mata em consolidada × posterior ao marco legal;
		// os demais anos entram só como imagem de referência.
		if (series.anchorYears.length > 0 && referenceMask && clearedPixels > 0) {
			await this.addAnchors(series, finalDecision.summary, {
				aoiGeoJson: caseEnvelope.aoiGeoJson,
				utmSrid: caseEnvelope.utmSrid,
				bbox: caseEnvelope.bbox,
				referenceMask,
				referenceDate,
				algorithmParams: series.algorithmParams,
			});
		}

		await seriesRepository.setEpochRoles(finalDecision.roles);
		await seriesRepository.savePlanOutcome(series.id, {
			years: finalDecision.years,
			referenceYear: finalDecision.summary.referenceYear ?? series.referenceYear,
			summary: finalDecision.summary,
		});
		// Épocas medidas além da janela escolhida permanecem registradas (trilha), mas não geram comparações
		series.years = finalDecision.years;
		series.referenceYear = finalDecision.summary.referenceYear ?? series.referenceYear;
	}

	// Mede cada ano pedido e grava o resultado no resumo do plano.
	// Falha em uma âncora não derruba a série: o plano segue com um aviso.
	private async addAnchors(
		series: { id: string; caseId: string; anchorYears: number[] },
		summary: SeriesPlanSummary,
		request: Omit<Parameters<AnchorMeasurer>[0], 'anchorYear'>,
	): Promise<void> {
		for (const year of series.anchorYears) {
			const isLegal = year === LEGAL_ANCHOR_YEAR;
			try {
				const { rgbPng, ...anchor } = await this.anchorMeasurer({ ...request, anchorYear: year });
				const stored = await this.storeAnchorImage(series, year, rgbPng);
				const complete = { ...anchor, ...stored };

				if (isLegal) {
					summary.anchor = complete;
					summary.notes.push(legalAnchorNote(complete));
				} else {
					summary.historicalAnchors = [...(summary.historicalAnchors ?? []), complete];
					summary.notes.push(historicalAnchorNote(complete));
				}
			} catch (error) {
				logger.warn({ err: error, seriesId: series.id, year }, 'Âncora indisponível; série segue sem ela.');
				if (isLegal) {
					summary.anchor = null;
				}
				summary.notes.push(anchorFailureNote(year, isLegal, error));
			}
		}
	}

	// A miniatura vai para o storage privado; se falhar, a âncora continua valendo sem imagem
	private async storeAnchorImage(series: { id: string; caseId: string }, year: number, rgbPng: Buffer | undefined) {
		if (!rgbPng) {
			return {};
		}
		try {
			const stored = await storageRepository.putPrivateObject({
				key: `cases/${series.caseId}/series/${series.id}/anchor_${year}_rgb.png`,
				body: rgbPng,
				contentType: 'image/png',
				metadata: { caseId: series.caseId, seriesId: series.id, artifact: 'anchor-rgb' },
			});
			return { rgbStorageKey: stored.key, rgbSha256: stored.sha256 };
		} catch (error) {
			logger.warn({ err: error, seriesId: series.id }, 'Miniatura da âncora não pôde ser guardada.');
			return {};
		}
	}

	// Mede a mata de cada ano com cena, aplica a regra temporal e grava o resumo do plano
	private async planAnnualHistory(
		series: NonNullable<Awaited<ReturnType<typeof seriesRepository.findSeriesForPlanning>>>,
		caseEnvelope: NonNullable<Awaited<ReturnType<typeof caseRepository.findSpatialEnvelopeById>>>,
		epochs: Awaited<ReturnType<typeof seriesRepository.findEpochs>>,
	): Promise<void> {
		const yearMasks: YearMask[] = [];
		await mapWithConcurrency(epochs, EPOCH_SELECTION_CONCURRENCY, async (epoch) => {
			const measured = await this.forestMeasurer({
				aoiGeoJson: caseEnvelope.aoiGeoJson,
				utmSrid: caseEnvelope.utmSrid,
				provider: epoch.provider!,
				sceneMetadata: epoch.sceneMetadata as unknown as StoredRunStacMetadata,
				algorithmParams: series.algorithmParams,
			});
			await seriesRepository.setEpochForestCover(epoch.id, measured.forestCoverPct, measured.validPct, null);
			yearMasks.push({ year: epoch.year, mask: measured.forestMask });
		});

		const summary = buildAnnualSummary(yearMasks);
		const latestEpoch = epochs[epochs.length - 1]!;
		const latestMask = yearMasks.find((item) => item.year === latestEpoch.year)!.mask;
		if (series.anchorYears.length > 0 && clearedAreaPixels(latestMask) > 0) {
			await this.addAnchors(series, summary, {
				aoiGeoJson: caseEnvelope.aoiGeoJson,
				utmSrid: caseEnvelope.utmSrid,
				bbox: caseEnvelope.bbox,
				referenceMask: latestMask,
				referenceDate: latestEpoch.acquiredAt ? latestEpoch.acquiredAt.toISOString() : null,
				algorithmParams: series.algorithmParams,
			});
		}

		await seriesRepository.savePlanOutcome(series.id, {
			years: series.years,
			referenceYear: series.referenceYear,
			summary,
		});
	}

	// Executado pelo worker `series-planning`. Idempotente: pode ser retentado sem duplicar runs.
	async planSeries(seriesId: string, correlationId: string): Promise<void> {
		const series = await seriesRepository.findSeriesForPlanning(seriesId);
		if (!series) {
			logger.warn({ seriesId }, 'Job series-planning ignorado: série inexistente.');
			return;
		}
		if (series.plannedAt) {
			logger.info({ seriesId }, 'Job series-planning ignorado: série já planejada.');
			return;
		}

		const caseEnvelope = await caseRepository.findSpatialEnvelopeById(series.caseId);
		if (!caseEnvelope) {
			await seriesRepository.markFailed(seriesId, 'ERR_RESOURCE_NOT_FOUND', 'Caso de análise não encontrado.');
			return;
		}

		if (series.strategy === 'back_to_forest') {
			await this.planBackToForestEpochs(series, caseEnvelope);
		} else {
			// 1) Seleção automática da melhor cena de cada ano (checkpoint: cada época é persistida ao resolver)
			const epochs = await seriesRepository.findEpochs(seriesId);
			const toResolve = epochs.filter((e) => e.status === 'pending' || e.status === 'error');
			await mapWithConcurrency(toResolve, EPOCH_SELECTION_CONCURRENCY, async (epoch) => {
				await this.resolveEpochScene(series, caseEnvelope, epoch);
			});
		}

		// 2) Gera as comparações entre épocas utilizáveis
		const resolved = await seriesRepository.findEpochs(seriesId);

		// Épocas ainda em erro (provedor fora do ar) => deixa o BullMQ retentar o job inteiro
		if (series.strategy !== 'back_to_forest' && resolved.some((e) => e.status === 'error')) {
			throw new DomainError(
				'ERR_UPSTREAM_STAC_UNAVAILABLE',
				'Não foi possível selecionar cena para todos os anos; nova tentativa será feita.',
			);
		}

		const planYears = series.strategy === 'back_to_forest' ? new Set(series.years) : null;
		const selected = resolved.filter(
			(e) => e.status === 'selected' && e.sceneMetadata && (!planYears || planYears.has(e.year)),
		);
		const pairs = buildComparisonPairs(
			selected.map((e) => ({ id: e.id, year: e.year })),
			series.comparisonMode,
		);

		if (pairs.length === 0) {
			await seriesRepository.markPlanned(seriesId, {
				status: 'failed',
				errorCode: 'ERR_SERIES_INSUFFICIENT_EPOCHS',
				errorDetail: `Apenas ${selected.length} ano(s) com cena utilizável; são necessários ao menos 2.`,
			});
			await auditRepository.insert({
				actorUserId: series.createdBy,
				action: 'series_planned',
				entityType: 'analysis_series',
				entityId: seriesId,
				correlationId,
				metadata: { caseId: series.caseId, outcome: 'insufficient_epochs', selectedYears: selected.map((e) => e.year) },
			});
			return;
		}

		if (series.strategy === 'annual_history') {
			await this.planAnnualHistory(series, caseEnvelope, selected);
		}

		const byId = new Map(selected.map((e) => [e.id, e]));
		const createdRunIds: string[] = [];
		for (const pair of pairs) {
			const existing = await seriesRepository.findRunIdByPair(seriesId, pair.from.id, pair.to.id);
			if (existing) {
				createdRunIds.push(existing);
				continue;
			}
			const fromEpoch = byId.get(pair.from.id)!;
			const toEpoch = byId.get(pair.to.id)!;
			const run = await runService.createRunFromVerifiedScenes({
				caseId: series.caseId,
				actor: { id: series.createdBy },
				t0Meta: fromEpoch.sceneMetadata as unknown as StoredRunStacMetadata,
				t1Meta: toEpoch.sceneMetadata as unknown as StoredRunStacMetadata,
				presetName: series.presetName,
				algorithmParams: series.algorithmParams,
				isCustomParams: series.isCustomParams,
				enforceUserLimit: false,
				clientCtx: { ipAddress: WORKER_CLIENT_IP, userAgent: 'sicam-series-planner', correlationId },
				series: { seriesId, fromEpochId: fromEpoch.id, toEpochId: toEpoch.id },
			});
			createdRunIds.push(run.runId);
		}

		await seriesRepository.markPlanned(seriesId, { status: 'running' });
		await auditRepository.insert({
			actorUserId: series.createdBy,
			action: 'series_planned',
			entityType: 'analysis_series',
			entityId: seriesId,
			correlationId,
			metadata: {
				caseId: series.caseId,
				outcome: 'running',
				selectedYears: selected.map((e) => e.year),
				skippedYears: resolved.filter((e) => e.status !== 'selected').map((e) => ({ year: e.year, status: e.status })),
				comparisons: pairs.map((p) => ({ from: byId.get(p.from.id)!.year, to: byId.get(p.to.id)!.year })),
				runIds: createdRunIds,
			},
		});
		// Caso todas as comparações já tenham terminado (retentativa tardia), consolida o status
		await seriesRepository.refreshStatus(seriesId);
	}

	async onPlanningFailed(seriesId: string, errorCode: string, message: string): Promise<void> {
		await seriesRepository.markFailed(seriesId, errorCode, message);
	}

	// Devolve a série e o estado dela depois do cálculo (null quando a execução não pertence a uma série)
	async refreshStatusForRun(runId: string): Promise<{ seriesId: string; status: string | null } | null> {
		const seriesId = await seriesRepository.findSeriesIdByRunId(runId);
		if (!seriesId) {
			return null;
		}
		return { seriesId, status: await seriesRepository.refreshStatus(seriesId) };
	}

	private buildProgress(runs: Array<{ status: string }>) {
		const active = new Set(['queued', 'fetching_bands', 'processing_ndvi', 'vectorizing']);
		return {
			totalComparisons: runs.length,
			completed: runs.filter((r) => r.status === 'ready_for_review' || r.status === 'exporting' || r.status === 'frozen').length,
			failed: runs.filter((r) => r.status === 'failed').length,
			running: runs.filter((r) => active.has(r.status)).length,
		};
	}

	// Consolidado da série em CSV (épocas + comparações). Não congela nada; o hash acompanha o download.
	async exportSeriesCsv(rawParams: unknown): Promise<{ csv: string; sha256: string; filename: string }> {
		const d = await this.getSeriesById(rawParams);
		const cell = (v: unknown) => {
			const t = v == null ? '' : String(v);
			return /[";\n,]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
		};
		const lines: string[] = [];
		lines.push(`# Série ${d.seriesNumber} (${d.strategy}) - referência ${d.referenceYear} - preset ${d.presetName} - motor ${d.engineVersion}`);
		if (d.planSummary) lines.push(`# Plano: ${d.planSummary.outcome} - ${d.planSummary.notes.join(' ')}`);
		lines.push('secao;ano;de;para;papel;provedor;data_cena;nuvem_aoi_pct;mata_pct;mata_em_area_sem_mata_hoje_pct;desmatamento_ha;degradacao_ha;rebrota_ha;status');
		for (const e of [...d.epochs].sort((a, b) => a.year - b.year)) {
			lines.push(
				['epoca', e.year, '', '', e.role, e.provider, e.acquiredAt, e.aoiCloudPct, e.forestCoverPct, e.forestInClearedPct, '', '', '', e.status].map(cell).join(';'),
			);
		}
		for (const c of [...d.comparisons].sort((a, b) => a.fromYear - b.fromYear || a.toYear - b.toYear)) {
			lines.push(
				['comparacao', '', c.fromYear, c.toYear, '', '', '', '', '', '', c.deforestationHa, c.degradationHa, c.regrowthHa, c.status].map(cell).join(';'),
			);
		}
		const csv = `${lines.join('\n')}\n`;
		const sha256 = createHash('sha256').update(csv).digest('hex');
		return { csv, sha256, filename: `serie-${d.seriesNumber}.csv` };
	}

	async getSeriesById(rawParams: unknown) {
		const { seriesId } = SeriesIdParamsSchema.parse(rawParams);
		const found = await seriesRepository.findDetailById(seriesId);
		if (!found) {
			throw new DomainError('ERR_RESOURCE_NOT_FOUND', 'Série multitemporal não encontrada.');
		}
		const { series: s, epochs, runs } = found;
		const yearByEpoch = new Map(epochs.map((e) => [e.id, e.year]));

		return {
			id: s.id,
			caseId: s.caseId,
			seriesNumber: s.seriesNumber,
			status: s.status,
			referenceYear: s.referenceYear,
			anchorYears: s.anchorYears,
			years: s.years,
			season: { start: s.seasonStart, end: s.seasonEnd },
			providers: s.providers,
			maxGlobalCloudPct: Number(s.maxGlobalCloudPct),
			maxAoiCloudPct: Number(s.maxAoiCloudPct),
			minAoiCoveragePct: Number(s.minAoiCoveragePct),
			comparisonMode: s.comparisonMode,
			presetName: s.presetName,
			isCustomParams: s.isCustomParams,
			engineVersion: s.engineVersion,
			strategy: s.strategy,
			yearsBeforeClearing: s.yearsBeforeClearing,
			minGainPct: Number(s.minGainPct),
			minYear: s.minYear,
			planSummary: s.planSummary ?? null,
			epochs: epochs.map((e) => ({
				id: e.id,
				year: e.year,
				status: e.status,
				role: e.role ?? null,
				forestCoverPct: num(e.forestCoverPct),
				forestValidPct: num(e.forestValidPct),
				forestInClearedPct: num(e.forestInClearedPct),
				provider: e.provider,
				collection: e.collection,
				itemIds: e.itemIds ?? [],
				acquiredAt: e.acquiredAt ? e.acquiredAt.toISOString() : null,
				aoiCloudPct: num(e.aoiCloudPct),
				aoiCoveragePct: num(e.aoiCoveragePct),
				candidatesEvaluated: e.candidatesEvaluated,
				rejectionReason: e.rejectionReason,
			})),
			comparisons: runs.map((r) => ({
				runId: r.runId,
				version: r.version,
				fromYear: yearByEpoch.get(r.fromEpochId ?? '') ?? 0,
				toYear: yearByEpoch.get(r.toEpochId ?? '') ?? 0,
				status: r.status,
				errorCode: r.errorCode,
				deforestationHa: num(r.deforestationHa),
				degradationHa: num(r.degradationHa),
				regrowthHa: num(r.regrowthHa),
				cloudMaskedHa: num(r.cloudMaskedHa),
				dataDegraded: Boolean(r.dataQuality?.degraded),
			})),
			progress: this.buildProgress(runs),
			executedBy: {
				id: found.executorId,
				fullName: found.executorFullName,
				registrationCode: found.executorRegistrationCode,
			},
			errorCode: s.errorCode,
			errorDetail: s.errorDetail,
			queuedAt: s.queuedAt.toISOString(),
			plannedAt: s.plannedAt ? s.plannedAt.toISOString() : null,
			finishedAt: s.finishedAt ? s.finishedAt.toISOString() : null,
		};
	}

	async listSeriesByCase(rawParams: unknown) {
		const { caseId } = CaseIdParamsSchema.parse(rawParams);
		const rows = await seriesRepository.listByCase(caseId);
		return {
			items: rows.map(({ series: s, agg }) => ({
				id: s.id,
				seriesNumber: s.seriesNumber,
				status: s.status,
				referenceYear: s.referenceYear,
				years: s.years,
				progress: {
					totalComparisons: agg.total,
					completed: agg.total - agg.active - agg.failed,
					failed: agg.failed,
					running: agg.active,
				},
				queuedAt: s.queuedAt.toISOString(),
			})),
		};
	}
}

export default new SeriesService();
