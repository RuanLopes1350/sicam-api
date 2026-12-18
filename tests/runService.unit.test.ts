import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import cartographyRepository from '../src/repository/cartographyRepository.js';
import caseRepository from '../src/repository/caseRepository.js';
import runEventsRepository from '../src/repository/runEventsRepository.js';
import runRepository from '../src/repository/runRepository.js';
import { storageRepository } from '../src/repository/storageRepository.js';
import { RunService } from '../src/service/runService.js';
import { discoverLocalWaybackVintages } from '../src/utils/geo/waybackClient.js';
import { DomainError } from '../src/utils/helpers/domainError.js';

// Os repositórios e a rede são trocados por funções de mentira: aqui só a regra do serviço é testada
vi.mock('../src/config/dbConfig.js', () => ({
	withTransaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
}));
vi.mock('../src/repository/auditRepository.js', () => ({ default: { insert: vi.fn() } }));
vi.mock('../src/repository/cartographyRepository.js', () => ({ default: { findCartographyRunBundle: vi.fn() } }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: { findSpatialEnvelopeById: vi.fn() } }));
vi.mock('../src/repository/runEventsRepository.js', () => ({
	default: {
		enqueueGeoAnalysisJob: vi.fn(),
		acquireUserSseSlot: vi.fn(),
		subscribeRunChannel: vi.fn(),
		formatSseFrame: vi.fn((id: string, event: string) => `id: ${id}\nevent: ${event}\n\n`),
		nextEventId: vi.fn(() => 'evt-1'),
	},
	isTerminalSseEvent: (event: string) => event === 'run.ready_for_review',
}));
vi.mock('../src/repository/runRepository.js', () => ({
	default: {
		findRasterAsset: vi.fn(),
		countActiveRunsByUser: vi.fn(),
		lockUserAndCaseForRun: vi.fn(),
		getNextVersionForCase: vi.fn(),
		createRun: vi.fn(),
		attachBullmqJobId: vi.fn(),
		markRunFailed: vi.fn(),
		findSnapshotById: vi.fn(),
	},
}));
vi.mock('../src/repository/storageRepository.js', () => ({ storageRepository: { getPrivateObjectStream: vi.fn() } }));
vi.mock('../src/utils/geo/core/rasterRenderer.js', () => ({ upscaleEvidencePngProgressively: vi.fn(async () => Buffer.from('grande')) }));
vi.mock('../src/utils/geo/waybackClient.js', () => ({
	discoverLocalWaybackVintages: vi.fn(),
	selectBestWaybackPair: vi.fn(() => ({ selectedT0: 10, selectedT1: 20 })),
}));

const RUN_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const CASE_ID = '1c2c7e4f-6b2b-4d64-8e6c-7d6d1b4f3b21';
const ACTOR = { id: 'user-1', role: 'analyst' } as never;
const CLIENT = { ipAddress: '127.0.0.1', userAgent: 'teste', correlationId: 'corr-1' } as never;
const AOI = { type: 'Polygon', coordinates: [[[-60.2, -12.7], [-60.1, -12.7], [-60.1, -12.6], [-60.2, -12.6], [-60.2, -12.7]]] } as never;
const AOI_BBOX: [number, number, number, number] = [-60.2, -12.7, -60.1, -12.6];

const stacItem = (id: string, overrides: Record<string, unknown> = {}) => ({
	id,
	provider: 'aws_earth_search',
	collection: 'sentinel-2-l2a',
	acquiredAt: '2025-06-10T13:00:00.000Z',
	passDateUtc: '2025-06-10',
	mgrsTile: '20LKP',
	globalCloudPct: 10,
	processingBaseline: '05.11',
	boaOffsetApplied: false,
	projEpsg: 32620,
	sclHref: 'https://s3.test/scl.tif',
	thumbnailHref: null,
	raw: { bbox: [-61, -13, -60, -12] },
	...overrides,
});
const SELECTION = { provider: 'aws_earth_search', collection: 'sentinel-2-l2a', itemIds: ['item-a'] } as never;

function buildService(overrides: Record<string, unknown> = {}) {
	// A cena base (item-a) é de 2024 e as demais de 2025, para a ordem T0 e T1 ficar válida
	const getItem = vi.fn(async ({ itemId }: { itemId: string }) =>
		stacItem(itemId, { acquiredAt: itemId === 'item-a' ? '2024-06-10T13:00:00.000Z' : '2025-06-10T13:00:00.000Z' }));
	const sclEvaluator = vi.fn(async () => ({ aoiCoveragePct: 95, aoiCloudPct: 3 }));
	const enqueueJobFn = vi.fn(async () => 'job-1');
	const service = new RunService({
		catalogAdapter: { getItem } as never,
		sclEvaluator: sclEvaluator as never,
		enqueueJobFn,
		heartbeatMs: 20,
		...overrides,
	});
	return { service, getItem, sclEvaluator, enqueueJobFn };
}

const verify = (service: RunService, selection = SELECTION, field: 't0' | 't1' = 't0') =>
	service.verifySceneSelectionOnProvider({ selection, field, aoiGeoJson: AOI, aoiBbox: AOI_BBOX, utmSrid: 31980 });

afterEach(() => vi.clearAllMocks());

describe('conferência das cenas no provedor', () => {
	it('junta várias cenas da mesma passagem em um mosaico e tira a média da nuvem', async () => {
		const { service, getItem } = buildService();
		getItem.mockImplementation(async ({ itemId }: { itemId: string }) =>
			stacItem(itemId, { globalCloudPct: itemId === 'item-b' ? 20 : 10, boaOffsetApplied: itemId === 'item-b', raw: { bbox: undefined } }));
		const meta = await verify(service, { ...(SELECTION as object), itemIds: ['item-b', 'item-a'] } as never);

		expect(meta.isMultiTile).toBe(true);
		expect(meta.globalCloudPct).toBe(15);
		expect(meta.boaOffsetApplied).toBe(true);
		expect(meta.items.map((item) => item.id)).toEqual(['item-a', 'item-b']);
	});

	it('cena sem informação de caixa ou com caixa incompleta vale como dentro da AOI', async () => {
		const { service, getItem } = buildService();
		getItem.mockResolvedValue(stacItem('item-a', { raw: { bbox: [1, 2] } }) as never);
		await expect(verify(service)).resolves.toBeTruthy();
		getItem.mockResolvedValue(stacItem('item-a', { raw: { bbox: [undefined, 2, 3, 4] } }) as never);
		await expect(verify(service)).resolves.toBeTruthy();
	});

	it('recusa cena fora da AOI', async () => {
		const { service, getItem } = buildService();
		getItem.mockResolvedValue(stacItem('item-a', { raw: { bbox: [10, 10, 11, 11] } }) as never);

		await expect(verify(service)).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});

	it('recusa mosaico com cenas de passagens diferentes', async () => {
		const { service, getItem } = buildService();
		getItem.mockImplementation(async ({ itemId }: { itemId: string }) =>
			stacItem(itemId, { acquiredAt: itemId === 'item-a' ? '2025-06-10T13:00:00.000Z' : '2025-06-11T13:00:00.000Z' }));

		await expect(verify(service, { ...(SELECTION as object), itemIds: ['item-a', 'item-b'] } as never)).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});

	it('recusa cena sem pixels válidos dentro da AOI', async () => {
		const { service, sclEvaluator } = buildService();
		sclEvaluator.mockResolvedValue({ aoiCoveragePct: 0, aoiCloudPct: 0 } as never);

		await expect(verify(service)).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
	});

	it('falha do provedor vira erro de indisponibilidade e abre o disjuntor; erro de regra passa direto', async () => {
		const { service, getItem } = buildService();
		getItem.mockRejectedValue(new Error('rede'));
		await expect(verify(service)).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });

		getItem.mockRejectedValue(new DomainError('ERR_STAC_ITEM_INVALID', 'item inválido'));
		await expect(verify(service)).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });

		getItem.mockRejectedValue(new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', 'fora'));
		await expect(verify(service)).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});

	it('troca os adaptadores de teste e reinicia o disjuntor', async () => {
		const { service } = buildService();
		const getItem = vi.fn(async () => stacItem('novo'));
		const sclEvaluator = vi.fn(async () => ({ aoiCoveragePct: 50, aoiCloudPct: 1 }));
		const enqueueJobFn = vi.fn(async () => 'job-x');
		service.setAdaptersForTesting({ catalogAdapter: { getItem } as never, sclEvaluator: sclEvaluator as never, heartbeatMs: 5, enqueueJobFn, resetBreaker: true });
		service.setAdaptersForTesting({});

		const meta = await verify(service);
		expect(meta.items[0]!.id).toBe('novo');
	});
});

describe('criação da execução', () => {
	const body = {
		presetName: 'TECHNICAL_STANDARD',
		t0: { provider: 'aws_earth_search', collection: 'sentinel-2-l2a', itemIds: ['item-a'] },
		t1: { provider: 'aws_earth_search', collection: 'sentinel-2-l2a', itemIds: ['item-b'] },
	};
	const meta = (acquiredAt: string) => ({ provider: 'aws_earth_search', collection: 'sentinel-2-l2a', acquiredAt, aoiCloudPct: 2, aoiCoveragePct: 99, globalCloudPct: 5, isMultiTile: false, processingBaseline: '05.11', boaOffsetApplied: false, items: [{ id: 'x' }] }) as never;
	const fromScenes = (service: RunService, overrides: Record<string, unknown> = {}) =>
		service.createRunFromVerifiedScenes({
			caseId: CASE_ID, actor: ACTOR, t0Meta: meta('2024-06-10T00:00:00.000Z'), t1Meta: meta('2025-06-10T00:00:00.000Z'),
			presetName: 'TECHNICAL_STANDARD', algorithmParams: {} as never, isCustomParams: false, enforceUserLimit: true, clientCtx: CLIENT, ...overrides,
		});

	beforeEach(() => {
		vi.mocked(caseRepository.findSpatialEnvelopeById).mockResolvedValue({ aoiGeoJson: AOI, bbox: AOI_BBOX, utmSrid: 31980 } as never);
		vi.mocked(runRepository.countActiveRunsByUser).mockResolvedValue(0);
		vi.mocked(runRepository.getNextVersionForCase).mockResolvedValue(3);
		vi.mocked(runRepository.createRun).mockResolvedValue({ id: RUN_ID, caseId: CASE_ID, version: 3, status: 'queued', seasonalityWarning: false } as never);
	});

	it('verifica as duas cenas, grava e enfileira o trabalho', async () => {
		const { service, enqueueJobFn } = buildService();
		const result = await service.createRun({ caseId: CASE_ID }, body, ACTOR, CLIENT);

		expect(result).toMatchObject({ runId: RUN_ID, version: 3, eventsUrl: `/api/v1/runs/${RUN_ID}/events` });
		expect(enqueueJobFn).toHaveBeenCalledWith({ runId: RUN_ID, caseId: CASE_ID, correlationId: 'corr-1' });
		expect(runRepository.attachBullmqJobId).toHaveBeenCalledWith(RUN_ID, 'job-1');
	});

	it('caso inexistente, limite de execuções e cenas fora de ordem são recusados', async () => {
		const { service } = buildService();
		vi.mocked(caseRepository.findSpatialEnvelopeById).mockResolvedValueOnce(null);
		await expect(service.createRun({ caseId: CASE_ID }, body, ACTOR, CLIENT)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });

		vi.mocked(runRepository.countActiveRunsByUser).mockResolvedValueOnce(env.MAX_ACTIVE_RUNS_PER_USER);
		await expect(service.createRun({ caseId: CASE_ID }, body, ACTOR, CLIENT)).rejects.toMatchObject({ errorCode: 'ERR_CONCURRENT_JOBS_LIMIT' });

		await expect(fromScenes(service, { t0Meta: meta('2025-06-10T00:00:00.000Z') })).rejects.toMatchObject({ errorCode: 'ERR_TEMPORAL_ORDER_INVALID' });
	});

	it('o limite também vale dentro da transação, a não ser em séries', async () => {
		const { service } = buildService();
		vi.mocked(runRepository.countActiveRunsByUser).mockResolvedValue(env.MAX_ACTIVE_RUNS_PER_USER);
		await expect(fromScenes(service)).rejects.toMatchObject({ errorCode: 'ERR_CONCURRENT_JOBS_LIMIT' });

		const result = await fromScenes(service, { enforceUserLimit: false, series: { seriesId: 's1', fromEpochId: 'e1', toEpochId: 'e2' } });
		expect(result.runId).toBe(RUN_ID);
		expect(vi.mocked(runRepository.createRun).mock.calls.at(-1)![0]).toMatchObject({ seriesId: 's1' });
	});

	it('falha ao enfileirar marca a execução como falha e avisa o operador', async () => {
		const { service, enqueueJobFn } = buildService();
		enqueueJobFn.mockRejectedValueOnce(new Error('redis fora'));
		await expect(fromScenes(service)).rejects.toMatchObject({ errorCode: 'ERR_SERVICE_UNAVAILABLE' });
		expect(runRepository.markRunFailed).toHaveBeenCalledWith(RUN_ID, 'ERR_QUEUE_ENQUEUE_FAILED', expect.any(String));

		enqueueJobFn.mockRejectedValueOnce(new DomainError('ERR_CONCURRENT_JOBS_LIMIT', 'fila cheia'));
		await expect(fromScenes(service)).rejects.toMatchObject({ errorCode: 'ERR_CONCURRENT_JOBS_LIMIT' });
	});

	it('o serviço padrão enfileira pelo repositório de eventos', async () => {
		vi.mocked(runEventsRepository.enqueueGeoAnalysisJob).mockResolvedValue('job-padrao');
		const service = new RunService();
		await service.createRunFromVerifiedScenes({
			caseId: CASE_ID, actor: ACTOR, t0Meta: meta('2024-06-10T00:00:00.000Z'), t1Meta: meta('2025-06-10T00:00:00.000Z'),
			presetName: 'TECHNICAL_STANDARD', algorithmParams: {} as never, isCustomParams: false, enforceUserLimit: false, clientCtx: CLIENT,
		});

		expect(runRepository.attachBullmqJobId).toHaveBeenCalledWith(RUN_ID, 'job-padrao');
	});
});

describe('imagens de evidência', () => {
	const asset = { sha256: 'abc', mimeType: 'image/png', sizeBytes: 10, storageKey: 'k', storageBucket: 'b' };
	const streamOf = (text: string) => ({ stream: Readable.from([Buffer.from(text)]) });
	const params = { runId: RUN_ID, assetType: 't0_rgb' };

	it('evidência inexistente é recusada', async () => {
		vi.mocked(runRepository.findRasterAsset).mockResolvedValue(null);
		await expect(buildService().service.getRasterAssetStream(params)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('responde 304 quando o navegador já tem a imagem (com e sem ampliação)', async () => {
		vi.mocked(runRepository.findRasterAsset).mockResolvedValue(asset as never);
		const { service } = buildService();

		expect(await service.getRasterAssetStream(params, 'W/"abc"')).toMatchObject({ notModified: true, etag: '"abc"' });
		expect(await service.getRasterAssetStream(params, 'abc')).toMatchObject({ notModified: true });
		expect(await service.getRasterAssetStream(params, '"abc-u4"', { upscale: '4' })).toMatchObject({ notModified: true, etag: '"abc-u4"' });
	});

	it('entrega a imagem original quando não há ampliação, mesmo com ETag diferente', async () => {
		vi.mocked(runRepository.findRasterAsset).mockResolvedValue(asset as never);
		vi.mocked(storageRepository.getPrivateObjectStream).mockResolvedValue(streamOf('png') as never);
		const result = await buildService().service.getRasterAssetStream(params, '"outro"');

		expect(result).toMatchObject({ notModified: false, sizeBytes: 10 });
	});

	it('amplia a imagem quando pedido', async () => {
		vi.mocked(runRepository.findRasterAsset).mockResolvedValue(asset as never);
		vi.mocked(storageRepository.getPrivateObjectStream).mockResolvedValue({ stream: Readable.from(['texto', Buffer.from('bytes')]) } as never);
		const result = await buildService().service.getRasterAssetStream(params, undefined, { upscale: '4' });

		expect(result).toMatchObject({ notModified: false, sizeBytes: 6, etag: '"abc-u4"' });
	});
});

describe('linha do tempo Wayback', () => {
	const bundle = { runId: RUN_ID, aoiCenterLonLat: [-60.1, -12.6], t0AcquiredAt: '2020-01-01', t1AcquiredAt: '2025-01-01' };

	it('execução inexistente é recusada', async () => {
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValue(null);
		await expect(buildService().service.getRunWaybackTimeline({ runId: RUN_ID })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it('desligado por configuração devolve lista vazia', async () => {
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValue(bundle as never);
		const original = env.ENABLE_WAYBACK_HIRES;
		(env as { ENABLE_WAYBACK_HIRES: boolean }).ENABLE_WAYBACK_HIRES = false;
		try {
			expect(await buildService().service.getRunWaybackTimeline({ runId: RUN_ID })).toMatchObject({ vintages: [], maxZoom: 17 });
		} finally {
			(env as { ENABLE_WAYBACK_HIRES: boolean }).ENABLE_WAYBACK_HIRES = original;
		}
	});

	it('ligado devolve as safras e o par escolhido; se o catálogo cai devolve vazio', async () => {
		vi.mocked(cartographyRepository.findCartographyRunBundle).mockResolvedValue(bundle as never);
		const original = env.ENABLE_WAYBACK_HIRES;
		(env as { ENABLE_WAYBACK_HIRES: boolean }).ENABLE_WAYBACK_HIRES = true;
		try {
			vi.mocked(discoverLocalWaybackVintages).mockResolvedValueOnce({ maxZoom: 19, vintages: [{ releaseNum: 10 }] } as never);
			expect(await buildService().service.getRunWaybackTimeline({ runId: RUN_ID })).toMatchObject({ maxZoom: 19, selectedT0: 10, selectedT1: 20 });

			vi.mocked(discoverLocalWaybackVintages).mockRejectedValueOnce(new Error('fora do ar'));
			expect(await buildService().service.getRunWaybackTimeline({ runId: RUN_ID })).toMatchObject({ vintages: [], selectedT0: null });
		} finally {
			(env as { ENABLE_WAYBACK_HIRES: boolean }).ENABLE_WAYBACK_HIRES = original;
		}
	});
});

describe('fluxo de eventos em tempo real', () => {
	const snapshot = (status: string) => ({ status, queuedAt: new Date('2026-01-01T00:00:00Z'), startedAt: new Date('2026-01-01T00:01:00Z'), finishedAt: null });
	const release = vi.fn();
	let publish: (envelope: { id: string; event: string; data: unknown }) => void = () => undefined;
	const close = vi.fn(async () => undefined);

	beforeEach(() => {
		vi.mocked(runEventsRepository.acquireUserSseSlot).mockReturnValue(release);
		vi.mocked(runEventsRepository.subscribeRunChannel).mockImplementation((async (_runId: string, handler: typeof publish) => {
			publish = handler;
			return { close };
		}) as never);
	});

	const readAll = (stream: PassThrough) => {
		const chunks: string[] = [];
		stream.on('data', (chunk) => chunks.push(String(chunk)));
		return chunks;
	};

	it('execução inexistente é recusada', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue(null);
		await expect(buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR)).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
	});

	it.each(['queued', 'fetching_bands', 'processing_ndvi', 'vectorizing', 'ready_for_review', 'exporting', 'frozen', 'failed'])('descreve a etapa %s no primeiro quadro', async (status) => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue(snapshot(status) as never);
		const { stream, cleanup } = await buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR);
		const chunks = readAll(stream);
		await new Promise((resolve) => setImmediate(resolve));
		await cleanup();

		expect(chunks.join('')).toContain('event: snapshot');
	});

	it('execução já terminada manda só o quadro inicial e fecha', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ ...snapshot('frozen'), startedAt: null, finishedAt: new Date('2026-01-02T00:00:00Z') } as never);
		const { stream, cleanup } = await buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR);
		const chunks = readAll(stream);
		await new Promise((resolve) => setImmediate(resolve));
		await cleanup();

		expect(chunks.join('')).toContain('event: snapshot');
		expect(stream.writableEnded).toBe(true);
		expect(release).toHaveBeenCalled();
	});

	it('execução em andamento entrega o quadro, os eventos guardados, o batimento e fecha no evento final', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue({ ...snapshot('processing_ndvi'), startedAt: null } as never);
		vi.mocked(runEventsRepository.subscribeRunChannel).mockImplementation((async (_runId: string, handler: typeof publish) => {
			publish = handler;
			// Evento que chega antes do quadro inicial fica guardado e sai logo depois dele
			handler({ id: 'e0', event: 'progress', data: {} });
			return { close };
		}) as never);
		const { stream } = await buildService().service.openRunEventsStream({ runId: RUN_ID }, {}, ACTOR);
		const chunks = readAll(stream);
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(chunks.join('')).toContain('event: progress');
		expect(chunks.join('')).toContain(': ping');

		publish({ id: 'e1', event: 'run.ready_for_review', data: {} });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(stream.writableEnded).toBe(true);
		publish({ id: 'e2', event: 'progress', data: {} });
		expect(close).toHaveBeenCalled();
	});

	it('se a execução terminou entre a consulta e a assinatura, fecha logo depois do quadro', async () => {
		vi.mocked(runRepository.findSnapshotById)
			.mockResolvedValueOnce(snapshot('processing_ndvi') as never)
			.mockResolvedValueOnce(snapshot('ready_for_review') as never);
		const { stream } = await buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR);

		expect(stream.writableEnded).toBe(true);
	});

	it('se a segunda consulta não acha a execução, usa o quadro da primeira', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValueOnce(snapshot('queued') as never).mockResolvedValueOnce(null);
		const { stream, cleanup } = await buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR);
		await cleanup();
		await cleanup();

		expect(stream.writableEnded).toBe(true);
	});

	it('falha ao assinar libera a vaga e repassa o erro', async () => {
		vi.mocked(runRepository.findSnapshotById).mockResolvedValue(snapshot('queued') as never);
		vi.mocked(runEventsRepository.subscribeRunChannel).mockRejectedValue(new Error('redis fora'));

		await expect(buildService().service.openRunEventsStream({ runId: RUN_ID }, undefined, ACTOR)).rejects.toThrow('redis fora');
		expect(release).toHaveBeenCalled();
	});
});
