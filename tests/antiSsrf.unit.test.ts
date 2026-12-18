import { lookup } from 'node:dns/promises';
import { describe, expect, it, vi } from 'vitest';
import { STAC_WHITELISTED_HOSTS } from '../src/config/presets.js';
import {
	assertSafeWhitelistedUrl,
	isPrivateOrReservedIp,
	safeExternalFetch,
	StacCircuitBreaker,
	verifyHostnamePublicDns,
} from '../src/utils/helpers/antiSsrfHttp.js';

// O DNS padrão do Node é trocado por uma resposta fixa, para o teste não depender da internet
vi.mock('node:dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '200.10.10.10', family: 4 }]) }));

const HOSTS = new Set(['dados.exemplo.gov.br']);
const URL_OK = 'https://dados.exemplo.gov.br/arquivo';
const PUBLIC_DNS = async () => [{ address: '200.10.10.10', family: 4 }];

async function messageOf(call: () => unknown): Promise<string> {
	try {
		await call();
	} catch (error) {
		return (error as Error).message;
	}
	return '';
}

describe('endereços IP proibidos', () => {
	it.each([
		'0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.0.2.1',
		'192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.9', '224.0.0.1', '255.255.255.255',
		'::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:zz', '::ffff:1:2:3', 'fd00::1', 'fc00::1', 'fe80::1', 'ff02::1',
		'2001:db8::1', 'não é ip',
	])('%s é bloqueado', (ip) => {
		expect(isPrivateOrReservedIp(ip)).toBe(true);
	});

	it.each(['200.10.10.10', '8.8.8.8', '2606:4700::1111'])('%s é público', (ip) => {
		expect(isPrivateOrReservedIp(ip)).toBe(false);
	});
});

describe('URL permitida', () => {
	it('aceita https na lista', () => {
		expect(assertSafeWhitelistedUrl(URL_OK, HOSTS).hostname).toBe('dados.exemplo.gov.br');
	});

	it.each([
		['texto qualquer', /sintaticamente inválida/],
		['http://dados.exemplo.gov.br/x', /Protocolo não permitido/],
		['https://usuario:senha@dados.exemplo.gov.br/x', /Credenciais embutidas/],
		['https://dados.exemplo.gov.br:8443/x', /Porta não padrão/],
		['https://10.0.0.1/x', /IP literais/],
		['https://outro.com/x', /whitelist/],
	])('recusa %s', async (url, message) => {
		expect(await messageOf(() => assertSafeWhitelistedUrl(url, HOSTS))).toMatch(message);
	});
});

describe('consulta de DNS', () => {
	it('aceita nome que resolve só para IP público', async () => {
		await expect(verifyHostnamePublicDns('dados.exemplo.gov.br', PUBLIC_DNS)).resolves.toBeUndefined();
	});

	it('com o DNS padrão, guarda o resultado por um tempo e não pergunta de novo', async () => {
		await verifyHostnamePublicDns('guardado.gov.br');
		await verifyHostnamePublicDns('GUARDADO.gov.br');

		expect(vi.mocked(lookup)).toHaveBeenCalledTimes(1);
	});

	it('recusa falha de DNS, resposta vazia e IP privado', async () => {
		expect(await messageOf(() => verifyHostnamePublicDns('a.gov.br', async () => Promise.reject(new Error('x'))))).toMatch(/resolver DNS/);
		expect(await messageOf(() => verifyHostnamePublicDns('a.gov.br', async () => []))).toMatch(/Nenhum registro DNS/);
		expect(await messageOf(() => verifyHostnamePublicDns('a.gov.br', async () => [{ address: '127.0.0.1', family: 4 }]))).toMatch(/privado ou reservado/);
	});
});

describe('requisição externa segura', () => {
	function options(fetchFn: typeof fetch, extra: Record<string, unknown> = {}) {
		return { allowedHosts: HOSTS, lookupFn: PUBLIC_DNS, fetchFn, baseBackoffMs: 1, ...extra };
	}
	const respond = (status: number, headers: Record<string, string> = {}) => new Response('corpo', { status, headers });

	it('devolve a resposta quando tudo está certo', async () => {
		const fetchFn = vi.fn(async () => respond(200));

		const response = await safeExternalFetch(URL_OK, {}, options(fetchFn as unknown as typeof fetch));

		expect(response.status).toBe(200);
		expect(fetchFn).toHaveBeenCalledOnce();
	});

	it('sem opções usa a lista oficial de provedores, o DNS padrão e o fetch global', async () => {
		const [officialHost] = [...STAC_WHITELISTED_HOSTS];
		const globalFetch = vi.fn(async () => respond(200));
		vi.stubGlobal('fetch', globalFetch);

		try {
			const response = await safeExternalFetch(`https://${officialHost}/x`);

			expect(response.status).toBe(200);
			expect(globalFetch).toHaveBeenCalledOnce();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('segue redirecionamento permitido, e o 303 vira GET sem corpo', async () => {
		const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
		const fetchFn = async (url: string, init: RequestInit) => {
			calls.push({ url, method: init.method, body: init.body });
			return calls.length === 1 ? respond(303, { location: '/destino' }) : respond(200);
		};

		await safeExternalFetch(URL_OK, { method: 'POST', body: 'dados' }, options(fetchFn as unknown as typeof fetch));

		expect(calls[1]).toEqual({ url: 'https://dados.exemplo.gov.br/destino', method: 'GET', body: undefined });
	});

	it('recusa redirecionamento para fora da lista, sem destino ou em excesso', async () => {
		const toOutside = async () => respond(302, { location: 'https://outro.com/x' });
		const noLocation = async () => respond(302);
		const loop = async () => respond(302, { location: '/de-novo' });

		expect(await messageOf(() => safeExternalFetch(URL_OK, {}, options(toOutside as never)))).toMatch(/whitelist/);
		expect(await messageOf(() => safeExternalFetch(URL_OK, {}, options(noLocation as never)))).toMatch(/sem cabeçalho Location/);
		expect(await messageOf(() => safeExternalFetch(URL_OK, {}, options(loop as never, { maxRedirects: 2 })))).toMatch(/Excesso de redirecionamentos/);
	});

	it('tenta de novo em erro temporário e devolve o último quando acaba as tentativas', async () => {
		const statuses = [503, 200];
		const flaky = vi.fn(async () => respond(statuses.shift()!));
		const response = await safeExternalFetch(URL_OK, {}, options(flaky as never));
		expect(response.status).toBe(200);
		expect(flaky).toHaveBeenCalledTimes(2);

		const always503 = async () => respond(503);
		const last = await safeExternalFetch(URL_OK, {}, options(always503 as never, { maxAttempts: 1 }));
		expect(last.status).toBe(503);
	});

	it('desiste depois de falhas de rede e junta o sinal do chamador ao prazo', async () => {
		const down = vi.fn(async () => {
			throw new Error('rede caiu');
		});
		const message = await messageOf(() =>
			safeExternalFetch(URL_OK, { signal: new AbortController().signal }, options(down as never, { maxAttempts: 2 })),
		);

		expect(message).toMatch(/2 tentativa\(s\): rede caiu/);
		expect(down).toHaveBeenCalledTimes(2);
	});

	it('falha de rede sem mensagem usa o texto padrão', async () => {
		const strange = async () => Promise.reject('texto');

		expect(await messageOf(() => safeExternalFetch(URL_OK, {}, options(strange as never, { maxAttempts: 1 })))).toMatch(/Falha de comunicação upstream/);
	});

	it('não tenta de novo quando a URL é proibida', async () => {
		const fetchFn = vi.fn();

		expect(await messageOf(() => safeExternalFetch('http://dados.exemplo.gov.br/x', {}, options(fetchFn as never)))).toMatch(/Protocolo/);
		expect(fetchFn).not.toHaveBeenCalled();
	});
});

describe('disjuntor por provedor', () => {
	it('abre depois de falhas seguidas, fecha com um sucesso e pode ser zerado', () => {
		const breaker = new StacCircuitBreaker({ failureThreshold: 2, openDurationMs: 60_000 });

		breaker.recordFailure('aws_earth_search');
		expect(breaker.isOpen('aws_earth_search')).toBe(false);
		breaker.recordFailure('aws_earth_search');
		expect(breaker.isOpen('aws_earth_search')).toBe(true);
		expect(() => breaker.assertAvailable('aws_earth_search')).toThrow(/Circuit breaker aberto/);

		breaker.recordSuccess('aws_earth_search');
		expect(() => breaker.assertAvailable('aws_earth_search')).not.toThrow();

		breaker.recordFailure('aws_earth_search');
		breaker.recordFailure('aws_earth_search');
		breaker.reset();
		expect(breaker.isOpen('aws_earth_search')).toBe(false);
	});

	it('com a configuração padrão abre na quarta falha', () => {
		const breaker = new StacCircuitBreaker();
		for (let i = 0; i < 3; i++) breaker.recordFailure('aws_earth_search');
		expect(breaker.isOpen('aws_earth_search')).toBe(false);
		breaker.recordFailure('aws_earth_search');
		expect(breaker.isOpen('aws_earth_search')).toBe(true);
	});
});
