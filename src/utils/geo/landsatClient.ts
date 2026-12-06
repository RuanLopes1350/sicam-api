import { safeExternalFetch, type SafeFetchOptions } from '../helpers/antiSsrfHttp.js';
import { DomainError } from '../helpers/domainError.js';

// Landsat Collection 2 Level-2 (surface reflectance) servido pelo Microsoft Planetary Computer:
// leitura gratuita com token SAS anônimo (o espelho da AWS é requester-pays).
export const LANDSAT_STAC_URL = 'https://planetarycomputer.microsoft.com/api/stac/v1';
export const LANDSAT_SAS_URL = 'https://planetarycomputer.microsoft.com/api/sas/v1/token/landsateuwest/landsat-c2';
export const LANDSAT_COLLECTION = 'landsat-c2-l2';

// Lista de domínios própria (a do Sentinel permanece restrita aos provedores Sentinel-2)
export const LANDSAT_WHITELISTED_HOSTS: ReadonlySet<string> = new Set([
	'planetarycomputer.microsoft.com',
	'landsateuwest.blob.core.windows.net',
]);

export interface LandsatScene {
	id: string;
	platform: string;
	acquiredAt: string;
	sceneCloudPct: number;
	epsg: number | null;
	redHref: string;
	nirHref: string;
	qaHref: string;
	// Bandas visíveis para a miniatura em cor verdadeira (opcionais)
	greenHref?: string;
	blueHref?: string;
}

function landsatFetchOptions(extra?: SafeFetchOptions): SafeFetchOptions {
	return { timeoutMs: 25_000, ...extra, allowedHosts: LANDSAT_WHITELISTED_HOSTS };
}

export async function searchLandsatScenes(params: {
	bbox: [number, number, number, number];
	fromDate: string;
	toDate: string;
	safeFetchOptions?: SafeFetchOptions;
}): Promise<LandsatScene[]> {
	const res = await safeExternalFetch(
		`${LANDSAT_STAC_URL}/search`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Accept: 'application/geo+json, application/json' },
			body: JSON.stringify({
				collections: [LANDSAT_COLLECTION],
				bbox: params.bbox,
				datetime: `${params.fromDate}T00:00:00Z/${params.toDate}T23:59:59Z`,
				query: { 'landsat:collection_category': { eq: 'T1' } },
				limit: 50,
			}),
		},
		landsatFetchOptions(params.safeFetchOptions),
	);
	if (!res.ok) {
		throw new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', `Catálogo Landsat respondeu HTTP ${res.status}.`);
	}
	const body = (await res.json()) as {
		features?: Array<{
			id: string;
			properties: Record<string, unknown>;
			assets: Record<string, { href?: string }>;
		}>;
	};
	const scenes: LandsatScene[] = [];
	for (const f of body.features ?? []) {
		const red = f.assets.red?.href;
		const nir = f.assets.nir08?.href;
		const qa = f.assets.qa_pixel?.href;
		const datetime = f.properties.datetime;
		if (!red || !nir || !qa || typeof datetime !== 'string') continue;
		scenes.push({
			id: f.id,
			platform: String(f.properties.platform ?? 'landsat'),
			acquiredAt: datetime,
			sceneCloudPct: Number(f.properties['eo:cloud_cover'] ?? 100),
			epsg: typeof f.properties['proj:epsg'] === 'number' ? (f.properties['proj:epsg'] as number) : null,
			redHref: red,
			nirHref: nir,
			qaHref: qa,
			greenHref: f.assets.green?.href,
			blueHref: f.assets.blue?.href,
		});
	}
	return scenes;
}

let cachedToken: { token: string; expiresAtMs: number } | null = null;

export async function getLandsatSasToken(safeFetchOptions?: SafeFetchOptions): Promise<string> {
	if (cachedToken && cachedToken.expiresAtMs - Date.now() > 5 * 60_000) return cachedToken.token;
	const res = await safeExternalFetch(LANDSAT_SAS_URL, { method: 'GET' }, landsatFetchOptions(safeFetchOptions));
	if (!res.ok) {
		throw new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', `Token de leitura Landsat indisponível (HTTP ${res.status}).`);
	}
	const body = (await res.json()) as { token?: string; 'msft:expiry'?: string };
	if (!body.token) throw new DomainError('ERR_UPSTREAM_STAC_UNAVAILABLE', 'Token de leitura Landsat ausente.');
	cachedToken = {
		token: body.token,
		expiresAtMs: body['msft:expiry'] ? Date.parse(body['msft:expiry']) : Date.now() + 30 * 60_000,
	};
	return body.token;
}

export function signLandsatHref(href: string, token: string): string {
	return href.includes('?') ? `${href}&${token}` : `${href}?${token}`;
}
