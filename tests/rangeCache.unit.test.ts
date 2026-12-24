import { describe, expect, it, vi } from 'vitest';
import { type CachedRange, RangeCache, rangeCacheFor } from '../src/utils/geo/rangeCache.js';
import { AntiSsrfGeoTiffClient, HEADER_BYTES } from '../src/utils/geo/sclAnalyzer.js';

const URL_TIF = 'https://data.inpe.br/bdc/data/teste/cache.tif';
const file = Buffer.from(Array.from({ length: HEADER_BYTES * 2 }, (_, i) => (i * 11) % 253));

function server(status = 206) {
	const ranges: string[] = [];
	const fetchFn = async (_input: unknown, init?: RequestInit) => {
		const range = new Headers(init?.headers).get('range') ?? '';
		ranges.push(range);
		const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
		if (!start || status !== 206) {
			return new Response('indisponível', { status: status === 206 ? 200 : status });
		}
		const stop = Math.min(Number(end), file.length - 1);
		return new Response(file.subarray(Number(start), stop + 1), {
			status: 206,
			headers: { 'content-range': `bytes ${start}-${stop}/${file.length}` },
		});
	};
	const options = {
		allowedHosts: new Set(['data.inpe.br']),
		fetchFn: fetchFn as typeof fetch,
		lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
		maxAttempts: 1,
	};
	return { ranges, options };
}

const range = (start: number, end: number) => ({ headers: { Range: `bytes=${start}-${end}` } });
const bytesOf = async (response: { getData(): Promise<ArrayBuffer> }) => Buffer.from(await response.getData());

describe('leitura de imagens com cache', () => {
	it('os pedidinhos do cabeçalho viram um download só, mesmo entre aberturas diferentes do arquivo', async () => {
		const { ranges, options } = server();
		const cache = new RangeCache(1024 * 1024);

		const first = new AntiSsrfGeoTiffClient(URL_TIF, options, cache);
		const [a, b] = await Promise.all([first.request(range(0, 1023)), first.request(range(1292, 1315))]);
		const again = await new AntiSsrfGeoTiffClient(URL_TIF, options, cache).request(range(8, 1031));

		expect(ranges).toEqual([`bytes=0-${HEADER_BYTES - 1}`]);
		expect(await bytesOf(a)).toEqual(file.subarray(0, 1024));
		expect(await bytesOf(b)).toEqual(file.subarray(1292, 1316));
		expect(await bytesOf(again)).toEqual(file.subarray(8, 1032));
		expect(b.status).toBe(206);
		expect(b.getHeader('content-range')).toBe(`bytes 1292-1315/${file.length}`);
	});

	it('um trecho de dados já lido não é baixado de novo', async () => {
		const { ranges, options } = server();
		const client = new AntiSsrfGeoTiffClient(URL_TIF, options, new RangeCache(1024 * 1024));
		const end = file.length + 50;

		const first = await client.request(range(HEADER_BYTES, end));
		const second = await client.request(range(HEADER_BYTES, end));

		expect(ranges).toEqual([`bytes=${HEADER_BYTES}-${end}`]);
		expect(await bytesOf(first)).toEqual(file.subarray(HEADER_BYTES));
		expect(await bytesOf(second)).toEqual(file.subarray(HEADER_BYTES));
	});

	it('resposta que não é um pedaço do arquivo chega a quem pediu e não fica guardada', async () => {
		const { ranges, options } = server(404);
		const client = new AntiSsrfGeoTiffClient(URL_TIF, options, new RangeCache(1024 * 1024));

		const first = await client.request(range(0, 9));
		await client.request(range(0, 9));

		expect(first.status).toBe(404);
		// Cada pedido tenta o começo do arquivo e depois repassa o pedido como veio
		expect(ranges).toHaveLength(4);
	});

	it('sem cache, sem faixa no pedido ou com servidor de mentira, o pedido passa como veio', async () => {
		const { ranges, options } = server();

		await new AntiSsrfGeoTiffClient(URL_TIF, options).request(range(10, 19));
		await new AntiSsrfGeoTiffClient(URL_TIF, options, new RangeCache(1024)).request();

		expect(ranges).toEqual(['bytes=10-19', '']);
	});

	it('o endereço continua precisando ser permitido, mesmo com o trecho já guardado', async () => {
		const { options } = server();
		const cache = new RangeCache(1024 * 1024);
		await new AntiSsrfGeoTiffClient(URL_TIF, options, cache).request(range(0, 9));

		const blocked = new AntiSsrfGeoTiffClient(URL_TIF, { ...options, allowedHosts: new Set(['outro.exemplo']) }, cache);

		await expect(blocked.request(range(0, 9))).rejects.toThrow();
	});
});

describe('espaço do cache', () => {
	it('não existe nos testes nem com tamanho zero', () => {
		expect(rangeCacheFor('test', 96)).toBeNull();
		expect(rangeCacheFor('production', 0)).toBeNull();
		expect(rangeCacheFor('production', 96)).toBeInstanceOf(RangeCache);
	});

	const part = (size: number): CachedRange => ({ bytes: new Uint8Array(size), fileSize: 100 });

	it('quando falta espaço, sai o que foi usado há mais tempo', async () => {
		const cache = new RangeCache(20);
		const download = vi.fn(async () => part(10));

		await cache.load('a', download);
		await cache.load('b', download);
		await cache.load('a', download); // "a" volta a ser o mais recente
		await cache.load('c', download); // sai "b"
		await cache.load('a', download);
		expect(download).toHaveBeenCalledTimes(3);

		await cache.load('b', download);
		expect(download).toHaveBeenCalledTimes(4);
	});

	it('um trecho maior que o cache inteiro é entregue, mas não fica guardado', async () => {
		const cache = new RangeCache(5);
		const download = vi.fn(async () => part(10));

		expect((await cache.load('grande', download))!.bytes).toHaveLength(10);
		await cache.load('grande', download);

		expect(download).toHaveBeenCalledTimes(2);
	});

	it('falha ou resposta inaproveitável não fica guardada', async () => {
		const cache = new RangeCache(100);
		const fails = vi.fn(async (): Promise<CachedRange | null> => {
			throw new Error('caiu');
		});
		const nothing = vi.fn(async () => null);

		await expect(cache.load('x', fails)).rejects.toThrow('caiu');
		await expect(cache.load('x', fails)).rejects.toThrow('caiu');
		expect(await cache.load('y', nothing)).toBeNull();
		expect(await cache.load('y', nothing)).toBeNull();

		expect(fails).toHaveBeenCalledTimes(2);
		expect(nothing).toHaveBeenCalledTimes(2);
	});
});
