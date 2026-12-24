// Leitura de arquivos do INPE por pedaços. O servidor responde 429 (muitas requisições) quando recebe um pico de
// requisições simultâneas, e um recorte grande de um arquivo em blocos gera dezenas delas de uma vez. Por isso toda
// leitura passa por um limitador de requisições simultâneas e tenta mais vezes, com espera maior, do que o padrão.
// Nos arquivos sem blocos (uma linha por faixa) a biblioteca pede uma linha de cada vez, o que dá milhares de
// pedidos pequenos. Com `mergeReads` ligado, baixa-se o arquivo em pedaços fixos, guardados enquanto a leitura durar.
// Não usar o `blockSize` da própria biblioteca para isso: ele falha com "Request failed" em janelas do tamanho de um lote.
import type { BaseResponse } from 'geotiff';
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { DomainError } from '../helpers/domainError.js';
import { AntiSsrfGeoTiffClient, FetchBackedGeoTiffResponse } from './sclAnalyzer.js';

const MAX_PARALLEL_REQUESTS = 3;
// Medido no INPE: de 256 a 512 KB cada linha deixa de custar um pedido, sem o pedido ficar grande demais para refazer
export const CBERS_CHUNK_BYTES = 256 * 1024;
// Tentativas de cada pedaço quando o download cai no meio
const CHUNK_ATTEMPTS = 3;
export const CBERS_RETRY_OPTIONS: SafeFetchOptions = { maxAttempts: 6, baseBackoffMs: 1000 };

let activeRequests = 0;
const waitingRequests: Array<() => void> = [];

async function withRequestSlot<T>(task: () => Promise<T>): Promise<T> {
	while (activeRequests >= MAX_PARALLEL_REQUESTS) {
		await new Promise<void>((resolve) => waitingRequests.push(resolve));
	}
	activeRequests++;
	try {
		return await task();
	} finally {
		activeRequests--;
		waitingRequests.shift()?.();
	}
}

interface Chunk {
	bytes: Uint8Array;
	fileSize: number;
}

export class LimitedGeoTiffClient extends AntiSsrfGeoTiffClient {
	// Ligado por quem abre um arquivo sem blocos
	mergeReads = false;
	private readonly chunks = new Map<number, Promise<Chunk>>();

	// Sem o cache compartilhado: os recortes CBERS prontos já ficam no armazenamento
	constructor(url: string, safeOptions: SafeFetchOptions = {}) {
		super(url, safeOptions, null);
	}

	override async request(options: RequestInit = {}): Promise<BaseResponse> {
		const headers = options.headers as Record<string, string> | undefined;
		const range = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range ?? '');
		if (!this.mergeReads || !range) {
			return withRequestSlot(() => super.request(options));
		}
		return this.requestFromChunks(Number(range[1]), Number(range[2]), options);
	}

	// Monta a resposta pedida a partir dos pedaços que a cobrem, baixando só os que ainda faltam
	private async requestFromChunks(start: number, end: number, options: RequestInit): Promise<BaseResponse> {
		const first = Math.floor(start / CBERS_CHUNK_BYTES);
		const last = Math.floor(end / CBERS_CHUNK_BYTES);
		const chunks = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this.chunk(first + i, options)));

		const fileSize = chunks[0]!.fileSize;
		const stop = Math.min(end + 1, fileSize);
		const body = new Uint8Array(Math.max(0, stop - start));
		chunks.forEach((chunk, i) => {
			const chunkStart = (first + i) * CBERS_CHUNK_BYTES;
			const from = Math.max(start, chunkStart);
			body.set(chunk.bytes.subarray(from - chunkStart, Math.max(from, stop) - chunkStart), from - start);
		});

		const headers = { 'content-range': `bytes ${start}-${stop - 1}/${fileSize}` };
		return new FetchBackedGeoTiffResponse(new Response(body, { status: 206, headers }));
	}

	// Cada pedaço é baixado uma vez só, mesmo quando várias linhas o pedem ao mesmo tempo
	private chunk(index: number, options: RequestInit): Promise<Chunk> {
		let pending = this.chunks.get(index);
		if (!pending) {
			pending = this.downloadChunk(index, options);
			this.chunks.set(index, pending);
			// Falha não fica guardada: a próxima leitura tenta de novo
			pending.catch(() => this.chunks.delete(index));
		}
		return pending;
	}

	private async downloadChunk(index: number, options: RequestInit): Promise<Chunk> {
		const start = index * CBERS_CHUNK_BYTES;
		const headers = { ...(options.headers as Record<string, string>), Range: `bytes=${start}-${start + CBERS_CHUNK_BYTES - 1}` };
		for (let attempt = 1; ; attempt++) {
			try {
				// O corpo é lido dentro da vaga: o limite vale para downloads em andamento, não só para pedidos abertos
				return await withRequestSlot(async () => {
					const response = await super.request({ ...options, headers });
					const total = Number(response.getHeader('content-range')?.split('/')[1]);
					if (response.status !== 206 || !total) {
						throw new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', `INPE respondeu HTTP ${response.status} ao ler a imagem.`);
					}
					return { bytes: new Uint8Array(await response.getData()), fileSize: total };
				});
			} catch (error) {
				if (attempt >= CHUNK_ATTEMPTS) {
					throw error;
				}
			}
		}
	}
}
