// Baixa os polígonos de desmatamento do PRODES (INPE, TerraBrasilis) de Rondônia, por WFS público.
// Só geometria, ano, data da imagem e área são guardados: nenhum outro atributo é lido.
import { safeExternalFetch, type SafeFetchOptions } from '../../utils/helpers/antiSsrfHttp.js';
import type { GeoJsonGeometry, LabelPolygon } from './labelTypes.js';

export const PRODES_WFS_URL = 'https://terrabrasilis.dpi.inpe.br/geoserver/prodes-legal-amz/ows';
export const PRODES_LAYER = 'prodes-legal-amz:yearly_deforestation';
const PRODES_HOSTS: ReadonlySet<string> = new Set(['terrabrasilis.dpi.inpe.br']);
const PAGE_SIZE = 1000;
const HECTARES_PER_SQUARE_KM = 100;

interface ProdesPage {
	numberMatched?: number;
	features: Array<{
		geometry: GeoJsonGeometry | null;
		properties: { year?: number; image_date?: string | null; area_km?: number; uuid?: string };
	}>;
}

export function buildProdesPageUrl(year: number, startIndex: number): string {
	const params = new URLSearchParams({
		service: 'WFS',
		version: '2.0.0',
		request: 'GetFeature',
		typeNames: PRODES_LAYER,
		outputFormat: 'application/json',
		srsName: 'EPSG:4674',
		propertyName: 'geom,year,image_date,area_km,uuid',
		count: String(PAGE_SIZE),
		sortBy: 'fid',
		cql_filter: `year=${year} AND state='RO'`,
	});
	if (startIndex > 0) {
		params.set('startIndex', String(startIndex));
	}
	return `${PRODES_WFS_URL}?${params.toString()}`;
}

function isoDay(value: unknown): string | null {
	const match = /^\d{4}-\d{2}-\d{2}/.exec(typeof value === 'string' ? value : '');
	return match ? match[0] : null;
}

export function toLabelPolygons(page: ProdesPage): LabelPolygon[] {
	const labels: LabelPolygon[] = [];
	for (const { geometry, properties } of page.features) {
		// Feição sem geometria, sem ano ou sem área não serve de referência
		if (!geometry || !properties.uuid || typeof properties.year !== 'number' || typeof properties.area_km !== 'number') {
			continue;
		}
		labels.push({
			id: properties.uuid,
			year: properties.year,
			imageDate: isoDay(properties.image_date),
			areaHa: properties.area_km * HECTARES_PER_SQUARE_KM,
			geometry,
		});
	}
	return labels;
}

export async function fetchProdesYear(year: number, safeFetchOptions: SafeFetchOptions = {}): Promise<LabelPolygon[]> {
	const all: LabelPolygon[] = [];
	let startIndex = 0;

	while (true) {
		const response = await safeExternalFetch(
			buildProdesPageUrl(year, startIndex),
			{ headers: { 'User-Agent': 'sicam-carta-imagem/1.0', Accept: 'application/json' } },
			{ timeoutMs: 180_000, ...safeFetchOptions, allowedHosts: PRODES_HOSTS },
		);
		if (!response.ok) {
			throw new Error(`PRODES ${year} respondeu HTTP ${response.status}.`);
		}
		const page = (await response.json()) as ProdesPage;
		all.push(...toLabelPolygons(page));

		startIndex += page.features.length;
		if (page.features.length === 0 || startIndex >= (page.numberMatched ?? 0)) {
			return all;
		}
	}
}

export async function fetchProdesYears(years: readonly number[], safeFetchOptions: SafeFetchOptions = {}): Promise<LabelPolygon[]> {
	const all: LabelPolygon[] = [];
	for (const year of years) {
		all.push(...(await fetchProdesYear(year, safeFetchOptions)));
	}
	return all;
}
