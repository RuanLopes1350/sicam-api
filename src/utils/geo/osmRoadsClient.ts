import { storageRepository } from '../../repository/storageRepository.js';
import { safeExternalFetch, type SafeFetchOptions } from '../helpers/antiSsrfHttp.js';

// Base viária do OpenStreetMap (Overpass API) para o croqui de acesso. Dados © colaboradores do OpenStreetMap (ODbL):
// a atribuição é obrigatória e é impressa no croqui. Falha de rede nunca derruba a exportação (croqui vira "indisponível").
export const OVERPASS_URLS = [
	'https://overpass-api.de/api/interpreter',
	'https://overpass.kumi.systems/api/interpreter',
	'https://overpass.private.coffee/api/interpreter',
] as const;
export const OSM_WHITELISTED_HOSTS: ReadonlySet<string> = new Set(OVERPASS_URLS.map((u) => new URL(u).host));

export type RoadClass = 'major' | 'secondary' | 'local' | 'track';

export interface OsmRoad {
	cls: RoadClass;
	ref: string | null;
	name: string | null;
	// [lon, lat][] em SIRGAS 2000/WGS84 (diferença irrelevante na escala do croqui)
	coords: Array<[number, number]>;
}

const HIGHWAY_CLASS: Record<string, RoadClass> = {
	motorway: 'major',
	trunk: 'major',
	primary: 'major',
	secondary: 'secondary',
	tertiary: 'secondary',
	unclassified: 'local',
	residential: 'local',
	service: 'local',
	track: 'track',
};
const MAX_WAYS_BEFORE_THINNING = 3000;
const CACHE_TTL_MS = 24 * 3600_000;
const cache = new Map<string, { at: number; roads: OsmRoad[] }>();

export function parseOverpassRoads(body: unknown): OsmRoad[] {
	const elements = (body as { elements?: Array<Record<string, unknown>> })?.elements ?? [];
	const roads: OsmRoad[] = [];
	for (const el of elements) {
		if (el.type !== 'way') continue;
		const tags = (el.tags ?? {}) as Record<string, string>;
		const cls = HIGHWAY_CLASS[tags.highway ?? ''];
		const geom = el.geometry as Array<{ lon: number; lat: number }> | undefined;
		if (!cls || !geom || geom.length < 2) continue;
		roads.push({ cls, ref: tags.ref ?? null, name: tags.name ?? null, coords: geom.map((g) => [g.lon, g.lat]) });
	}
	// Áreas muito urbanizadas: mantém só o que ajuda a chegar até a área (evita croqui ilegível)
	return roads.length > MAX_WAYS_BEFORE_THINNING ? roads.filter((r) => r.cls === 'major' || r.cls === 'secondary') : roads;
}

const PERSISTENT_CACHE_MAX_AGE_MS = 30 * 24 * 3600_000;

async function readPersistentCache(key: string): Promise<OsmRoad[] | null> {
	try {
		const obj = await storageRepository.getPrivateObjectBytes(`osm-cache/${key}.json`);
		const parsed = JSON.parse(obj.buffer.toString('utf8')) as { at: number; roads: OsmRoad[] };
		return Date.now() - parsed.at < PERSISTENT_CACHE_MAX_AGE_MS ? parsed.roads : null;
	} catch {
		return null;
	}
}

async function writePersistentCache(key: string, roads: OsmRoad[]): Promise<void> {
	try {
		await storageRepository.putPrivateObject({
			key: `osm-cache/${key}.json`,
			body: Buffer.from(JSON.stringify({ at: Date.now(), roads })),
			contentType: 'application/json',
			metadata: { artifact: 'osm-roads-cache' },
		});
	} catch {
		/* cache é só otimização */
	}
}

// bbox = [oeste, sul, leste, norte] em graus. Ordem: cache em memória → cache no storage → servidores Overpass (espelhos)
export async function fetchOsmRoads(
	bbox: [number, number, number, number],
	opts: { safeFetchOptions?: SafeFetchOptions } = {},
): Promise<OsmRoad[] | null> {
	const key = bbox.map((v) => v.toFixed(3)).join('_');
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.roads;
	const persisted = await readPersistentCache(key);
	if (persisted) {
		cache.set(key, { at: Date.now(), roads: persisted });
		return persisted;
	}
	const [w, s, e, n] = bbox;
	const query =
		`[out:json][timeout:40];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|track)$"](${s},${w},${n},${e});out geom qt;`;
	for (const url of OVERPASS_URLS) {
		try {
			const res = await safeExternalFetch(
				url,
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'sicam-carta-imagem/1.0', Accept: 'application/json' },
					body: `data=${encodeURIComponent(query)}`,
				},
				{ timeoutMs: 60_000, ...opts.safeFetchOptions, allowedHosts: OSM_WHITELISTED_HOSTS },
			);
			if (!res.ok) continue;
			const roads = parseOverpassRoads(await res.json());
			cache.set(key, { at: Date.now(), roads });
			await writePersistentCache(key, roads);
			return roads;
		} catch {
			/* tenta o próximo espelho */
		}
	}
	return null;
}
