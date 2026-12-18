// Leitura de arquivos do INPE por pedaços. O servidor responde 429 (muitas requisições) quando recebe um pico de
// requisições simultâneas, e um recorte grande de um arquivo em blocos gera dezenas delas de uma vez. Por isso toda
// leitura passa por um limitador de requisições simultâneas e tenta mais vezes, com espera maior, do que o padrão.
import type { SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { AntiSsrfGeoTiffClient } from './sclAnalyzer.js';

const MAX_PARALLEL_REQUESTS = 3;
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

export class LimitedGeoTiffClient extends AntiSsrfGeoTiffClient {
	override async request(options: RequestInit = {}) {
		return withRequestSlot(() => super.request(options));
	}
}
