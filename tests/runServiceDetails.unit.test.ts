import { beforeEach, describe, expect, it, vi } from 'vitest';
import runRepository from '../src/repository/runRepository.js';
import runService, { computeSeasonalityWarning } from '../src/service/runService.js';

// Repositórios de mentira: aqui se conferem os valores padrão e os erros de "não encontrado" do serviço de execuções
vi.mock('../src/config/dbConfig.js', () => ({
	withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
}));
vi.mock('../src/repository/auditRepository.js', () => ({ default: { insert: vi.fn() } }));
vi.mock('../src/repository/cartographyRepository.js', () => ({ default: {} }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: {} }));
vi.mock('../src/repository/runEventsRepository.js', () => ({
	default: {
		acquireUserSseSlot: vi.fn(() => () => undefined),
		subscribeRunChannel: vi.fn(),
		formatSseFrame: vi.fn((_id: string, _event: string, data: unknown) => JSON.stringify(data)),
		nextEventId: vi.fn(() => 'evt-1'),
	},
	isTerminalSseEvent: () => false,
}));
vi.mock('../src/repository/runRepository.js', () => ({
	default: {
		findDetailById: vi.fn(),
		findSnapshotById: vi.fn(),
		findFeaturesByRun: vi.fn(),
		lockRunForReview: vi.fn(),
		findFeatureByIdInRun: vi.fn(),
	},
}));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: {} }));

const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const FEATURE_ID = '2d3d8f50-7c3c-4e75-9f7d-8e7e2c5a4c32';
const ACTOR = { id: 'user-1', role: 'analyst' } as never;
const CLIENT = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr-1' } as never;

describe('alerta de sazonalidade', () => {
	it('29 de fevereiro em ano não bissexto usa o dia 28 na comparação', () => {
		// Duas datas a menos de 60 dias de distância, uma delas em 29/02 e a outra em ano comum
		expect(computeSeasonalityWarning('2024-02-29T12:00:00Z', '2025-02-28T12:00:00Z')).toBe(false);
		expect(computeSeasonalityWarning('2024-02-29T12:00:00Z', '2025-08-28T12:00:00Z')).toBe(true);
	});

	it('fevereiro fora do dia 29 não é ajustado', () => {
		expect(computeSeasonalityWarning('2024-02-15T12:00:00Z', '2025-02-15T12:00:00Z')).toBe(false);
	});

	it('anos de século só são bissextos quando divisíveis por 400 (2000 sim, 2100 não)', () => {
		expect(computeSeasonalityWarning('2000-02-29T12:00:00Z', '2000-03-01T12:00:00Z')).toBe(false);
		expect(computeSeasonalityWarning('2096-02-29T12:00:00Z', '2100-02-28T12:00:00Z')).toBe(false);
	});

	it('29 de fevereiro em ano bissexto mantém o dia 29', () => {
		expect(computeSeasonalityWarning('2024-02-29T12:00:00Z', '2028-02-29T12:00:00Z')).toBe(false);
	});
});

describe('detalhe da execução', () => {
	beforeEach(() => vi.clearAllMocks());

	const runRow = (t0Meta: unknown, t1Meta: unknown) => ({
		id: RUN_ID, caseId: 'case-1', version: 1, status: 'ready_for_review',
		t0Provider: 'aws_earth_search', t0Collection: 'sentinel-2-l2a', t0ItemIds: ['a', 'b'], t0AcquiredAt: new Date('2024-06-10T13:00:00Z'), t0CloudPctAoi: '5', t0StacMetadata: t0Meta,
		t1Provider: 'aws_earth_search', t1Collection: 'sentinel-2-l2a', t1ItemIds: ['c'], t1AcquiredAt: new Date('2025-06-10T13:00:00Z'), t1CloudPctAoi: '7', t1StacMetadata: t1Meta,
		seasonalityWarning: false, presetName: 'TECHNICAL_STANDARD', isCustomParams: false, algorithmParams: {}, engineVersion: 'teste', dataQuality: null,
		executorId: 'u1', executorFullName: 'Analista', executorRegistrationCode: 'ANA-1',
		errorCode: null, errorDetail: null, queuedAt: new Date('2025-06-11T10:00:00Z'), startedAt: null, finishedAt: null,
	});

	it('execução inexistente é recusada', async () => {
		vi.mocked(runRepository.findDetailById).mockResolvedValue(null as never);

		await expect(runService.getRunById({ runId: RUN_ID })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('metadados do STAC ausentes usam valores padrão (mosaico se há mais de uma cena, cobertura 100, nuvem da AOI)', async () => {
		vi.mocked(runRepository.findDetailById).mockResolvedValue({ runRow: runRow({}, {}), rasters: [], summary: {} } as never);

		const detail = await runService.getRunById({ runId: RUN_ID });

		expect(detail.t0).toMatchObject({ isMultiTile: true, aoiCoveragePct: 100, globalCloudPct: 5, processingBaseline: null, boaOffsetApplied: false });
		expect(detail.t1).toMatchObject({ isMultiTile: false, aoiCoveragePct: 100, globalCloudPct: 7 });
		expect(detail.startedAt).toBeNull();
		expect(detail.exportFailure).toBeNull();
	});

	it('metadados do STAC gravados têm prioridade sobre os padrões; falha de exportação é exposta', async () => {
		const meta = { isMultiTile: false, aoiCoveragePct: 88, globalCloudPct: 12, processingBaseline: '05.11', boaOffsetApplied: true };
		const row = { ...runRow(meta, meta), errorCode: 'ERR_EXPORT', errorDetail: 'falhou', startedAt: new Date('2025-06-11T10:01:00Z'), finishedAt: new Date('2025-06-11T10:05:00Z') };
		vi.mocked(runRepository.findDetailById).mockResolvedValue({ runRow: row, rasters: [], summary: {} } as never);

		const detail = await runService.getRunById({ runId: RUN_ID });

		expect(detail.t0).toMatchObject({ isMultiTile: false, aoiCoveragePct: 88, globalCloudPct: 12, processingBaseline: '05.11', boaOffsetApplied: true });
		expect(detail.exportFailure).toEqual({ errorCode: 'ERR_EXPORT', errorDetail: 'falhou' });
		expect(detail.startedAt).toBe('2025-06-11T10:01:00.000Z');
	});
});

describe('lista de feições da execução', () => {
	beforeEach(() => vi.clearAllMocks());

	const featureRow = (overrides: Record<string, unknown> = {}) => ({
		id: FEATURE_ID, runId: RUN_ID, featureSequence: 1, featureClass: 'deforestation', areaHa: '1', pixelCount: 100,
		meanNdviT0: '0.8', meanNdviT1: '0.2', meanDeltaNdvi: '-0.6', centroidLat: '-12.7', centroidLon: '-60.1', centroidUtmE: '1', centroidUtmN: '2',
		reviewStatus: 'auto_detected', dismissalReason: null, reviewedAt: null, originalAreaHa: null, originalGeomGeoJson: null, adjustedAt: null,
		createdAt: new Date('2025-06-11T10:00:00Z'), geomGeoJson: { type: 'Polygon', coordinates: [] },
		reviewerId: null, reviewerFullName: null, reviewerRegistrationCode: null, ...overrides,
	});

	it('execução inexistente é recusada', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue(null as never);

		await expect(runService.listRunFeatures({ runId: RUN_ID }, {})).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('filtro "all" não filtra; revisor sem nome ou matrícula aparece com texto vazio', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ id: RUN_ID } as never);
		vi.mocked(runRepository.findFeaturesByRun).mockResolvedValue({
			total: 1,
			rows: [featureRow({ reviewerId: 'rev-1', reviewStatus: 'confirmed', reviewedAt: new Date('2025-06-12T10:00:00Z') })],
		} as never);

		const result = await runService.listRunFeatures({ runId: RUN_ID }, { reviewStatus: 'all', class: 'all', format: 'json' });

		expect(vi.mocked(runRepository.findFeaturesByRun).mock.calls[0]![0]).toMatchObject({ reviewStatus: undefined, featureClass: undefined });
		expect(result).toMatchObject({ items: [{ reviewedBy: { id: 'rev-1', fullName: '', registrationCode: '' } }] });
	});

	it('sem filtros nem formato informados, usa os padrões; filtros específicos são repassados', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ id: RUN_ID } as never);
		vi.mocked(runRepository.findFeaturesByRun).mockResolvedValue({ total: 0, rows: [] } as never);

		await runService.listRunFeatures({ runId: RUN_ID }, undefined);
		await runService.listRunFeatures({ runId: RUN_ID }, { reviewStatus: 'confirmed', class: 'degradation' });

		expect(vi.mocked(runRepository.findFeaturesByRun).mock.calls[1]![0]).toMatchObject({ reviewStatus: 'confirmed', featureClass: 'degradation' });
	});

	it('formato GeoJSON devolve uma coleção com as propriedades de cada feição', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ id: RUN_ID } as never);
		vi.mocked(runRepository.findFeaturesByRun).mockResolvedValue({ total: 1, rows: [featureRow()] } as never);

		const result = await runService.listRunFeatures({ runId: RUN_ID }, { format: 'geojson' });

		expect(result).toMatchObject({ type: 'FeatureCollection', features: [{ type: 'Feature', id: FEATURE_ID, properties: { label: 'P1' } }] });
	});
});

describe('revisão de feição', () => {
	it('feição que não pertence à execução é recusada', async () => {
		vi.mocked(runRepository.lockRunForReview).mockResolvedValue({ status: 'ready_for_review' } as never);
		vi.mocked(runRepository.findFeatureByIdInRun).mockResolvedValue(null as never);

		await expect(
			runService.reviewFeature({ runId: RUN_ID, featureId: FEATURE_ID }, { reviewStatus: 'confirmed' }, ACTOR, CLIENT),
		).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});
});

describe('motivo do descarte na revisão', () => {
	it('motivo nulo ou ausente em feição confirmada é aceito; descarte exige motivo com 15 caracteres', async () => {
		vi.mocked(runRepository.lockRunForReview).mockResolvedValue({ status: 'ready_for_review' } as never);
		vi.mocked(runRepository.findFeatureByIdInRun).mockResolvedValue(null as never);
		const review = (body: Record<string, unknown>) => runService.reviewFeature({ runId: RUN_ID, featureId: FEATURE_ID }, body, ACTOR, CLIENT);

		await expect(review({ reviewStatus: 'confirmed', dismissalReason: null })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		await expect(review({ reviewStatus: 'confirmed', dismissalReason: '  curto  ' })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		await expect(review({ reviewStatus: 'dismissed_noise' })).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
		await expect(review({ reviewStatus: 'dismissed_noise', dismissalReason: 'curto' })).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
	});
});

describe('quadro inicial do fluxo de eventos de uma execução terminada', () => {
	const open = async (snapshot: Record<string, unknown>) => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ id: RUN_ID, status: 'ready_for_review', ...snapshot } as never);
		const { stream } = await runService.openRunEventsStream({ runId: RUN_ID }, {}, ACTOR);
		return JSON.parse(String(stream.read())) as { updatedAt: string };
	};

	it('a data do quadro é a de término; sem ela, a de início; sem as duas, a da entrada na fila', async () => {
		const finished = await open({ finishedAt: new Date('2025-06-11T10:05:00Z'), startedAt: new Date('2025-06-11T10:01:00Z'), queuedAt: new Date('2025-06-11T10:00:00Z') });
		const started = await open({ finishedAt: null, startedAt: new Date('2025-06-11T10:01:00Z'), queuedAt: new Date('2025-06-11T10:00:00Z') });
		const queued = await open({ finishedAt: null, startedAt: null, queuedAt: new Date('2025-06-11T10:00:00Z') });

		expect([finished.updatedAt, started.updatedAt, queued.updatedAt]).toEqual([
			'2025-06-11T10:05:00.000Z',
			'2025-06-11T10:01:00.000Z',
			'2025-06-11T10:00:00.000Z',
		]);
	});
});
