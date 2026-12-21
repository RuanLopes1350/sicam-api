// Passo 4a: dados que todas as pranchas repetem (cabeçalho, rodapé, vértices, responsável, marca).
import type { SeriesAnchorSummary } from '../../config/db/schema/series.js';
import brandingService from '../brandingService.js';
import { renderIbgeInsetMapSvg } from '../../utils/geo/cartography/insetMapSvg.js';
import { listPerimeterVertices, listPlateVertices } from '../../utils/geo/cartography/plateAnnex.js';
import type { LockedCartographicFrame } from '../../utils/geo/cartography/scaleAndLayout.js';
import type { SheetCommon } from '../../utils/geo/cartography/seriesPlates.js';
import { landsatImageryLabel, listAnchors, sha256 } from '../seriesPackageFormat.js';
import { CBERS_FUSED_BY_SICAM_LABEL } from '../../utils/geo/cbersClient.js';
import type { LoadedSeries } from './packageTypes.js';
import { WAYBACK_SOURCE_LABEL, type SharpYearImage } from './sharpImages.js';

// Impressão digital do pacote: série, execuções e rasters usados. Muda se qualquer entrada mudar.
export function computeFingerprint(data: LoadedSeries): string {
	return sha256(
		JSON.stringify({
			seriesId: data.seriesId,
			runs: data.comparisons.map((comparison) => comparison.run.runId),
			rasters: data.years.map((year) => sha256(data.rasterByYear.get(year)!)),
		}),
	);
}

// Anos em forma de faixa: "2021-2026" (ou um ano só)
function yearRange(years: readonly number[]): string {
	const first = Math.min(...years);
	const last = Math.max(...years);
	return first === last ? String(first) : `${first}-${last}`;
}

// Anos em trechos seguidos: [2020, 2021, 2022, 2025] vira "2020-2022, 2025". Um intervalo único do primeiro ao último
// afirmaria, na carta, que os anos do meio também têm aquela fonte.
function yearRuns(years: readonly number[]): string {
	const sorted = [...years].sort((a, b) => a - b);
	const runs: number[][] = [];
	for (const year of sorted) {
		const current = runs[runs.length - 1];
		if (current && year - current[current.length - 1]! <= 1) {
			current.push(year);
		} else {
			runs.push([year]);
		}
	}
	return runs.map(yearRange).join(', ');
}

// Ex.: "CBERS-4A/WPM 2 m INPE (2021-2026, fusão pelo SICAM em 2021-2022); Sentinel-2 L2A (2021-2026, cálculo); Landsat (2008)"
function buildImageryLine(data: LoadedSeries, anchors: readonly SeriesAnchorSummary[], sharpByYear: ReadonlyMap<number, SharpYearImage>): string {
	const sensorYears = data.epochs.filter((epoch) => epoch.status === 'selected' && epoch.acquiredAt).map((epoch) => epoch.year);
	const range = sensorYears.length ? yearRange(sensorYears) : '';
	const landsat = landsatImageryLabel(anchors);
	if (sharpByYear.size === 0) {
		return `Sentinel-2 L2A ${range ? `(${range})` : ''}${landsat}`;
	}
	const yearsWhere = (keep: (image: SharpYearImage) => boolean) => [...sharpByYear].filter(([, image]) => keep(image)).map(([year]) => year);
	const waybackYears = yearsWhere((image) => image.sensor === WAYBACK_SOURCE_LABEL);
	const cbersYears = yearsWhere((image) => image.sensor !== WAYBACK_SOURCE_LABEL);
	const fusedYears = yearsWhere((image) => image.sensor === CBERS_FUSED_BY_SICAM_LABEL);
	const fusedNote = fusedYears.length ? `, fusão pelo SICAM em ${yearRuns(fusedYears)}` : '';
	const cbers = cbersYears.length ? `CBERS-4A/WPM 2 m INPE (${yearRuns(cbersYears)}${fusedNote}); ` : '';
	const wayback = waybackYears.length ? `Esri Wayback World Imagery (${waybackYears.join(', ')}); ` : '';
	return `${cbers}${wayback}Sentinel-2 L2A (${range}, cálculo)${landsat}`;
}

export interface SheetCommonOptions {
	data: LoadedSeries;
	lockedFrame: LockedCartographicFrame;
	fingerprint: string;
	issuer: { fullName: string; registrationCode: string };
	emittedAt: Date;
	// Imagens de 2 m de cada ano que as tem (para citar a fonte certa no rodapé)
	sharpByYear: ReadonlyMap<number, SharpYearImage>;
}

// O mapa do estado (encarte) tem tamanho diferente em cada tipo de prancha; o resto é igual.
// Por isso devolve uma função: dado o tamanho do encarte, entrega os dados comuns completos.
export async function buildSheetCommons(options: SheetCommonOptions): Promise<(insetWidthMm: number, insetHeightMm: number) => SheetCommon> {
	const { data, lockedFrame, fingerprint, issuer, emittedAt, sharpByYear } = options;
	const { first, series } = data;
	const brand = await brandingService.loadBrandInfo();
	const damage = first.damage
		? {
				areaHa: first.damage.areaHa,
				centroidLonLat: first.damage.centroidLonLat,
				vertices: listPlateVertices(first).filter((vertex) => vertex.label.startsWith('D')),
			}
		: null;
	const sharedFields = {
		protocolCode: first.protocolCode,
		seriesNumber: series.seriesNumber,
		title: first.title,
		municipality: first.primaryMunicipalityName,
		uf: first.stateUf,
		utmSrid: first.utmSrid,
		aoiAreaHa: first.aoiAreaHa,
		aoiCenterLonLat: first.aoiCenterLonLat,
		frame: lockedFrame,
		issuerLine: `${issuer.fullName} (${issuer.registrationCode})`,
		emittedAtLabel: emittedAt.toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
		fingerprintShort: `#${fingerprint.slice(0, 12)}`,
		damage,
		referencePoint: first.referencePoint?.lonLat ?? null,
		aoiVertices: listPerimeterVertices(first.aoiGeoJson, first.utmSrid),
		imageryLine: buildImageryLine(data, listAnchors(series.planSummary), sharpByYear),
		// Identificação do responsável: normalmente em branco, ainda sem acesso ao cadastro da SEDAM
		responsible: first.responsible,
		brand,
	};
	return (insetWidthMm, insetHeightMm) => ({
		...sharedFields,
		insetSvg: renderIbgeInsetMapSvg({
			widthMm: insetWidthMm,
			heightMm: insetHeightMm,
			stateUf: first.stateUf,
			stateName: first.ibgeInset.stateName,
			stateGeom: first.ibgeInset.stateGeom,
			municipalities: first.ibgeInset.municipalities,
			primaryMunicipalityIbge: first.primaryMunicipalityIbge,
			primaryMunicipalityName: first.primaryMunicipalityName,
			aoiCenterLonLat: first.aoiCenterLonLat,
		}),
	});
}
