import { describe, expect, it } from 'vitest';
import { cbersFetchOptions } from '../src/utils/geo/cbersClient.js';
import { CBERS_CHUNK_BYTES, LimitedGeoTiffClient } from '../src/utils/geo/cbersHttp.js';
import type { SafeFetchOptions } from '../src/utils/helpers/antiSsrfHttp.js';

const URL_TIF = 'https://data.inpe.br/bdc/data/teste/faixas.tif';
// Arquivo de um pedaço e meio, com um valor diferente a cada posição
const file = Buffer.from(Array.from({ length: CBERS_CHUNK_BYTES + CBERS_CHUNK_BYTES / 2 }, (_, i) => (i * 7) % 251));

// Servidor de mentira que anota os pedaços pedidos; `answer` troca a resposta de um pedido
function server(answer?: (call: number) => Response | undefined) {
	const ranges: string[] = [];
	const fetchFn = async (_input: unknown, init?: RequestInit) => {
		const range = new Headers(init?.headers).get('range') ?? '';
		ranges.push(range);
		const other = answer?.(ranges.length);
		if (other) {
			return other;
		}
		const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range) ?? [];
		if (!start) {
			return new Response(file, { status: 200 });
		}
		const stop = Math.min(Number(end), file.length - 1);
		return new Response(file.subarray(Number(start), stop + 1), {
			status: 206,
			headers: { 'content-range': `bytes ${start}-${stop}/${file.length}` },
		});
	};
	const options = cbersFetchOptions({
		fetchFn: fetchFn as typeof fetch,
		lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
		maxAttempts: 1,
		baseBackoffMs: 1,
	});
	return { ranges, options };
}

function merged(options: SafeFetchOptions) {
	const client = new LimitedGeoTiffClient(URL_TIF, options);
	client.mergeReads = true;
	return client;
}

const range = (start: number, end: number) => ({ headers: { Range: `bytes=${start}-${end}` } });
const bytesOf = async (response: { getData(): Promise<ArrayBuffer> }) => Buffer.from(await response.getData());

// Corpo que cai no meio do download
const broken = () =>
	new Response(new ReadableStream({ start: (stream) => stream.error(new Error('conexão caiu')) }), {
		status: 206,
		headers: { 'content-range': `bytes 0-9/${file.length}` },
	});

describe('leitura do INPE em pedaços', () => {
	it('pedidos pequenos do mesmo pedaço viram um download só e devolvem os bytes certos', async () => {
		const { ranges, options } = server();
		const client = merged(options);

		const [first, second] = await Promise.all([client.request(range(10, 19)), client.request(range(5_000, 5_999))]);
		const third = await client.request(range(100, 104));

		expect(ranges).toEqual([`bytes=0-${CBERS_CHUNK_BYTES - 1}`]);
		expect(await bytesOf(first)).toEqual(file.subarray(10, 20));
		expect(await bytesOf(second)).toEqual(file.subarray(5_000, 6_000));
		expect(await bytesOf(third)).toEqual(file.subarray(100, 105));
		expect(first.status).toBe(206);
		expect(first.getHeader('content-range')).toBe(`bytes 10-19/${file.length}`);
	});

	it('junta pedaços vizinhos e corta no fim do arquivo', async () => {
		const { ranges, options } = server();
		const client = merged(options);

		const across = await client.request(range(CBERS_CHUNK_BYTES - 3, CBERS_CHUNK_BYTES + 2));
		const tail = await client.request(range(file.length - 4, file.length + 100));

		expect(ranges).toHaveLength(2);
		expect(await bytesOf(across)).toEqual(file.subarray(CBERS_CHUNK_BYTES - 3, CBERS_CHUNK_BYTES + 3));
		expect(await bytesOf(tail)).toEqual(file.subarray(file.length - 4));
		expect(tail.getHeader('content-range')).toBe(`bytes ${file.length - 4}-${file.length - 1}/${file.length}`);
	});

	it('sem a junção ligada, ou sem faixa no pedido, repassa o pedido como veio', async () => {
		const { ranges, options } = server();

		await new LimitedGeoTiffClient(URL_TIF, options).request(range(10, 19));
		const whole = await merged(options).request();

		expect(ranges).toEqual(['bytes=10-19', '']);
		expect(whole.status).toBe(200);
	});

	it('download que cai no meio é tentado de novo', async () => {
		const { ranges, options } = server((call) => (call === 1 ? broken() : undefined));

		const response = await merged(options).request(range(0, 9));

		expect(ranges).toHaveLength(2);
		expect(await bytesOf(response)).toEqual(file.subarray(0, 10));
	});

	it('depois de três tentativas desiste, e a falha não fica guardada', async () => {
		const { ranges, options } = server((call) => (call <= 3 ? broken() : undefined));
		const client = merged(options);

		await expect(client.request(range(0, 9))).rejects.toThrow();
		expect(ranges).toHaveLength(3);

		expect(await bytesOf(await client.request(range(0, 9)))).toEqual(file.subarray(0, 10));
	});

	it('resposta que não é um pedaço do arquivo é recusada', async () => {
		const { options } = server(() => new Response('cheio', { status: 429 }));

		await expect(merged(options).request(range(0, 9))).rejects.toMatchObject({ errorCode: 'ERR_UPSTREAM_STAC_UNAVAILABLE' });
	});
});
