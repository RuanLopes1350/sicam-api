import { importPKCS8, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/config/env.js';
import { evaluateSceneOverAoi, groupItemsIntoPassCandidates, SceneService, signScenePreviewToken, verifyScenePreviewToken } from '../src/service/sceneService.js';

// Banco, catálogo STAC, leitura das imagens e desenho da prévia são de mentira
const mocks = vi.hoisted(() => ({ cases: { findSpatialEnvelopeById: vi.fn() }, render: vi.fn() }));
vi.mock('../src/repository/caseRepository.js', () => ({ default: mocks.cases }));
vi.mock('../src/utils/geo/scenePreviewRenderer.js', () => ({ renderAoiCenteredScenePreview: mocks.render }));

const CASE_ID = '0b1b6d3e-5a1a-4c53-9d5b-6c5c0a3f2a10';
const envelope = { aoiGeoJson: {}, utmSrid: 31980 };

function stacItem(overrides: Record<string, unknown> = {}) {
	return {
		id: 'item-a', provider: 'aws_earth_search', collection: 'sentinel-2-l2a', passDateUtc: '2024-07-01', mgrsTile: '20LQL', processingBaseline: '05.10',
		globalCloudPct: 10, sclHref: 'https://x/scl.tif', projEpsg: 32720, acquiredAt: '2024-07-01T14:00:00Z', boaOffsetApplied: true,
		thumbnailHref: 'https://x/thumb.png', raw: { id: 'raw' }, ...overrides,
	} as never;
}

describe('token da prévia da cena', () => {
	it('assina e confere, usando só o item quando não há lista de itens', async () => {
		const token = await signScenePreviewToken({ caseId: CASE_ID, provider: 'aws_earth_search', collection: 'c', itemId: 'a' });
		expect(await verifyScenePreviewToken(token)).toMatchObject({ itemId: 'a', itemIds: ['a'] });

		const many = await signScenePreviewToken({ caseId: CASE_ID, provider: 'aws_earth_search', collection: 'c', itemId: 'a', itemIds: ['a', 'b'] });
		expect((await verifyScenePreviewToken(many)).itemIds).toEqual(['a', 'b']);

		const empty = await signScenePreviewToken({ caseId: CASE_ID, provider: 'aws_earth_search', collection: 'c', itemId: 'a', itemIds: [] });
		expect((await verifyScenePreviewToken(empty)).itemIds).toEqual(['a']);
	});

	it('recusa texto qualquer, token sem dados obrigatórios e lista de itens inútil usa só o item', async () => {
		await expect(verifyScenePreviewToken('lixo')).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });

		const key = await importPKCS8(env.JWT_PRIVATE_KEY_PEM, 'EdDSA');
		const forge = (claims: Record<string, unknown>) =>
			new SignJWT(claims).setProtectedHeader({ alg: 'EdDSA' }).setIssuer(env.JWT_ISSUER).setAudience('sicam-scene-preview').setExpirationTime('1h').sign(key);

		await expect(verifyScenePreviewToken(await forge({ caseId: CASE_ID }))).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });
		const whole = { caseId: CASE_ID, provider: 'aws_earth_search', collection: 'c', itemId: 'a' };
		expect((await verifyScenePreviewToken(await forge({ ...whole, itemIds: ['  ', 5, null] }))).itemIds).toEqual(['a']);
		expect((await verifyScenePreviewToken(await forge({ ...whole, itemIds: 'x' }))).itemIds).toEqual(['a']);
	});
});

describe('agrupamento das cenas por passagem', () => {
	it('junta tiles da mesma passagem, fica com a baseline mais nova e ordena pelas mais limpas', () => {
		const groups = groupItemsIntoPassCandidates([
			stacItem({ id: 'old', processingBaseline: '04.00', globalCloudPct: 50, passDateUtc: '2024-07-10' }),
			stacItem({ id: 'new', processingBaseline: '05.10', globalCloudPct: 50, passDateUtc: '2024-07-10' }),
			stacItem({ id: 'older-first', processingBaseline: '05.10', globalCloudPct: 50, passDateUtc: '2024-07-10' }),
			stacItem({ id: 'tie-a', processingBaseline: null, passDateUtc: '2024-07-05', mgrsTile: 'T1' }),
			stacItem({ id: 'tie-b', processingBaseline: null, passDateUtc: '2024-07-05', mgrsTile: 'T1' }),
			stacItem({ id: 'other-tile', processingBaseline: '05.10', passDateUtc: '2024-07-05', mgrsTile: 'T2', globalCloudPct: 30 }),
		]);

		expect(groups.map((group) => group.passDateUtc)).toEqual(['2024-07-05', '2024-07-10']);
		expect(groups[0]!.tiles.map((tile) => tile.id)).toEqual(['other-tile', 'tie-b']);
		expect(groups[1]!.tiles.map((tile) => tile.id)).toEqual(['older-first']);
		expect(groupItemsIntoPassCandidates([])).toEqual([]);
	});
});

describe('leitura de nuvem e fumaça', () => {
	it('quando a fumaça fica para depois, a resposta vem sem ela', async () => {
		const aoiGeoJson = { type: 'Polygon', coordinates: [[[-61.06, -11.45], [-61.05, -11.45], [-61.05, -11.44], [-61.06, -11.45]]] };

		const metrics = await evaluateSceneOverAoi({ aoiGeoJson: aoiGeoJson as never, utmSrid: 31980, sclTiles: [], skipHaze: true });

		expect(metrics).toEqual({ aoiCloudPct: 100, aoiCoveragePct: 0, hazy: null });
	});
});

describe('serviço de cenas', () => {
	let searchItems: ReturnType<typeof vi.fn>;
	let getItem: ReturnType<typeof vi.fn>;
	let fetchAssetBytes: ReturnType<typeof vi.fn>;
	let sclEvaluator: ReturnType<typeof vi.fn>;
	let service: SceneService;

	beforeEach(() => {
		searchItems = vi.fn(async () => [stacItem()]);
		getItem = vi.fn(async () => stacItem());
		fetchAssetBytes = vi.fn(async () => ({ contentType: 'image/png', buffer: Buffer.from('thumb') }));
		sclEvaluator = vi.fn(async () => ({ aoiCloudPct: 5, aoiCoveragePct: 100 }));
		service = new SceneService({ catalogAdapter: { searchItems, getItem, fetchAssetBytes } as never, sclEvaluator });
		mocks.cases.findSpatialEnvelopeById.mockResolvedValue(envelope);
	});
	afterEach(() => vi.clearAllMocks());

	const window = { from: '2024-06-01', to: '2024-07-31' };
	const search = (overrides: object = {}) =>
		service.searchWindow({ caseId: CASE_ID, envelope: envelope as never, window, providers: ['aws_earth_search'], maxGlobalCloudPct: 60, limit: 5, ...overrides });

	it('troca os adaptadores em teste e repõe o disjuntor, sem mexer no que não foi pedido', async () => {
		const other = vi.fn(async () => []);
		service.setAdaptersForTesting({ catalogAdapter: { searchItems: other } as never, sclEvaluator: vi.fn() as never, resetBreaker: true });
		service.setAdaptersForTesting({});

		await search();
		expect(other).toHaveBeenCalled();
		expect(new SceneService().setAdaptersForTesting({})).toBeUndefined();
	});

	it('descarta cenas sem cobertura da área ou cuja leitura falhou, e ordena por nuvem, cobertura e data', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
		searchItems.mockResolvedValue(ids.map((id, i) => stacItem({ id, sclHref: `https://x/${id}.tif`, passDateUtc: `2024-07-0${i + 1}`, mgrsTile: id, acquiredAt: `2024-07-0${i + 1}T10:00:00Z` })));
		// Resposta da leitura por cena: "e" não cobre a área e "f" falha
		const metrics: Record<string, { aoiCloudPct: number; aoiCoveragePct: number } | Error> = {
			a: { aoiCloudPct: 20, aoiCoveragePct: 100 }, b: { aoiCloudPct: 5, aoiCoveragePct: 90 }, c: { aoiCloudPct: 5, aoiCoveragePct: 100 },
			d: { aoiCloudPct: 5, aoiCoveragePct: 100 }, e: { aoiCloudPct: 1, aoiCoveragePct: 0 }, f: new Error('leitura falhou'),
		};
		sclEvaluator.mockImplementation(async ({ sclTiles }: { sclTiles: Array<{ href: string }> }) => {
			const answer = metrics[sclTiles[0]!.href.slice('https://x/'.length, -'.tif'.length)]!;
			if (answer instanceof Error) throw answer;
			return answer;
		});

		const result = await search({ limit: 10 });

		expect(result.anyProviderSucceeded).toBe(true);
		expect(result.candidates.map((candidate) => candidate.itemIds[0])).toEqual(['d', 'c', 'b', 'a']);
	});

	const passes = (ids: string[]) =>
		ids.map((id, i) => stacItem({ id, sclHref: `https://x/${id}.tif`, passDateUtc: `2024-07-${String(i + 1).padStart(2, '0')}`, mgrsTile: id, acquiredAt: `2024-07-${String(i + 1).padStart(2, '0')}T10:00:00Z` }));
	const sceneId = ({ sclTiles }: { sclTiles: Array<{ href: string }> }) => sclTiles[0]!.href.slice('https://x/'.length, -'.tif'.length);

	it('cena com fumaça vai para o fim, mesmo sem nuvem, e sai marcada', async () => {
		searchItems.mockResolvedValue(passes(['fumaca', 'limpa']));
		sclEvaluator.mockImplementation(async (params: { sclTiles: Array<{ href: string }> }) =>
			sceneId(params) === 'fumaca' ? { aoiCloudPct: 0, aoiCoveragePct: 100, hazy: true } : { aoiCloudPct: 12, aoiCoveragePct: 100, hazy: false },
		);

		const result = await search();

		expect(result.candidates.map((candidate) => [candidate.itemIds[0], candidate.hazy])).toEqual([['limpa', false], ['fumaca', true]]);
	});

	// Leitura de nuvem que deixa a fumaça para depois, como a de verdade quando se pede `skipHaze`
	const deferredHaze = (cloud: Record<string, number>) =>
		sclEvaluator.mockImplementation(async (params: { sclTiles: Array<{ href: string }>; skipHaze?: boolean }) => ({
			aoiCloudPct: cloud[sceneId(params)]!,
			aoiCoveragePct: 100,
			hazy: params.skipHaze ? null : false,
		}));
	const hazeOf = (answers: Record<string, boolean | Error>) =>
		vi.fn(async ({ items }: { items: Array<{ id: string }> }) => {
			const answer = answers[items[0]!.id]!;
			if (answer instanceof Error) throw answer;
			return answer;
		});

	it('quando só a melhor interessa, mede a fumaça das mais limpas e para ao achar uma que sirva', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
		searchItems.mockResolvedValue(passes(ids));
		deferredHaze({ a: 0, b: 1, c: 2, d: 3, e: 4, f: 5 });
		const hazeChecker = hazeOf({ a: true, b: false, c: false, d: false, e: true, f: true });
		service.setAdaptersForTesting({ hazeChecker: hazeChecker as never });

		const result = await search({ limit: 6, onlyNeedBest: {} });

		expect(result.candidates[0]!.itemIds[0]).toBe('b');
		expect(result.candidates.at(-1)).toMatchObject({ itemIds: ['a'], hazy: true });
		// Um grupo de quatro resolveu: "e" e "f" nem foram medidas
		expect(hazeChecker).toHaveBeenCalledTimes(4);
	});

	it('com as primeiras datas excluídas ou ilegíveis, segue medindo até achar outra', async () => {
		const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
		searchItems.mockResolvedValue(passes(ids));
		deferredHaze({ a: 0, b: 1, c: 2, d: 3, e: 4, f: 5 });
		const hazeChecker = hazeOf({ a: false, b: new Error('sem banda azul'), c: true, d: true, e: false, f: false });
		service.setAdaptersForTesting({ hazeChecker: hazeChecker as never });

		const result = await search({ limit: 6, onlyNeedBest: { excludeDates: new Set(['2024-07-01']) } });

		const usable = result.candidates.find((candidate) => candidate.itemIds[0] !== 'a' && !candidate.hazy);
		expect(usable!.itemIds[0]).toBe('e');
		expect(result.candidates.map((candidate) => candidate.itemIds[0])).not.toContain('b');
		expect(hazeChecker).toHaveBeenCalledTimes(6);
	});

	it('com fumaça em todas as primeiras, procura nas seguintes até achar uma sem', async () => {
		searchItems.mockResolvedValue(passes(['a', 'b', 'c', 'd', 'e']));
		sclEvaluator.mockImplementation(async (params: { sclTiles: Array<{ href: string }> }) => ({ aoiCloudPct: 0, aoiCoveragePct: 100, hazy: sceneId(params) !== 'c' }));

		// limit 1: os lotes são de 2 cenas
		const result = await search({ limit: 1 });

		expect(result.candidates.map((candidate) => candidate.itemIds[0])).toEqual(['c']);
		expect(result.evaluatedGroups).toBe(4);
		expect(sclEvaluator).toHaveBeenCalledTimes(4);
	});

	it('limita a quantidade devolvida e marca cena de vários tiles como mosaico', async () => {
		searchItems.mockResolvedValue([stacItem({ id: 'a', mgrsTile: 'T1' }), stacItem({ id: 'b', mgrsTile: 'T2', boaOffsetApplied: false })]);

		const result = await search({ limit: 1 });

		expect(result.candidates).toHaveLength(1);
		expect(result.candidates[0]).toMatchObject({ isMultiTile: true, itemIds: ['a', 'b'], boaOffsetApplied: true });
		expect(result.candidates[0]!.previewUrl).toContain(`/api/v1/cases/${CASE_ID}/scenes/preview?token=`);
	});

	it('desempata cenas com a mesma nuvem pela cobertura e pela data mais recente', async () => {
		searchItems.mockResolvedValue([
			stacItem({ id: 'a', passDateUtc: '2024-07-01', acquiredAt: '2024-07-01T10:00:00Z' }),
			stacItem({ id: 'b', passDateUtc: '2024-07-02', acquiredAt: '2024-07-02T10:00:00Z' }),
			stacItem({ id: 'c', passDateUtc: '2024-07-03', acquiredAt: '2024-07-03T10:00:00Z' }),
		]);
		const answers = [{ aoiCloudPct: 5, aoiCoveragePct: 90 }, { aoiCloudPct: 5, aoiCoveragePct: 100 }, { aoiCloudPct: 5, aoiCoveragePct: 100 }];
		sclEvaluator.mockImplementation(async () => answers.shift());

		const result = await search();

		expect(result.candidates.map((candidate) => candidate.aoiCoveragePct)).toEqual([100, 100, 90]);
		expect(result.candidates[0]!.acquiredAt > result.candidates[1]!.acquiredAt).toBe(true);
	});

	it('provedor que falha vira aviso (com ou sem mensagem) e o outro segue valendo', async () => {
		searchItems.mockImplementation(async ({ provider }: { provider: string }) => {
			if (provider === 'inpe_bdc') throw 'sem mensagem';
			return [stacItem()];
		});

		const result = await search({ providers: ['aws_earth_search', 'inpe_bdc', 'inpe_bdc'] });

		expect(result.providerWarnings).toEqual([expect.objectContaining({ provider: 'inpe_bdc', message: "Falha ao consultar o provedor 'inpe_bdc'." })]);
		expect(result.anyProviderSucceeded).toBe(true);

		searchItems.mockRejectedValue(new Error('catálogo fora do ar'));
		const allFailed = await search({ providers: ['inpe_bdc'] });
		expect(allFailed).toMatchObject({ anyProviderSucceeded: false, candidates: [] });
		expect(allFailed.providerWarnings[0]!.message).toBe('catálogo fora do ar');
	});

	describe('busca nas duas janelas', () => {
		const body = (overrides: object = {}) => ({
			t0Window: { from: '2020-06-01', to: '2020-07-31' }, t1Window: { from: '2024-06-01', to: '2024-07-31' },
			providers: ['aws_earth_search', 'inpe_bdc'], maxGlobalCloudPct: 60, limitPerWindow: 5, ...overrides,
		});

		it('junta as duas janelas e os avisos dos provedores', async () => {
			searchItems.mockImplementation(async ({ provider }: { provider: string }) => {
				if (provider === 'inpe_bdc') throw new Error('inpe fora do ar');
				return [stacItem()];
			});

			const result = await service.searchScenes({ caseId: CASE_ID }, body());

			expect(result.t0Candidates).toHaveLength(1);
			expect(result.t1Candidates).toHaveLength(1);
			expect(result.providerWarnings).toHaveLength(1);
		});

		it('recusa janela invertida, longa demais ou fora de ordem, e caso inexistente', async () => {
			await expect(service.searchScenes({ caseId: CASE_ID }, body({ t0Window: { from: '2020-07-31', to: '2020-06-01' } }))).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
			await expect(service.searchScenes({ caseId: CASE_ID }, body({ t0Window: { from: '2020-01-01', to: '2020-12-31' } }))).rejects.toMatchObject({ errorCode: 'ERR_VALIDATION_FAILED' });
			await expect(service.searchScenes({ caseId: CASE_ID }, body({ t1Window: { from: '2019-06-01', to: '2019-07-31' } }))).rejects.toMatchObject({ errorCode: 'ERR_TEMPORAL_ORDER_INVALID' });

			mocks.cases.findSpatialEnvelopeById.mockResolvedValueOnce(null);
			await expect(service.searchScenes({ caseId: CASE_ID }, body())).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		});

		it('avisa a indisponibilidade quando nenhum catálogo respondeu em nenhuma janela', async () => {
			searchItems.mockRejectedValue(new Error('fora do ar'));

			await expect(service.searchScenes({ caseId: CASE_ID }, body())).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
		});
	});

	describe('prévia da cena', () => {
		const tokenFor = (caseId = CASE_ID) => signScenePreviewToken({ caseId, provider: 'aws_earth_search', collection: 'c', itemId: 'item-a' });

		it('usa a prévia centrada na área quando ela existe', async () => {
			mocks.render.mockResolvedValue({ contentType: 'image/png', buffer: Buffer.from('centrada') });

			const result = await service.getScenePreview({ caseId: CASE_ID }, { token: await tokenFor() });

			expect(result.buffer.toString()).toBe('centrada');
		});

		it('cai para a miniatura do catálogo quando a prévia centrada não existe, falha ou o caso sumiu', async () => {
			const token = await tokenFor();
			mocks.render.mockResolvedValueOnce(null);
			expect((await service.getScenePreview({ caseId: CASE_ID }, { token })).buffer.toString()).toBe('thumb');

			mocks.render.mockRejectedValueOnce(new Error('sem bandas'));
			expect((await service.getScenePreview({ caseId: CASE_ID }, { token })).buffer.toString()).toBe('thumb');

			mocks.cases.findSpatialEnvelopeById.mockResolvedValueOnce(null);
			expect((await service.getScenePreview({ caseId: CASE_ID }, { token })).buffer.toString()).toBe('thumb');
		});

		it('recusa token de outro caso e item sem miniatura', async () => {
			await expect(service.getScenePreview({ caseId: CASE_ID }, { token: await tokenFor('99999999-5a1a-4c53-9d5b-6c5c0a3f2a10') })).rejects.toMatchObject({ errorCode: 'ERR_STAC_ITEM_INVALID' });

			mocks.render.mockResolvedValue(null);
			getItem.mockResolvedValue(stacItem({ thumbnailHref: null }));
			await expect(service.getScenePreview({ caseId: CASE_ID }, { token: await tokenFor() })).rejects.toMatchObject({ errorCode: 'ERR_RESOURCE_NOT_FOUND' });
		});
	});
});
