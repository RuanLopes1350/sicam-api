import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SeriesService } from '../src/service/seriesService.js';

// Repositórios, fila, busca de cenas e leitura de imagens são de mentira.
// O repositório de séries guarda as épocas em memória (por ano) para os fluxos de planejamento parecerem reais.
const mocks = vi.hoisted(() => ({
	series: {
		lockUserAndCase: vi.fn(), countActiveSeriesByUser: vi.fn(), getNextSeriesNumber: vi.fn(), createSeriesWithEpochs: vi.fn(),
		attachJobId: vi.fn(), markFailed: vi.fn(), updateEpoch: vi.fn(), ensureEpoch: vi.fn(), setEpochForestCover: vi.fn(),
		setEpochRoles: vi.fn(), savePlanOutcome: vi.fn(), findSeriesForPlanning: vi.fn(), findEpochs: vi.fn(), findRunIdByPair: vi.fn(),
		markPlanned: vi.fn(), refreshStatus: vi.fn(), findSeriesIdByRunId: vi.fn(), findDetailById: vi.fn(), listByCase: vi.fn(),
	},
	audit: { insert: vi.fn() },
	cases: { findSpatialEnvelopeById: vi.fn() },
	events: { enqueueSeriesPlanningJob: vi.fn() },
	storage: { putPrivateObject: vi.fn() },
	runs: { createRunFromVerifiedScenes: vi.fn(), verifySceneSelectionOnProvider: vi.fn() },
	scenes: { searchWindow: vi.fn() },
}));

vi.mock('../src/config/dbConfig.js', () => ({ withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})) }));
vi.mock('../src/repository/seriesRepository.js', () => ({ default: mocks.series }));
vi.mock('../src/repository/auditRepository.js', () => ({ default: mocks.audit }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.cases }));
vi.mock('../src/repository/runEventsRepository.js', () => ({ default: mocks.events }));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: mocks.storage }));
vi.mock('../src/service/runService.js', () => ({ default: mocks.runs }));
vi.mock('../src/service/sceneService.js', () => ({ default: mocks.scenes }));

const CASE_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const SERIES_ID = '1c2c7e4f-6b2b-4d64-8e6c-7d6d1b4a3b21';
const actor = { id: 'u1' } as never;
const ctx = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr' } as never;
const envelope = { aoiGeoJson: {}, bbox: [0, 0, 1, 1], utmSrid: 31980 };

let service: SeriesService;
// Épocas em memória, por ano
let epochs: Map<number, Record<string, unknown>>;
// Cobertura de mata (e máscara) devolvida pela leitura de imagens, por data da cena
let forestByDate: Record<string, { cover: number; mask: Uint8Array }>;
// Quantas cenas candidatas a busca devolve por ano
let candidatesPerYear: Record<number, number>;

const forestMask = (cleared: number, size = 100) => Uint8Array.from({ length: size }, (_, i) => (i < cleared ? 1 : 2));

function pendingEpoch(year: number) {
	return { id: `e${year}`, year, status: 'pending', provider: null, sceneMetadata: null, acquiredAt: null, forestCoverPct: null, forestValidPct: null };
}

function planningSeries(overrides: object = {}) {
	return {
		id: SERIES_ID, caseId: CASE_ID, strategy: 'fixed_years', years: [2022, 2023], referenceYear: 2023, minYear: 2022, yearsBeforeClearing: 2,
		minGainPct: '5', seasonStart: '06-01', seasonEnd: '09-30', providers: ['aws_earth_search'], maxGlobalCloudPct: '60',
		maxAoiCloudPct: '30', minAoiCoveragePct: '90', comparisonMode: 'consecutive', createdBy: 'u1', presetName: 'TECHNICAL_STANDARD',
		algorithmParams: {}, isCustomParams: false, anchorYears: [], plannedAt: null, ...overrides,
	};
}

beforeEach(() => {
	service = new SeriesService();
	epochs = new Map();
	forestByDate = {};
	candidatesPerYear = {};

	mocks.cases.findSpatialEnvelopeById.mockResolvedValue(envelope);
	mocks.series.findEpochs.mockImplementation(async () => [...epochs.values()]);
	mocks.series.ensureEpoch.mockImplementation(async (_seriesId: string, year: number) => {
		if (!epochs.has(year)) epochs.set(year, pendingEpoch(year));
		return epochs.get(year);
	});
	mocks.series.updateEpoch.mockImplementation(async (id: string, patch: object) => {
		Object.assign([...epochs.values()].find((epoch) => epoch.id === id)!, patch);
	});
	mocks.series.setEpochForestCover.mockImplementation(async (id: string, cover: number, valid: number) => {
		Object.assign([...epochs.values()].find((epoch) => epoch.id === id)!, { forestCoverPct: String(cover), forestValidPct: String(valid) });
	});
	mocks.series.findRunIdByPair.mockResolvedValue(null);
	mocks.runs.createRunFromVerifiedScenes.mockImplementation(async () => ({ runId: 'run-novo' }));
	mocks.runs.verifySceneSelectionOnProvider.mockImplementation(async ({ selection }: { selection: { itemIds: string[] } }) => ({
		aoiCloudPct: 5, aoiCoveragePct: 100, sceneDate: selection.itemIds[0], items: [],
	}));
	mocks.scenes.searchWindow.mockImplementation(async ({ window }: { window: { from: string } }) => {
		const year = Number(window.from.slice(0, 4));
		const dates = ['07-01', '07-15', '08-01'].slice(0, candidatesPerYear[year] ?? 3).map((day) => `${year}-${day}`);
		return {
			anyProviderSucceeded: true,
			evaluatedGroups: dates.length,
			candidates: dates.map((date) => ({
				provider: 'aws_earth_search', collection: 'c', itemIds: [date], acquiredAt: `${date}T10:00:00Z`, aoiCloudPct: 5, aoiCoveragePct: 100,
			})),
		};
	});
	service.setForestMeasurerForTesting((async ({ sceneMetadata }: { sceneMetadata: { sceneDate: string } }) => {
		const found = forestByDate[sceneMetadata.sceneDate] ?? { cover: 90, mask: forestMask(0) };
		return { forestCoverPct: found.cover, validPct: 100, forestMask: found.mask };
	}) as never);
});

afterEach(() => {
	vi.clearAllMocks();
	vi.useRealTimers();
});

describe('criação da série', () => {
	const body = { years: [2023, 2022], presetName: 'TECHNICAL_STANDARD', anchorYears: [2008, 1998] };
	const created = { id: SERIES_ID, caseId: CASE_ID, seriesNumber: 3, status: 'queued', years: [2022, 2023] };

	beforeEach(() => {
		mocks.series.countActiveSeriesByUser.mockResolvedValue(0);
		mocks.series.getNextSeriesNumber.mockResolvedValue(3);
		mocks.series.createSeriesWithEpochs.mockResolvedValue(created);
		mocks.events.enqueueSeriesPlanningJob.mockResolvedValue('job-1');
	});

	it('cria a série, registra na auditoria e enfileira o planejamento', async () => {
		const result = await service.createSeries({ caseId: CASE_ID }, body, actor, ctx);

		expect(result).toMatchObject({ seriesId: SERIES_ID, seriesNumber: 3, statusUrl: `/api/v1/series/${SERIES_ID}` });
		expect(mocks.series.createSeriesWithEpochs.mock.calls[0]![0]).toMatchObject({ years: [2022, 2023], anchorYears: [1998, 2008] });
		expect(mocks.series.attachJobId).toHaveBeenCalledWith(SERIES_ID, 'job-1');
	});

	it('define os anos conforme a estratégia: história anual vai de 2016 até a referência e voltar à mata deixa para o planejamento', async () => {
		await service.createSeries({ caseId: CASE_ID }, { strategy: 'annual_history', referenceYear: 2018, presetName: 'TECHNICAL_STANDARD' }, actor, ctx);
		expect(mocks.series.createSeriesWithEpochs.mock.calls[0]![0]).toMatchObject({ years: [2016, 2017, 2018], referenceYear: 2018 });

		await service.createSeries({ caseId: CASE_ID }, { strategy: 'back_to_forest', presetName: 'TECHNICAL_STANDARD' }, actor, ctx);
		expect(mocks.series.createSeriesWithEpochs.mock.calls[1]![0]).toMatchObject({ years: [] });
	});

	it('recusa quando o caso não existe e quando o limite de séries ativas foi atingido', async () => {
		mocks.cases.findSpatialEnvelopeById.mockResolvedValueOnce(null);
		await expect(service.createSeries({ caseId: CASE_ID }, body, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

		mocks.series.countActiveSeriesByUser.mockResolvedValue(99);
		await expect(service.createSeries({ caseId: CASE_ID }, body, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_CONCURRENT_JOBS_LIMIT' });
	});

	it('quando a fila falha, marca a série como falha e avisa que a fila está indisponível', async () => {
		mocks.events.enqueueSeriesPlanningJob.mockRejectedValueOnce(new Error('redis caiu'));
		await expect(service.createSeries({ caseId: CASE_ID }, body, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_SERVICE_UNAVAILABLE' });
		expect(mocks.series.markFailed).toHaveBeenCalledWith(SERIES_ID, 'ERR_QUEUE_ENQUEUE_FAILED', expect.any(String));

		const domain = Object.assign(new Error('x'), { errorCode: 'ERR_X' });
		const { DomainError } = await import('../src/utils/helpers/domainError.js');
		mocks.events.enqueueSeriesPlanningJob.mockRejectedValueOnce(new DomainError('ERR_RESOURCE_NOT_FOUND', domain.message));
		await expect(service.createSeries({ caseId: CASE_ID }, body, actor, ctx)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});

describe('planejamento: casos de saída antecipada', () => {
	it('ignora série inexistente e série já planejada; marca falha quando o caso sumiu', async () => {
		mocks.series.findSeriesForPlanning.mockResolvedValueOnce(null);
		await service.planSeries(SERIES_ID, 'c');

		mocks.series.findSeriesForPlanning.mockResolvedValueOnce(planningSeries({ plannedAt: new Date() }));
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.series.findEpochs).not.toHaveBeenCalled();

		mocks.series.findSeriesForPlanning.mockResolvedValueOnce(planningSeries());
		mocks.cases.findSpatialEnvelopeById.mockResolvedValueOnce(null);
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.series.markFailed).toHaveBeenCalledWith(SERIES_ID, 'ERR_RESOURCE_NOT_FOUND', expect.any(String));
	});

	it('guarda o resultado da falha, atualiza o status pelo run e ignora run sem série', async () => {
		await service.onPlanningFailed(SERIES_ID, 'ERR_X', 'falhou');
		expect(mocks.series.markFailed).toHaveBeenCalledWith(SERIES_ID, 'ERR_X', 'falhou');

		mocks.series.findSeriesIdByRunId.mockResolvedValueOnce(SERIES_ID).mockResolvedValueOnce(null);
		mocks.series.refreshStatus.mockResolvedValueOnce('ready_for_review');
		expect(await service.refreshStatusForRun('r1')).toEqual({ seriesId: SERIES_ID, status: 'ready_for_review' });
		expect(await service.refreshStatusForRun('r2')).toBeNull();
		expect(mocks.series.refreshStatus).toHaveBeenCalledTimes(1);
	});
});

describe('planejamento: escolha da cena de cada ano', () => {
	async function planOneYear(year: number, overrides: object = {}) {
		epochs.clear();
		epochs.set(year, pendingEpoch(year));
		mocks.series.findSeriesForPlanning.mockResolvedValue(planningSeries({ years: [year], ...overrides }));
		return service.planSeries(SERIES_ID, 'c').catch((err) => err);
	}
	const lastPatch = () => mocks.series.updateEpoch.mock.calls.at(-1)![1];

	it('escolhe a melhor cena, confirma no provedor e guarda os metadados', async () => {
		await planOneYear(2022);

		expect(lastPatch()).toMatchObject({ status: 'selected', aoiCloudPct: 5, aoiCoveragePct: 100 });
		expect(mocks.series.markPlanned).toHaveBeenCalledWith(SERIES_ID, expect.objectContaining({ errorCode: 'ERR_SERIES_INSUFFICIENT_EPOCHS' }));
		expect(mocks.audit.insert).toHaveBeenCalled();
	});

	it('estação que ainda não começou vira "sem cena" com o motivo', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-03-01T12:00:00Z'));

		await planOneYear(2026);

		expect(lastPatch()).toMatchObject({ status: 'no_scene', rejectionReason: expect.stringContaining('SEASON_NOT_STARTED') });
	});

	it('nenhum catálogo respondendo vira erro e o job é repetido depois', async () => {
		mocks.scenes.searchWindow.mockResolvedValueOnce({ anyProviderSucceeded: false, candidates: [], evaluatedGroups: 0 });

		const error = await planOneYear(2022);

		expect(lastPatch()).toMatchObject({ status: 'error', rejectionReason: expect.stringContaining('PROVIDERS_UNAVAILABLE') });
		expect(error).toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});

	it('janela sem cenas vira "sem cena"; cena com nuvem demais vira "inutilizável"', async () => {
		candidatesPerYear[2022] = 0;
		await planOneYear(2022);
		expect(lastPatch()).toMatchObject({ status: 'no_scene', rejectionReason: expect.stringContaining('NO_SCENES_IN_WINDOW') });

		candidatesPerYear[2023] = 1;
		mocks.scenes.searchWindow.mockResolvedValueOnce({
			anyProviderSucceeded: true, evaluatedGroups: 1,
			candidates: [{ provider: 'aws_earth_search', collection: 'c', itemIds: ['x'], acquiredAt: '2023-07-01T10:00:00Z', aoiCloudPct: 90, aoiCoveragePct: 100 }],
		});
		await planOneYear(2023);
		expect(lastPatch()).toMatchObject({ status: 'unusable', rejectionReason: expect.stringContaining('HIGH_AOI_CLOUD') });
	});

	it('falha ao confirmar a cena no provedor vira erro de seleção, com ou sem mensagem', async () => {
		mocks.runs.verifySceneSelectionOnProvider.mockRejectedValueOnce(new Error('provedor recusou'));
		await planOneYear(2022);
		expect(lastPatch()).toMatchObject({ status: 'error', rejectionReason: 'SELECTION_ERROR: provedor recusou' });

		mocks.runs.verifySceneSelectionOnProvider.mockRejectedValueOnce('texto solto');
		await planOneYear(2023);
		expect(lastPatch()).toMatchObject({ rejectionReason: 'SELECTION_ERROR: erro desconhecido' });
	});
});

describe('planejamento: geração das comparações', () => {
	const twoYears = () => {
		epochs.set(2022, pendingEpoch(2022));
		epochs.set(2023, pendingEpoch(2023));
		mocks.series.findSeriesForPlanning.mockResolvedValue(planningSeries());
	};

	it('cria uma execução por par, reaproveita a que já existe e consolida o status', async () => {
		twoYears();
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.runs.createRunFromVerifiedScenes).toHaveBeenCalledTimes(1);
		expect(mocks.series.markPlanned).toHaveBeenCalledWith(SERIES_ID, { status: 'running' });
		expect(mocks.series.refreshStatus).toHaveBeenCalledWith(SERIES_ID);

		mocks.runs.createRunFromVerifiedScenes.mockClear();
		mocks.series.findRunIdByPair.mockResolvedValue('run-antigo');
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.runs.createRunFromVerifiedScenes).not.toHaveBeenCalled();
	});

	it('um ano sem cena não entra nas comparações e fica registrado como pulado', async () => {
		twoYears();
		candidatesPerYear[2022] = 0;
		epochs.set(2021, pendingEpoch(2021));
		mocks.series.findSeriesForPlanning.mockResolvedValue(planningSeries({ years: [2021, 2022, 2023] }));

		await service.planSeries(SERIES_ID, 'c');

		const audit = mocks.audit.insert.mock.calls.at(-1)![0];
		expect(audit.metadata.skippedYears).toEqual([{ year: 2022, status: 'no_scene' }]);
	});

	describe('história anual com âncoras', () => {
		const anchorResult = (year: number, rgbPng?: Buffer) => ({
			year, sensor: 'landsat', acquiredAt: `${year}-07-18`, daysFromCutoff: -4, paired: true, clearedNowHa: 5, consolidatedHa: 3,
			afterCutoffHa: 2, ambiguousHa: 1, undeterminedHa: 1, forestCoverPct: 50, rgbPng,
		});

		beforeEach(() => {
			twoYears();
			mocks.series.findSeriesForPlanning.mockResolvedValue(planningSeries({ strategy: 'annual_history', anchorYears: [1998, 2008] }));
			forestByDate['2022-07-01'] = { cover: 90, mask: forestMask(0) };
			forestByDate['2023-07-01'] = { cover: 60, mask: forestMask(30) };
		});

		it('mede as âncoras, guarda a imagem da legal e registra tudo no plano', async () => {
			service.setAnchorMeasurerForTesting((async ({ anchorYear }: { anchorYear: number }) => anchorResult(anchorYear, anchorYear === 2008 ? Buffer.from('png') : undefined)) as never);
			mocks.storage.putPrivateObject.mockResolvedValue({ key: 'k', sha256: 'h' });

			await service.planSeries(SERIES_ID, 'c');

			const summary = mocks.series.savePlanOutcome.mock.calls[0]![1].summary;
			expect(summary.anchor).toMatchObject({ year: 2008, rgbStorageKey: 'k' });
			expect(summary.historicalAnchors).toHaveLength(1);
			expect(mocks.storage.putPrivateObject).toHaveBeenCalledTimes(1);
		});

		it('âncora que falha não derruba a série: vira aviso, e imagem que não grava é ignorada', async () => {
			service.setAnchorMeasurerForTesting((async ({ anchorYear }: { anchorYear: number }) => {
				if (anchorYear === 1998) throw new Error('sem cena Landsat');
				return anchorResult(anchorYear, Buffer.from('png'));
			}) as never);
			mocks.storage.putPrivateObject.mockRejectedValue(new Error('sem espaço'));

			await service.planSeries(SERIES_ID, 'c');

			const summary = mocks.series.savePlanOutcome.mock.calls[0]![1].summary;
			expect(summary.notes.join(' ')).toContain('1998 indisponível: sem cena Landsat');
			expect(summary.anchor).toMatchObject({ year: 2008 });
			expect(summary.anchor.rgbStorageKey).toBeUndefined();

			service.setAnchorMeasurerForTesting((async () => {
				throw 'sem mensagem';
			}) as never);
			await service.planSeries(SERIES_ID, 'c');
			expect(mocks.series.savePlanOutcome.mock.calls[1]![1].summary.anchor).toBeNull();
		});

		it('época mais recente sem data de aquisição segue com data vazia', async () => {
			const measurer = vi.fn(async (_request: { referenceDate: string | null }) => anchorResult(2008));
			service.setAnchorMeasurerForTesting(measurer as never);
			mocks.series.findEpochs.mockImplementation(async () => [...epochs.values()].map((epoch) => (epoch.year === 2023 ? { ...epoch, acquiredAt: null } : epoch)));

			await service.planSeries(SERIES_ID, 'c');

			expect(measurer.mock.calls[0]![0].referenceDate).toBeNull();
		});

		it('sem área sem mata hoje, não mede âncoras; sem medidor próprio usa o padrão', async () => {
			forestByDate['2023-07-01'] = { cover: 90, mask: forestMask(0) };
			service.setAnchorMeasurerForTesting(vi.fn() as never);

			await service.planSeries(SERIES_ID, 'c');
			service.setAnchorMeasurerForTesting(null);
			service.setForestMeasurerForTesting(null);

			expect(mocks.series.savePlanOutcome.mock.calls[0]![1].summary.anchor).toBeUndefined();
		});
	});
});

describe('planejamento: voltar à mata', () => {
	const setup = (overrides: object = {}) => {
		mocks.series.findSeriesForPlanning.mockResolvedValue(planningSeries({ strategy: 'back_to_forest', years: [], referenceYear: 2024, minYear: 2022, ...overrides }));
	};

	it('escolhe os anos, grava os papéis e o plano e gera as comparações', async () => {
		setup({ anchorYears: [2008] });
		forestByDate['2024-07-01'] = { cover: 60, mask: forestMask(20) };
		forestByDate['2023-07-01'] = { cover: 100, mask: forestMask(0) };
		forestByDate['2022-07-01'] = { cover: 100, mask: forestMask(0) };
		service.setAnchorMeasurerForTesting((async () => ({ year: 2008, sensor: 'landsat', acquiredAt: '2008-07-18', daysFromCutoff: 0, paired: false, clearedNowHa: 1, consolidatedHa: 1, afterCutoffHa: 0, ambiguousHa: 0, undeterminedHa: 0, forestCoverPct: 1 })) as never);

		await service.planSeries(SERIES_ID, 'c');

		expect(mocks.series.setEpochRoles).toHaveBeenCalled();
		const outcome = mocks.series.savePlanOutcome.mock.calls[0]![1];
		expect(outcome.summary).toMatchObject({ outcome: 'forest_found', forestYear: 2023, clearingYear: 2024 });
		expect(outcome.summary.anchor).toMatchObject({ year: 2008 });
		expect(mocks.runs.createRunFromVerifiedScenes).toHaveBeenCalled();
	});

	it('sem área sem mata hoje, o resultado é "mata presente"; sem nenhum ano utilizável, é insuficiente', async () => {
		setup({ anchorYears: [2008] });
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.series.savePlanOutcome.mock.calls[0]![1].summary.outcome).toBe('forest_present_now');

		epochs.clear();
		for (const year of [2022, 2023, 2024]) candidatesPerYear[year] = 0;
		await service.planSeries(SERIES_ID, 'c');
		const outcome = mocks.series.savePlanOutcome.mock.calls[1]![1].summary;
		expect(outcome).toMatchObject({ outcome: 'insufficient_epochs', clearedAreaPct: null });
	});

	it('tenta de novo o ano que ficou com erro e aceita referência sem data de aquisição', async () => {
		setup();
		epochs.set(2024, { ...pendingEpoch(2024), status: 'error' });
		forestByDate['2024-07-01'] = { cover: 60, mask: forestMask(20) };
		mocks.series.ensureEpoch.mockImplementation(async (_id: string, year: number) => {
			if (!epochs.has(year)) epochs.set(year, pendingEpoch(year));
			const epoch = epochs.get(year)!;
			return year === 2024 && epoch.status === 'selected' ? { ...epoch, acquiredAt: null } : epoch;
		});

		await service.planSeries(SERIES_ID, 'c');

		expect(mocks.series.savePlanOutcome).toHaveBeenCalled();
	});

	it('conclui no primeiro lote quando a regra já tem tudo, e funciona mesmo com ano mínimo depois da referência', async () => {
		setup({ minYear: 2016 });
		forestByDate['2024-07-01'] = { cover: 60, mask: forestMask(20) };
		forestByDate['2023-07-01'] = { cover: 100, mask: forestMask(0) };
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.series.savePlanOutcome.mock.calls[0]![1].summary.outcome).toBe('forest_found');
		expect(mocks.scenes.searchWindow).toHaveBeenCalledTimes(3);

		epochs.clear();
		setup({ minYear: 2030 });
		await service.planSeries(SERIES_ID, 'c');
		expect(mocks.series.savePlanOutcome.mock.calls[1]![1].summary.outcome).toBe('insufficient_epochs');
	});

	it('ano com erro de consulta interrompe o planejamento para o job ser repetido', async () => {
		setup();
		mocks.scenes.searchWindow.mockResolvedValue({ anyProviderSucceeded: false, candidates: [], evaluatedGroups: 0 });

		await expect(service.planSeries(SERIES_ID, 'c')).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});

	describe('cena suspeita com queda grande de mata', () => {
		beforeEach(() => {
			setup();
			forestByDate['2024-07-01'] = { cover: 90, mask: forestMask(20) };
			forestByDate['2023-07-01'] = { cover: 40, mask: forestMask(0) };
		});

		it('troca por uma cena alternativa coerente do mesmo ano e avisa no plano', async () => {
			forestByDate['2023-07-15'] = { cover: 85, mask: forestMask(0) };

			await service.planSeries(SERIES_ID, 'c');

			const notes = mocks.series.savePlanOutcome.mock.calls[0]![1].summary.notes.join(' ');
			expect(notes).toContain('substituída pela cena de 2023-07-15');
		});

		it('sem alternativa coerente, restaura a original e pede cautela', async () => {
			forestByDate['2023-07-15'] = { cover: 30, mask: forestMask(0) };
			forestByDate['2023-08-01'] = { cover: 35, mask: forestMask(0) };

			await service.planSeries(SERIES_ID, 'c');

			const notes = mocks.series.savePlanOutcome.mock.calls[0]![1].summary.notes.join(' ');
			expect(notes).toContain('não houve cena alternativa coerente');
			expect(epochs.get(2023)).toMatchObject({ status: 'selected', forestCoverPct: '40' });
		});

		it('sem nenhuma outra cena no ano, também restaura a original', async () => {
			candidatesPerYear[2023] = 1;

			await service.planSeries(SERIES_ID, 'c');

			expect(mocks.series.savePlanOutcome.mock.calls[0]![1].summary.notes.join(' ')).toContain('não houve cena alternativa coerente');
		});

		// A busca de alternativa começa na 4ª consulta (as 3 primeiras são os anos 2024, 2023 e 2022)
		const firstAlternative = (behaviour: (call: number) => unknown) => {
			let call = 0;
			const original = mocks.scenes.searchWindow.getMockImplementation()!;
			mocks.scenes.searchWindow.mockImplementation(async (input: never) => {
				call += 1;
				return call <= 3 ? original(input) : behaviour(call);
			});
		};
		const restoredNote = () => mocks.series.savePlanOutcome.mock.calls[0]![1].summary.notes.join(' ');

		it('alternativa sem nenhum catálogo respondendo mantém a original', async () => {
			firstAlternative(() => ({ anyProviderSucceeded: false, candidates: [], evaluatedGroups: 0 }));

			await service.planSeries(SERIES_ID, 'c');

			expect(restoredNote()).toContain('não houve cena alternativa coerente');
		});

		it('alternativa só com cena inutilizável mantém a original', async () => {
			firstAlternative(() => ({
				anyProviderSucceeded: true, evaluatedGroups: 1,
				candidates: [{ provider: 'aws_earth_search', collection: 'c', itemIds: ['2023-07-15'], acquiredAt: '2023-07-15T10:00:00Z', aoiCloudPct: 90, aoiCoveragePct: 100 }],
			}));
			await service.planSeries(SERIES_ID, 'c');
			expect(restoredNote()).toContain('não houve cena alternativa coerente');
		});

		it('alternativa que falha ao confirmar no provedor mantém a original', async () => {
			let verified = 0;
			mocks.runs.verifySceneSelectionOnProvider.mockImplementation(async ({ selection }: { selection: { itemIds: string[] } }) => {
				verified += 1;
				if (verified > 3) throw new Error('provedor recusou');
				return { aoiCloudPct: 5, aoiCoveragePct: 100, sceneDate: selection.itemIds[0], items: [] };
			});

			await service.planSeries(SERIES_ID, 'c');

			expect(restoredNote()).toContain('não houve cena alternativa coerente');
		});

		it('alternativa numa estação que (pelo relógio) ainda não começou é descartada', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
			const original = mocks.scenes.searchWindow.getMockImplementation()!;
			let call = 0;
			mocks.scenes.searchWindow.mockImplementation(async (input: never) => {
				call += 1;
				// Depois que os três anos já tiveram a janela calculada, o relógio "volta" para antes da estação
				if (call === 3) vi.setSystemTime(new Date('2023-01-01T00:00:00Z'));
				return original(input);
			});

			await service.planSeries(SERIES_ID, 'c');

			expect(restoredNote()).toContain('não houve cena alternativa coerente');
		});

		it('época sem data de aquisição usa "?" no aviso', async () => {
			candidatesPerYear[2023] = 1;
			mocks.series.ensureEpoch.mockImplementation(async (_id: string, year: number) => {
				if (!epochs.has(year)) epochs.set(year, pendingEpoch(year));
				const epoch = epochs.get(year)!;
				return year === 2023 && epoch.status === 'selected' ? { ...epoch, acquiredAt: null } : epoch;
			});

			await service.planSeries(SERIES_ID, 'c');

			expect(mocks.series.savePlanOutcome.mock.calls[0]![1].summary.notes.join(' ')).toContain('(?)');
		});
	});
});

describe('consulta da série', () => {
	const found = (overrides: object = {}) => ({
		series: {
			id: SERIES_ID, caseId: CASE_ID, seriesNumber: 4, status: 'running', referenceYear: 2024, anchorYears: [], years: [2023, 2024], seasonStart: '06-01',
			seasonEnd: '09-30', providers: ['aws_earth_search'], maxGlobalCloudPct: '60', maxAoiCloudPct: '30', minAoiCoveragePct: '90',
			comparisonMode: 'consecutive', presetName: 'TECHNICAL_STANDARD', isCustomParams: false, engineVersion: '1', strategy: 'fixed_years',
			yearsBeforeClearing: 2, minGainPct: '5', minYear: 2016, planSummary: undefined, errorCode: null, errorDetail: null,
			queuedAt: new Date('2024-01-01T00:00:00Z'), plannedAt: new Date('2024-01-02T00:00:00Z'), finishedAt: new Date('2024-01-03T00:00:00Z'), ...overrides,
		},
		epochs: [
			{ id: 'e1', year: 2023, role: 'reference', provider: 'aws', acquiredAt: new Date('2023-07-01T00:00:00Z'), aoiCloudPct: '5', forestCoverPct: '80', forestInClearedPct: null, status: 'selected', aoiCoveragePct: '100', candidatesEvaluated: 2, rejectionReason: null, collection: 'c', itemIds: ['a'], forestValidPct: '99' },
			{ id: 'e2', year: 2024, role: undefined, provider: 'a,b "x"', acquiredAt: null, aoiCloudPct: null, forestCoverPct: null, forestInClearedPct: null, status: 'no_scene', aoiCoveragePct: null, candidatesEvaluated: 0, rejectionReason: 'x', collection: null, itemIds: null, forestValidPct: null },
		],
		runs: [
			{ runId: 'r1', version: 1, fromEpochId: 'e1', toEpochId: 'e2', status: 'frozen', errorCode: null, deforestationHa: '1.5', degradationHa: null, regrowthHa: '0', cloudMaskedHa: '0', dataQuality: { degraded: true } },
			{ runId: 'r2', version: 1, fromEpochId: null, toEpochId: null, status: 'failed', errorCode: 'E', deforestationHa: null, degradationHa: null, regrowthHa: null, cloudMaskedHa: null, dataQuality: null },
			{ runId: 'r3', version: 1, fromEpochId: 'e1', toEpochId: 'e2', status: 'queued', errorCode: null, deforestationHa: null, degradationHa: null, regrowthHa: null, cloudMaskedHa: null, dataQuality: null },
		],
		executorId: 'u1', executorFullName: 'Fulano', executorRegistrationCode: '1', ...overrides.constructor === Object ? {} : {},
	});

	it('monta o detalhe com o progresso das comparações e as datas formatadas', async () => {
		mocks.series.findDetailById.mockResolvedValue(found());

		const detail = await service.getSeriesById({ seriesId: SERIES_ID });

		expect(detail.progress).toEqual({ totalComparisons: 3, completed: 1, failed: 1, running: 1 });
		expect(detail.comparisons[1]).toMatchObject({ fromYear: 0, toYear: 0 });
		expect(detail.planSummary).toBeNull();
		expect(detail.epochs[1]!.role).toBeNull();
		expect(detail.plannedAt).toBe('2024-01-02T00:00:00.000Z');
	});

	it('série ainda sem planejamento nem fim mostra as datas como nulas', async () => {
		mocks.series.findDetailById.mockResolvedValue(found({ plannedAt: null, finishedAt: null, planSummary: { outcome: 'x', notes: ['a', 'b'] } }));

		const detail = await service.getSeriesById({ seriesId: SERIES_ID });

		expect(detail.plannedAt).toBeNull();
		expect(detail.finishedAt).toBeNull();
	});

	it('não encontra série inexistente', async () => {
		mocks.series.findDetailById.mockResolvedValue(null);

		await expect(service.getSeriesById({ seriesId: SERIES_ID })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('exporta o consolidado em CSV com o plano, escapando campos com separador', async () => {
		mocks.series.findDetailById.mockResolvedValue(found({ planSummary: { outcome: 'forest_found', notes: ['nota; com ponto e vírgula', 'e "aspas"'] } }));

		const exported = await service.exportSeriesCsv({ seriesId: SERIES_ID });

		expect(exported.filename).toBe('serie-4.csv');
		expect(exported.csv).toContain('# Plano: forest_found');
		expect(exported.csv).toContain('epoca;2023;');
		expect(exported.csv).toContain('"a,b ""x"""');
		expect(exported.csv).toContain('comparacao;;2023;2024');
		expect(exported.sha256).toHaveLength(64);

		mocks.series.findDetailById.mockResolvedValue(found({ planSummary: { outcome: 'x', notes: ['só texto'] } }));
		expect((await service.exportSeriesCsv({ seriesId: SERIES_ID })).csv).toContain('# Plano: x - só texto');
	});

	it('lista as séries de um caso com o progresso de cada uma', async () => {
		mocks.series.listByCase.mockResolvedValue([
			{
				series: { id: SERIES_ID, seriesNumber: 1, status: 'running', referenceYear: 2024, years: [2023, 2024], queuedAt: new Date('2024-01-01T00:00:00Z') },
				agg: { total: 5, active: 2, failed: 1 },
			},
		]);

		const list = await service.listSeriesByCase({ caseId: CASE_ID });

		expect(list.items[0]!.progress).toEqual({ totalComparisons: 5, completed: 2, failed: 1, running: 2 });
	});
});
