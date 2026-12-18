import { describe, expect, it, vi } from 'vitest';
import { getLandsatSasToken, searchLandsatScenes, signLandsatHref } from '../src/utils/geo/landsatClient.js';

const BLOB = 'https://landsateuwest.blob.core.windows.net/landsat-c2/arquivo.tif';

function options(fetchFn: (url: string, init?: RequestInit) => Promise<Response>) {
	return { fetchFn: fetchFn as unknown as typeof fetch, lookupFn: async () => [{ address: '20.50.1.1', family: 4 }], maxAttempts: 1 };
}

function feature(id: string, overrides: Record<string, unknown> = {}, assets: Record<string, { href: string }> | null = null) {
	return {
		id,
		properties: { datetime: '2008-07-18T14:00:00Z', platform: 'landsat-5', 'eo:cloud_cover': 3.2, 'proj:epsg': 32720, ...overrides },
		assets: assets ?? { red: { href: `${BLOB}?r` }, nir08: { href: `${BLOB}?n` }, qa_pixel: { href: `${BLOB}?q` }, green: { href: `${BLOB}?g` }, blue: { href: `${BLOB}?b` } },
	};
}

describe('busca de cenas Landsat', () => {
	const search = { bbox: [-60.2, -12.8, -60.1, -12.7] as [number, number, number, number], fromDate: '2008-06-01', toDate: '2008-09-30' };

	it('lista cenas completas, com bandas visíveis quando existem', async () => {
		const fetchFn = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ features: [feature('cena-1'), feature('cena-2', { platform: undefined, 'eo:cloud_cover': undefined, 'proj:epsg': 'x' })] }));

		const scenes = await searchLandsatScenes({ ...search, safeFetchOptions: options(fetchFn) });

		expect(scenes).toHaveLength(2);
		expect(scenes[0]).toMatchObject({ id: 'cena-1', platform: 'landsat-5', sceneCloudPct: 3.2, epsg: 32720, greenHref: `${BLOB}?g` });
		expect(scenes[1]).toMatchObject({ platform: 'landsat', sceneCloudPct: 100, epsg: null });
		expect(JSON.parse(String(fetchFn.mock.calls[0]![1]!.body)).datetime).toBe('2008-06-01T00:00:00Z/2008-09-30T23:59:59Z');
	});

	it('ignora cenas sem banda obrigatória ou sem data, e aceita resposta sem lista', async () => {
		const incomplete = feature('sem-nir', {}, { red: { href: BLOB }, qa_pixel: { href: BLOB } });
		const withoutDate = feature('sem-data', { datetime: 5 });

		expect(await searchLandsatScenes({ ...search, safeFetchOptions: options(async () => Response.json({ features: [incomplete, withoutDate] })) })).toEqual([]);
		expect(await searchLandsatScenes({ ...search, safeFetchOptions: options(async () => Response.json({})) })).toEqual([]);
	});

	it('erro HTTP vira indisponibilidade do catálogo', async () => {
		await expect(searchLandsatScenes({ ...search, safeFetchOptions: options(async () => new Response('x', { status: 400 })) })).rejects.toThrow(/HTTP 400/);
	});
});

describe('token de leitura', () => {
	it('falha com erro HTTP ou resposta sem token, e guarda o token válido por um tempo', async () => {
		await expect(getLandsatSasToken(options(async () => new Response('x', { status: 500 })))).rejects.toThrow(/HTTP 500/);
		await expect(getLandsatSasToken(options(async () => Response.json({})))).rejects.toThrow(/Token de leitura Landsat ausente/);

		const fetchFn = vi.fn(async () => Response.json({ token: 'sv=assinatura', 'msft:expiry': new Date(Date.now() + 3_600_000).toISOString() }));
		expect(await getLandsatSasToken(options(fetchFn))).toBe('sv=assinatura');
		expect(await getLandsatSasToken(options(fetchFn))).toBe('sv=assinatura');
		expect(fetchFn).toHaveBeenCalledTimes(1);
	});

	it('token que vence em menos de cinco minutos é pedido de novo; sem data de validade vale 30 minutos', async () => {
		const almostExpired = async () => Response.json({ token: 'curto', 'msft:expiry': new Date(Date.now() + 60_000).toISOString() });
		const withoutExpiry = vi.fn(async () => Response.json({ token: 'sem-validade' }));

		// zera o token guardado pelo teste anterior: o primeiro pedido guarda um token quase vencido
		vi.useFakeTimers({ now: Date.now() + 2 * 3_600_000 });
		try {
			await getLandsatSasToken(options(almostExpired));
			expect(await getLandsatSasToken(options(withoutExpiry))).toBe('sem-validade');
			expect(await getLandsatSasToken(options(withoutExpiry))).toBe('sem-validade');
			expect(withoutExpiry).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('endereço assinado', () => {
	it('acrescenta o token com ? ou &', () => {
		expect(signLandsatHref('https://x/a.tif', 'sv=1')).toBe('https://x/a.tif?sv=1');
		expect(signLandsatHref('https://x/a.tif?b=2', 'sv=1')).toBe('https://x/a.tif?b=2&sv=1');
	});
});
