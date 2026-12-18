// Leitura paginada das camadas públicas (WFS) do GeoServer da SEDAM.
import { safeExternalFetch, type SafeFetchOptions } from '../../helpers/antiSsrfHttp.js';
import type { LegalLayer } from './legalLayers.js';

const WFS_URL = 'https://geoportal.sedam.ro.gov.br/geoserver/ows';
const WFS_HOSTS: ReadonlySet<string> = new Set(['geoportal.sedam.ro.gov.br']);
const PAGE_SIZE = 1000;

export interface LegalFeature {
	reference: string | null;
	// AAAA-MM-DD
	referenceDate: string | null;
	geometry: { type: string; coordinates: unknown };
}

interface WfsPage {
	numberMatched?: number;
	features: Array<{
		geometry: { type: string; coordinates: unknown } | null;
		properties: Record<string, unknown>;
	}>;
}

function buildPageUrl(layer: LegalLayer, startIndex: number): string {
	const wanted = [layer.geometryField, layer.referenceField, layer.dateField].filter((field) => field !== null);
	const params = new URLSearchParams({
		service: 'WFS',
		version: '2.0.0',
		request: 'GetFeature',
		outputFormat: 'application/json',
		srsName: 'EPSG:4674',
		typeNames: layer.typeName,
		propertyName: wanted.join(','),
		count: String(PAGE_SIZE),
	});
	// startIndex na primeira página quebra em camadas sem chave primária
	if (startIndex > 0) params.set('startIndex', String(startIndex));
	if (layer.sortBy) params.set('sortBy', layer.sortBy);
	if (layer.filter) params.set('cql_filter', layer.filter);
	return `${WFS_URL}?${params.toString()}`;
}

function text(value: unknown): string | null {
	const clean = typeof value === 'string' ? value.trim() : '';
	return clean === '' ? null : clean;
}

function isoDate(value: unknown): string | null {
	const match = /^\d{4}-\d{2}-\d{2}/.exec(typeof value === 'string' ? value : '');
	return match ? match[0] : null;
}

function toFeatures(layer: LegalLayer, page: WfsPage): LegalFeature[] {
	const features: LegalFeature[] = [];
	for (const { geometry, properties } of page.features) {
		if (!geometry) continue;
		features.push({
			reference: layer.referenceField ? text(properties[layer.referenceField]) : null,
			referenceDate: layer.dateField ? isoDate(properties[layer.dateField]) : null,
			geometry,
		});
	}
	return features;
}

export async function fetchLegalLayer(layer: LegalLayer, safeFetchOptions: SafeFetchOptions = {}): Promise<LegalFeature[]> {
	const all: LegalFeature[] = [];
	let startIndex = 0;

	while (true) {
		const response = await safeExternalFetch(
			buildPageUrl(layer, startIndex),
			{ headers: { 'User-Agent': 'sicam-carta-imagem/1.0', Accept: 'application/json' } },
			{ timeoutMs: 180_000, ...safeFetchOptions, allowedHosts: WFS_HOSTS },
		);
		if (!response.ok) {
			throw new Error(`Camada ${layer.typeName} respondeu HTTP ${response.status}.`);
		}
		const page = (await response.json()) as WfsPage;
		all.push(...toFeatures(layer, page));

		startIndex += page.features.length;
		const isLastPage = page.features.length === 0 || startIndex >= (page.numberMatched ?? 0);
		if (isLastPage) return all;
	}
}
