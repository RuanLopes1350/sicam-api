import { describe, expect, it, vi } from 'vitest';
import {
	assertValidStacItemId,
	detectBoaOffsetApplied,
	extractMgrsTile,
	extractProcessingBaseline,
	HttpStacCatalogAdapter,
	isPostBoaOffsetSentinel2Date,
	normalizeStacItem,
	type StacItemRaw,
} from '../src/utils/geo/stacClient.js';

const AWS = 'https://earth-search.aws.element84.com/v1';

function item(overrides: Partial<StacItemRaw> & { properties?: Record<string, unknown> } = {}): StacItemRaw {
	return {
		id: 'S2B_21LXH_20240716_0_L2A',
		collection: 'sentinel-2-l2a',
		properties: { datetime: '2024-07-16T14:00:00Z', 'eo:cloud_cover': 12.345, 'proj:epsg': 32721, ...overrides.properties },
		assets: overrides.assets ?? {
			scl: { href: `${AWS}/arquivos/scl.tif` },
			thumbnail: { href: `${AWS}/arquivos/miniatura.jpg` },
		},
	} as StacItemRaw;
}

describe('identificador de item STAC', () => {
	it('aceita ids normais e recusa vazios, longos ou com caracteres estranhos', () => {
		expect(assertValidStacItemId('  S2B_21LXH_20240716_0_L2A ')).toBe('S2B_21LXH_20240716_0_L2A');
		for (const bad of ['', '   ', 'a'.repeat(141), '../etc/passwd', 'a b']) {
			expect(() => assertValidStacItemId(bad)).toThrow(/inválido/);
		}
	});
});

describe('tile MGRS', () => {
	const withProps = (properties: Record<string, unknown>, id = 'sem-padrao') => ({ id, properties, assets: {} }) as unknown as StacItemRaw;

	it('lê do campo s2:mgrs_tile, do grid:code, das partes mgrs:* ou do id', () => {
		expect(extractMgrsTile(withProps({ 's2:mgrs_tile': ' 21lxh ' }))).toBe('21LXH');
		expect(extractMgrsTile(withProps({ 'grid:code': 'MGRS-20LQP' }))).toBe('20LQP');
		expect(extractMgrsTile(withProps({ 'mgrs:utm_zone': 20, 'mgrs:latitude_band': 'l', 'mgrs:grid_square': 'qp' }))).toBe('20LQP');
		expect(extractMgrsTile(withProps({ 'mgrs:utm_zone': '5', 'mgrs:latitude_band': 'L', 'mgrs:grid_square': 'QP' }))).toBe('5LQP');
		expect(extractMgrsTile(withProps({}, 'S2A_21LXH_20240716'))).toBe('21LXH');
		expect(extractMgrsTile(withProps({}, 'produto_T20LQP_20240716'))).toBe('20LQP');
	});

	it('sem nenhuma pista, devolve o próprio id', () => {
		expect(extractMgrsTile(withProps({ 's2:mgrs_tile': '   ', 'grid:code': 'OUTRO' }, 'desconhecido'))).toBe('desconhecido');
	});
});

describe('baseline de processamento e offset radiométrico', () => {
	const withProps = (properties: Record<string, unknown>, id = 'S2B_x', assets: StacItemRaw['assets'] = {}) =>
		({ id, properties, assets }) as unknown as StacItemRaw;

	it('baseline vem do texto, do número ou do id', () => {
		expect(extractProcessingBaseline(withProps({ 's2:processing_baseline': ' 05.10 ' }))).toBe('05.10');
		expect(extractProcessingBaseline(withProps({ 's2:processing_baseline': 4 }))).toBe('04.00');
		expect(extractProcessingBaseline(withProps({}, 'S2B_x_N0513_y'))).toBe('05.13');
		expect(extractProcessingBaseline(withProps({}))).toBeNull();
	});

	it('data de ativação do offset só vale para Sentinel-2 com data válida', () => {
		expect(isPostBoaOffsetSentinel2Date(withProps({ datetime: '2024-01-01T00:00:00Z' }))).toBe(true);
		expect(isPostBoaOffsetSentinel2Date(withProps({ datetime: '2021-01-01T00:00:00Z' }))).toBe(false);
		expect(isPostBoaOffsetSentinel2Date(withProps({ datetime: 'nao-e-data' }))).toBe(false);
		expect(isPostBoaOffsetSentinel2Date(withProps({ datetime: 5 }))).toBe(false);
		expect(isPostBoaOffsetSentinel2Date(withProps({ datetime: '2024-01-01T00:00:00Z' }, 'LANDSAT_x'))).toBe(false);
	});

	it('segue a ordem: marca do catálogo, offset da banda, baseline, data', () => {
		const flagTrue = withProps({ 'earthsearch:boa_offset_applied': true });
		const flagFalseOldBaseline = withProps({ 'earthsearch:boa_offset_applied': false, 's2:processing_baseline': '03.00' });
		const flagFalseNewBaseline = withProps({ 'earthsearch:boa_offset_applied': false, 's2:processing_baseline': '05.00' });
		const bandOffset = withProps({}, 'S2B_x', { red: { href: 'x', 'raster:bands': [{ offset: -0.1 }] } });
		const baselineOnly = withProps({ 's2:processing_baseline': '05.09' });
		const byDate = withProps({ datetime: '2024-05-01T00:00:00Z' });
		const nothing = withProps({ datetime: '2020-05-01T00:00:00Z' });

		expect(detectBoaOffsetApplied(flagTrue, 'aws_earth_search').boaOffsetApplied).toBe(true);
		expect(detectBoaOffsetApplied(flagFalseOldBaseline, 'aws_earth_search').boaOffsetApplied).toBe(false);
		expect(detectBoaOffsetApplied(flagFalseNewBaseline, 'aws_earth_search').boaOffsetApplied).toBe(true);
		expect(detectBoaOffsetApplied(bandOffset, 'aws_earth_search').boaOffsetApplied).toBe(true);
		expect(detectBoaOffsetApplied(baselineOnly, 'aws_earth_search').boaOffsetApplied).toBe(true);
		expect(detectBoaOffsetApplied(byDate, 'inpe_bdc').boaOffsetApplied).toBe(true);
		expect(detectBoaOffsetApplied(byDate, 'aws_earth_search').boaOffsetApplied).toBe(false);
		expect(detectBoaOffsetApplied(nothing, 'inpe_bdc').boaOffsetApplied).toBe(false);
	});
});

describe('normalização do item', () => {
	it('monta o item com nuvem arredondada, EPSG e miniatura', () => {
		const normalized = normalizeStacItem(item(), 'aws_earth_search')!;

		expect(normalized).toMatchObject({
			id: 'S2B_21LXH_20240716_0_L2A',
			collection: 'sentinel-2-l2a',
			passDateUtc: '2024-07-16',
			globalCloudPct: 12.35,
			projEpsg: 32721,
			mgrsTile: '21LXH',
			sclHref: `${AWS}/arquivos/scl.tif`,
			thumbnailHref: `${AWS}/arquivos/miniatura.jpg`,
		});
	});

	it('usa a coleção padrão, nuvem 100 quando não informada e EPSG nulo quando não é inteiro', () => {
		const raw = item({ properties: { 'eo:cloud_cover': 'muita', 'proj:epsg': 'x' } });
		(raw as { collection?: string }).collection = '  ';

		expect(normalizeStacItem(raw, 'aws_earth_search')).toMatchObject({ collection: 'sentinel-2-l2a', globalCloudPct: 100, projEpsg: null });
		expect(normalizeStacItem(item({ properties: { 'eo:cloud_cover': 250 } }), 'aws_earth_search')!.globalCloudPct).toBe(100);
	});

	it('descarta item sem data válida ou sem camada de classificação, e ignora miniatura fora da lista', () => {
		expect(normalizeStacItem(item({ properties: { datetime: 5 } }), 'aws_earth_search')).toBeNull();
		expect(normalizeStacItem(item({ properties: { datetime: 'ontem' } }), 'aws_earth_search')).toBeNull();
		expect(normalizeStacItem(item({ assets: { thumbnail: { href: `${AWS}/m.jpg` } } }), 'aws_earth_search')).toBeNull();

		const outsideThumb = item({ assets: { scl: { href: `${AWS}/scl.tif` }, thumbnail: { href: 'https://outro.com/m.jpg' } } });
		expect(normalizeStacItem(outsideThumb, 'aws_earth_search')!.thumbnailHref).toBeNull();
	});

	it('recusa camada de classificação fora da lista de domínios', () => {
		expect(() => normalizeStacItem(item({ assets: { scl: { href: 'https://outro.com/scl.tif' } } }), 'aws_earth_search')).toThrow(/whitelist/);
	});
});

describe('adaptador HTTP do catálogo', () => {
	const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

	function adapter(fetchFn: (url: string, init: RequestInit) => Promise<Response>) {
		return new HttpStacCatalogAdapter({
			fetchFn: fetchFn as unknown as typeof fetch,
			lookupFn: async () => [{ address: '200.1.1.1', family: 4 }],
			maxAttempts: 1,
		});
	}

	const search = { aoiGeoJson: { type: 'Polygon', coordinates: [] } as never, fromDate: '2024-06-01', toDate: '2024-09-30', maxGlobalCloudPct: 20 };

	it('busca cenas, filtra por nuvem e ignora itens que não servem', async () => {
		const fetchFn = vi.fn(async (_url: string, _init: RequestInit) =>
			jsonResponse({ features: [item(), item({ properties: { 'eo:cloud_cover': 90 } }), item({ properties: { datetime: 3 } })] }),
		);

		const items = await adapter(fetchFn).searchItems({ provider: 'aws_earth_search', ...search });
		const sent = JSON.parse(String(fetchFn.mock.calls[0]![1].body));

		expect(items).toHaveLength(1);
		expect(sent.query).toEqual({ 'eo:cloud_cover': { lte: 20 } });
		expect(sent.datetime).toBe('2024-06-01T00:00:00Z/2024-09-30T23:59:59Z');
	});

	it('no catálogo do INPE não manda filtro de nuvem, e resposta sem lista vira vazio', async () => {
		const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({}));

		expect(await adapter(fetchFn).searchItems({ provider: 'inpe_bdc', ...search })).toEqual([]);
		expect(JSON.parse(String(fetchFn.mock.calls[0]![1].body)).query).toBeUndefined();
	});

	it('erro HTTP na busca vira indisponibilidade do catálogo', async () => {
		await expect(adapter(async () => jsonResponse({}, 400)).searchItems({ provider: 'aws_earth_search', ...search })).rejects.toThrow(/status HTTP 400/);
	});

	it('lê um item pelo id e traduz os erros', async () => {
		const params = { provider: 'aws_earth_search' as const, collection: 'sentinel-2-l2a', itemId: 'S2B_21LXH_20240716_0_L2A' };

		expect((await adapter(async () => jsonResponse(item())).getItem(params)).passDateUtc).toBe('2024-07-16');
		await expect(adapter(async () => jsonResponse({}, 404)).getItem(params)).rejects.toThrow(/não encontrado/);
		await expect(adapter(async () => jsonResponse({}, 400)).getItem(params)).rejects.toThrow(/HTTP 400/);
		await expect(adapter(async () => jsonResponse(item({ properties: { datetime: 3 } }))).getItem(params)).rejects.toThrow(/obrigatórios ausentes/);
		await expect(adapter(async () => jsonResponse(item())).getItem({ ...params, itemId: '../x' })).rejects.toThrow(/inválido/);
	});

	it('baixa o arquivo de pré-visualização', async () => {
		const withType = async () => new Response('bytes', { headers: { 'content-type': 'image/png' } });
		const withoutType = async () => new Response(Buffer.from('bytes'));

		expect(await adapter(withType).fetchAssetBytes(`${AWS}/m.png`)).toMatchObject({ contentType: 'image/png' });
		expect((await adapter(withoutType).fetchAssetBytes(`${AWS}/m.png`)).contentType).toBe('image/jpeg');
		await expect(adapter(async () => jsonResponse({}, 500)).fetchAssetBytes(`${AWS}/m.png`)).rejects.toThrow(/HTTP 500/);
	});

	it('o adaptador também funciona sem opções', () => {
		expect(new HttpStacCatalogAdapter()).toBeInstanceOf(HttpStacCatalogAdapter);
	});
});
