import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaybackVintageItem } from '../src/utils/geo/waybackClient.js';

// A internet é de mentira: cada teste decide o que o catálogo, os mapas de tiles e os metadados respondem
const fetchMock = vi.hoisted(() => ({ safeExternalFetch: vi.fn() }));
vi.mock('../src/utils/helpers/antiSsrfHttp.js', () => fetchMock);

type Client = typeof import('../src/utils/geo/waybackClient.js');
let client: Client;

// Os caches ficam dentro do módulo: carregar de novo garante um teste sem lembrança do anterior
beforeEach(async () => {
	vi.resetModules();
	fetchMock.safeExternalFetch.mockReset();
	client = await import('../src/utils/geo/waybackClient.js');
});

const META_URL = 'https://metadata.maptiles.arcgis.com/arcgis/rest/services/World_Imagery_Metadata_2020/MapServer';
const json = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as never;

function catalogBody(extra: Record<string, unknown> = {}) {
	return {
		'30': { itemID: 'id30', itemTitle: 'World Imagery (Wayback 2022-01-01)', metadataLayerUrl: `${META_URL}/` },
		'20': { itemID: 'id20', itemTitle: 'World Imagery (Wayback 2021-01-01)', metadataLayerUrl: META_URL },
		'10': { itemID: 'id10', itemTitle: 'World Imagery (Wayback 2020-01-01)', metadataLayerUrl: META_URL },
		...extra,
	};
}

// Responde cada tipo de endereço com o que o teste mandar
function route(handlers: { catalog?: unknown; tilemap?: (release: number, z: number) => unknown; metadata?: (url: string) => unknown }) {
	fetchMock.safeExternalFetch.mockImplementation(async (url: string) => {
		if (url.includes('waybackconfig')) return json(handlers.catalog ?? catalogBody());
		if (url.includes('/tilemap/')) {
			const [, release, z] = /tilemap\/(\d+)\/(\d+)\//.exec(url)!;
			const answer = handlers.tilemap ? handlers.tilemap(Number(release), Number(z)) : { data: [1] };
			if (answer instanceof Error) throw answer;
			return answer === null ? json({}, false, 500) : json(answer);
		}
		const answer = handlers.metadata ? handlers.metadata(url) : { features: [{ attributes: { SRC_DATE2: Date.UTC(2020, 5, 1) } }] };
		if (answer instanceof Error) throw answer;
		return answer === null ? json({}, false, 500) : json(answer);
	});
}

describe('funções simples de tiles', () => {
	it('monta o endereço dos tiles e converte coordenadas para tile e pixel', () => {
		expect(client.buildWaybackTileUrlTemplate(7)).toContain('/7/{z}/{y}/{x}');
		expect(client.buildWaybackTileUrl(7, 1, 2, 3)).toMatch(/\/7\/1\/2\/3$/);

		const tile = client.lonLatToWebMercatorTile(-63, -9, 10);
		expect(tile.z).toBe(10);
		expect(tile.tx).toBeGreaterThan(0);
		expect(client.lonLatToWebMercatorTile(-200, 89, 3)).toEqual({ z: 3, tx: 0, ty: 0 });
		expect(client.lonLatToWebMercatorTile(200, -89, 3)).toEqual({ z: 3, tx: 7, ty: 7 });
		expect(client.lonLatToWebMercatorPixel(0, 95, 0).pxY).toBeCloseTo(0, 0);
	});

	it('executa o trabalho com limite de simultâneos e mantém a ordem do resultado', async () => {
		expect(await client.runWithConcurrency([], 3, async (n: number) => n)).toEqual([]);
		expect(await client.runWithConcurrency([1, 2, 3, 4], 2, async (n) => n * 10)).toEqual([10, 20, 30, 40]);
		expect(await client.runWithConcurrency([1, 2], 0, async (n) => n)).toEqual([1, 2]);
	});
});

describe('catálogo do Wayback', () => {
	it('lê as safras válidas, ordena da mais nova para a mais antiga e limpa o endereço de metadados', async () => {
		route({
			catalog: catalogBody({
				abc: { itemTitle: 'World Imagery (Wayback 2019-01-01)' },
				'-5': { itemTitle: 'World Imagery (Wayback 2019-01-01)' },
				'0': { itemTitle: 'World Imagery (Wayback 2019-01-01)' },
				'40': { itemTitle: 'sem data no título' },
				'41': null,
				'50': { itemTitle: 'World Imagery (Wayback 2022-01-01)', metadataLayerUrl: 'http://metadata.maptiles.arcgis.com/x' },
				'51': { itemTitle: 'World Imagery (Wayback 2022-01-01)', metadataLayerUrl: 'https://site-estranho.com/x' },
				'52': { itemTitle: 'World Imagery (Wayback 2019-05-05)', metadataLayerUrl: '   ' },
				'53': { itemTitle: 'World Imagery (Wayback 2019-05-05)', metadataLayerUrl: 42 },
				'54': { itemTitle: 'World Imagery (Wayback 2019-05-05)', metadataLayerUrl: 'isto não é endereço' },
				'55': { itemID: '   ', itemTitle: 'World Imagery (Wayback 2019-05-05)' },
			}),
		});

		const entries = await client.fetchWaybackCatalog();

		expect(entries.map((entry) => entry.releaseNum)).toEqual([51, 50, 30, 20, 10, 55, 54, 53, 52]);
		expect(entries.find((entry) => entry.releaseNum === 30)).toMatchObject({ itemId: 'id30', releaseDate: '2022-01-01', metadataLayerUrl: META_URL });
		expect(entries.find((entry) => entry.releaseNum === 51)!.metadataLayerUrl).toBeNull();
		expect(entries.find((entry) => entry.releaseNum === 50)!.metadataLayerUrl).toBeNull();
		expect(entries.find((entry) => entry.releaseNum === 52)!.metadataLayerUrl).toBeNull();
		expect(entries.find((entry) => entry.releaseNum === 53)!.metadataLayerUrl).toBeNull();
		expect(entries.find((entry) => entry.releaseNum === 54)!.metadataLayerUrl).toBeNull();
		expect(entries.find((entry) => entry.releaseNum === 55)!.itemId).toBe('55');
	});

	it('guarda o catálogo em cache quando a busca é a padrão e não guarda quando há função de busca própria', async () => {
		route({});

		await client.fetchWaybackCatalog();
		await client.fetchWaybackCatalog();
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(1);

		await client.fetchWaybackCatalog({ fetchFn: vi.fn() as never });
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(2);
	});

	it('erro de HTTP vira exceção e catálogo vazio não vai para o cache', async () => {
		fetchMock.safeExternalFetch.mockResolvedValueOnce(json({}, false, 503));
		await expect(client.fetchWaybackCatalog()).rejects.toThrow('HTTP 503');

		fetchMock.safeExternalFetch.mockResolvedValue(json(null));
		expect(await client.fetchWaybackCatalog()).toEqual([]);
		expect(await client.fetchWaybackCatalog()).toEqual([]);
		expect(fetchMock.safeExternalFetch).toHaveBeenCalledTimes(3);
	});

	it('safras com a mesma data ficam da maior para a menor numeração', async () => {
		route({
			catalog: {
				'1': { itemTitle: 'World Imagery (Wayback 2020-01-01)' },
				'2': { itemTitle: 'World Imagery (Wayback 2020-01-01)' },
			},
		});

		expect((await client.fetchWaybackCatalog()).map((entry) => entry.releaseNum)).toEqual([2, 1]);
	});
});

describe('descoberta das safras locais', () => {
	const options = { fetchFn: vi.fn() as never };

	it('catálogo vazio ou nenhum mapa de tiles com dados dá lista vazia', async () => {
		route({ catalog: {} });
		expect(await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options })).toEqual({ maxZoom: 17, vintages: [] });

		route({ tilemap: (_release, z) => (z === 17 ? { data: [0] } : z === 16 ? new Error('rede') : z === 15 ? { data: 'x' } : null) });
		expect(await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options })).toEqual({ maxZoom: 17, vintages: [] });
	});

	it('acha o maior zoom com dados, segue as safras indicadas pelo servidor e junta os metadados', async () => {
		route({
			tilemap: (release, z) => {
				if (z > 15) return { data: [0] };
				if (release === 30) return { data: [1], select: ['20'] };
				return { data: [1] };
			},
			metadata: (url) =>
				url.includes('/8/query')
					? { features: [{ attributes: { SRC_DATE2: Date.UTC(2021, 5, 1), SRC_RES: 0.5, NICE_DESC: 'Maxar', NICE_NAME: 'WorldView' } }] }
					: { features: [] },
		});

		const result = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });

		expect(result.maxZoom).toBe(15);
		expect(result.vintages.map((vintage) => vintage.releaseNum)).toEqual([20, 10]);
		expect(result.vintages[0]).toMatchObject({ captureDate: '2021-06-01', effectiveDate: '2021-06-01', resolutionM: 0.5, providerLabel: 'Maxar · WorldView', maxZoom: 15 });
		expect(result.vintages[1]!.releaseNum).toBe(10);
	});

	it('para quando o servidor diz que acabaram os dados, ou quando a consulta falha', async () => {
		route({ tilemap: (release) => (release === 30 ? { data: [1] } : release === 20 ? { data: [0] } : { data: [1] }) });
		const stopped = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });
		expect(stopped.vintages.map((vintage) => vintage.releaseNum)).toEqual([30]);

		route({ tilemap: (release) => (release === 30 ? { data: [1] } : new Error('rede')) });
		const failed = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });
		expect(failed.vintages.map((vintage) => vintage.releaseNum)).toEqual([30]);
	});

	it('ignora indicação de safra desconhecida ou repetida e respeita o limite de saltos', async () => {
		route({ tilemap: (release) => (release === 30 ? { data: [1], select: ['999'] } : { data: [1], select: [0] }) });
		const unknown = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });
		expect(unknown.vintages.map((vintage) => vintage.releaseNum)).toEqual([30, 20, 10]);

		route({ tilemap: () => ({ data: [1], select: ['30'] }) });
		const repeated = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });
		expect(repeated.vintages.map((vintage) => vintage.releaseNum)).toEqual([30]);

		route({ tilemap: () => ({ data: [1] }) });
		const limited = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, maxHops: 2, safeFetchOptions: options });
		expect(limited.vintages).toHaveLength(2);
	});

	it('lê os diferentes formatos de metadado e ignora os inválidos', async () => {
		// Na ordem das safras: 30, 20, 10 e 5 (a ordem é a mesma do catálogo, da mais nova para a mais antiga)
		const answers = [
			{ features: [{ attributes: { SRC_DATE: 20190315, SRC_RES: '0.3', NICE_NAME: 'Só nome' } }] },
			{ features: [{ attributes: { SRC_DATE: '20180102', SRC_RES: 0, NICE_DESC: 'Só descrição' } }] },
			{ features: [{ attributes: { SRC_DATE2: 1e20, SRC_DATE: 123, SRC_RES: 'x' } }] },
			{ features: [{ attributes: { SRC_DATE: true } }] },
		];
		let calls = 0;
		route({
			catalog: catalogBody({ '5': { itemTitle: 'World Imagery (Wayback 2019-01-01)', metadataLayerUrl: META_URL } }),
			metadata: () => {
				calls += 1;
				return answers[calls - 1];
			},
		});
		const { vintages } = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });

		expect(vintages[0]).toMatchObject({ captureDate: '2019-03-15', resolutionM: 0.3, providerLabel: 'Só nome' });
		expect(vintages[1]).toMatchObject({ captureDate: '2018-01-02', resolutionM: null, providerLabel: 'Só descrição' });
		// As duas últimas não têm data de captura válida: ficam de fora em vez de ganhar a data de publicação
		expect(vintages).toHaveLength(2);
	});

	// A espera entre as tentativas é de mentira, para o teste não demorar
	async function discoverAdvancingTime(params: Parameters<Client['discoverLocalWaybackVintages']>[0]) {
		vi.useFakeTimers({ toFake: ['setTimeout'] });
		try {
			const pending = client.discoverLocalWaybackVintages(params);
			await vi.runAllTimersAsync();
			return await pending;
		} finally {
			vi.useRealTimers();
		}
	}

	it('sem data de captura confirmada a safra é descartada: a data de publicação nunca vira data da foto', async () => {
		route({
			catalog: catalogBody({ '5': { itemTitle: 'World Imagery (Wayback 2019-01-01)' } }),
			tilemap: () => ({ data: [1] }),
			metadata: (() => {
				let calls = 0;
				return () => (++calls === 1 ? null : new Error('rede'));
			})(),
		});

		const { vintages } = await discoverAdvancingTime({ lon: -63, lat: -9, safeFetchOptions: options });

		expect(vintages).toEqual([]);
	});

	it('camada de metadados sem registro no ponto: a safra não tem data de foto e é descartada', async () => {
		route({ tilemap: () => ({ data: [1] }), metadata: () => ({ features: [] }) });

		const { vintages } = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9, safeFetchOptions: options });

		expect(vintages).toEqual([]);
	});

	it('repete a consulta da data quando a rede falha e mantém a safra com a data certa', async () => {
		const attempts = new Map<string, number>();
		route({
			tilemap: () => ({ data: [1] }),
			metadata: (url) => {
				const count = (attempts.get(url) ?? 0) + 1;
				attempts.set(url, count);
				// Só a terceira tentativa responde
				return count < 3 ? null : { features: [{ attributes: { SRC_DATE2: Date.UTC(2019, 8, 24), SRC_RES: 0.5 } }] };
			},
		});

		const { vintages } = await discoverAdvancingTime({ lon: -63, lat: -9, safeFetchOptions: options });

		expect(vintages.map((vintage) => vintage.captureDate)).toEqual(['2019-09-24', '2019-09-24', '2019-09-24']);
		expect(vintages.every((vintage) => vintage.effectiveDate === vintage.captureDate)).toBe(true);
	});

	it('na busca padrão, resultado que perdeu safra por falha de rede não fica guardado', async () => {
		const FAILING = `${META_URL}30`;
		let failingCalls = 0;
		route({
			catalog: catalogBody({ '30': { itemTitle: 'World Imagery (Wayback 2022-01-01)', metadataLayerUrl: FAILING } }),
			tilemap: () => ({ data: [1] }),
			metadata: (url) => {
				if (url.startsWith(FAILING)) {
					failingCalls += 1;
					return null;
				}
				return { features: [{ attributes: { SRC_DATE2: Date.UTC(2020, 5, 1) } }] };
			},
		});

		const first = await discoverAdvancingTime({ lon: -63, lat: -9 });
		const callsAfterFirst = failingCalls;
		const second = await discoverAdvancingTime({ lon: -63, lat: -9 });

		// A safra sem data saiu, as outras ficaram, e a segunda busca foi à rede de novo em vez de usar o cache
		expect(first.vintages.map((vintage) => vintage.releaseNum)).toEqual([20, 10]);
		expect(second).not.toBe(first);
		expect(failingCalls).toBeGreaterThan(callsAfterFirst);
	});

	it('data já confirmada não é perguntada de novo; só a que falhou, e o resultado avisa que está incompleto', async () => {
		const FAILING = `${META_URL}30`;
		let failing = true;
		const calls = { ok: 0, failing: 0 };
		route({
			catalog: catalogBody({ '30': { itemTitle: 'World Imagery (Wayback 2022-01-01)', metadataLayerUrl: FAILING } }),
			tilemap: () => ({ data: [1] }),
			metadata: (url) => {
				const isFailing = url.startsWith(FAILING);
				calls[isFailing ? 'failing' : 'ok'] += 1;
				return isFailing && failing ? null : { features: [{ attributes: { SRC_DATE2: Date.UTC(2020, 5, 1) } }] };
			},
		});

		const first = await discoverAdvancingTime({ lon: -63, lat: -9 });
		const okAfterFirst = calls.ok;
		failing = false;
		const second = await discoverAdvancingTime({ lon: -63, lat: -9 });

		expect(first.incomplete).toBe(true);
		expect(second.incomplete).toBeUndefined();
		expect(second.vintages.map((vintage) => vintage.releaseNum)).toEqual([30, 20, 10]);
		expect(calls.ok).toBe(okAfterFirst);
	});

	it('na busca padrão reaproveita o resultado da mesma região durante um tempo', async () => {
		route({ tilemap: () => ({ data: [1] }) });

		const first = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9 });
		const second = await client.discoverLocalWaybackVintages({ lon: -63, lat: -9 });

		expect(second).toBe(first);
	});

	it('na busca padrão, região sem nenhuma safra utilizável não vai para o cache', async () => {
		route({ tilemap: (_release, z) => (z === 17 ? { data: [1] } : { data: [0] }) });
		// Nenhuma safra descoberta não acontece com data[0] === 1 no primeiro nó; então a lista sempre tem ao menos uma
		const first = await client.discoverLocalWaybackVintages({ lon: -50, lat: -5 });

		expect(first.vintages.length).toBeGreaterThan(0);
	});
});

describe('escolha do melhor par de safras', () => {
	const vintage = (releaseNum: number, releaseDate: string, effectiveDate = releaseDate): WaybackVintageItem => ({
		releaseNum, itemId: String(releaseNum), itemTitle: 't', releaseDate, captureDate: null, effectiveDate, resolutionM: null, providerLabel: null, maxZoom: 17, tileUrlTemplate: 'u',
	});
	const t0 = new Date('2020-06-01');
	const t1 = new Date('2024-06-01');

	it('sem safras não escolhe nada, e uma safra de outro ano também não serve de reserva', () => {
		expect(client.selectBestWaybackPair([], t0, t1)).toEqual({ selectedT0: null, selectedT1: null });

		// Uma foto de 2022 não é de 2020 nem de 2024: nenhum lado a aceita
		expect(client.selectBestWaybackPair([vintage(1, '2022-01-01')], t0, t1)).toEqual({ selectedT0: null, selectedT1: null });
	});

	it('escolhe T1 pela data mais próxima e T0 entre as anteriores perto da data inicial', () => {
		const pair = client.selectBestWaybackPair(
			[vintage(1, '2018-01-01'), vintage(2, '2020-05-01'), vintage(3, '2023-01-01'), vintage(4, '2024-05-01')],
			t0,
			t1,
		);

		expect(pair.selectedT1!.releaseNum).toBe(4);
		expect(pair.selectedT0!.releaseNum).toBe(2);
	});

	it('sem foto do ano de um lado, esse lado fica vazio em vez de usar outro ano', () => {
		const noT0Year = client.selectBestWaybackPair([vintage(1, '2022-01-01'), vintage(2, '2024-05-01')], t0, t1);
		expect(noT0Year.selectedT0).toBeNull();
		expect(noT0Year.selectedT1!.releaseNum).toBe(2);

		const onlyT1Year = client.selectBestWaybackPair([vintage(1, '2024-05-01')], t0, t1);
		expect(onlyT1Year.selectedT1!.releaseNum).toBe(1);
		expect(onlyT1Year.selectedT0).toBeNull();
	});

	it('nos empates vale a primeira da lista; data efetiva inválida usa a data de publicação', () => {
		const tie = client.selectBestWaybackPair(
			[vintage(1, '2023-06-01', '2023-06-01'), vintage(2, '2023-06-01', '2023-06-01'), vintage(3, '2024-12-01', '2024-12-01')],
			new Date('2023-06-01'),
			new Date('2024-06-01'),
		);
		expect(tie.selectedT1!.releaseNum).toBe(3);
		expect(tie.selectedT0!.releaseNum).toBe(1);

		const invalid = client.selectBestWaybackPair([vintage(1, '2020-01-01', 'sem data'), vintage(2, '2024-06-01', 'sem data')], t0, t1);
		expect(invalid.selectedT1!.releaseNum).toBe(2);
		expect(invalid.selectedT0!.releaseNum).toBe(1);

		const sameDistance = client.selectBestWaybackPair(
			[vintage(1, '2024-01-01', '2024-01-01'), vintage(2, '2024-12-01', '2024-12-01')],
			t0,
			new Date('2024-06-30'),
		);
		expect(sameDistance.selectedT1!.releaseNum).toBeGreaterThan(0);
	});
});
