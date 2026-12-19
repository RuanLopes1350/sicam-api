// Medição do método atual contra áreas de referência desenhadas à mão (fase 4 do plano).
// Os cálculos de interseção e união são feitos no PostGIS, em projeção de área (SIRGAS 2000 Policônica, 5880).
import { getPool } from '../../config/dbConfig.js';

export interface ReferenceCase {
	id: string;
	// "treino" ajusta os limiares; "teste" só é olhado no fim
	split: 'train' | 'test';
	referenceYear: number | null;
	predictedYear: number | null;
	// GeoJSON de Polygon ou MultiPolygon em SIRGAS 2000 (EPSG:4674); nulo no controle negativo (mata estável)
	reference: unknown;
	predicted: unknown;
	// "positive" (padrão) tem desmatamento de referência; "negative" é mata estável e mede só o falso alarme
	kind?: 'positive' | 'negative';
	// Faixa de tamanho do polígono de referência (para resumir por tamanho)
	stratum?: string | null;
	// Recorte medido, em SIRGAS 2000: referência e previsão são cortadas nele e a área dele entra na conta
	clip?: unknown;
}

export interface MeasureOptions {
	// Diferença de anos aceita como acerto (a data de uma base pública é a da detecção, não a do evento)
	yearTolerance?: number;
}

export interface CaseAccuracy {
	id: string;
	split: 'train' | 'test';
	referenceHa: number;
	predictedHa: number;
	// Interseção sobre união (0 a 1)
	iou: number;
	// Quanto do previsto está certo (0 a 1)
	precision: number;
	// Quanto do real foi achado (0 a 1)
	recall: number;
	// Positivo = o método achou área demais
	areaErrorPct: number;
	// null quando o caso não informa os dois anos
	yearHit: boolean | null;
	kind: 'positive' | 'negative';
	stratum: string | null;
	// Área do recorte em hectares; nulo quando o caso não traz recorte
	chipHa: number | null;
	// Hectares apontados pelo método fora da referência (no negativo, tudo o que foi apontado)
	falseAlarmHa: number;
}

export interface AccuracySummary {
	// Casos positivos (os que têm desmatamento de referência); as médias abaixo são só deles
	cases: number;
	meanIou: number;
	meanPrecision: number;
	meanRecall: number;
	meanAbsAreaErrorPct: number;
	// Erro da área total: (soma apontada - soma de referência) / soma de referência. Ao contrário da média dos erros de
	// cada caso, não explode quando uma referência é minúscula. Positivo = o método apontou área demais.
	pooledAreaErrorPct: number | null;
	yearHitPct: number | null;
	// Controles negativos (mata estável): quantos, quantos tiveram falso alarme e hectares falsos por 100 ha
	negatives: number;
	falseAlarmChipPct: number | null;
	falseAlarmHaPer100Ha: number | null;
}

const EMPTY_MULTIPOLYGON = { type: 'MultiPolygon', coordinates: [] };
const SQUARE_METERS_PER_HA = 10_000;

function ratio(part: number, whole: number): number {
	return whole > 0 ? part / whole : 0;
}

export async function measureCase(item: ReferenceCase, options: MeasureOptions = {}): Promise<CaseAccuracy> {
	const kind = item.kind ?? 'positive';
	const result = await getPool().query<{
		reference_m2: number;
		predicted_m2: number;
		inter_m2: number;
		union_m2: number;
		clip_m2: number | null;
	}>(
		`WITH raw AS (
       SELECT ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4674)), 5880) AS reference,
              ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4674)), 5880) AS predicted,
              CASE WHEN $3::text IS NULL THEN NULL
                   ELSE ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($3::text), 4674)), 5880) END AS clip
     ),
     shapes AS (
       SELECT CASE WHEN clip IS NULL THEN reference ELSE ST_Intersection(reference, clip) END AS reference,
              CASE WHEN clip IS NULL THEN predicted ELSE ST_Intersection(predicted, clip) END AS predicted,
              clip
       FROM raw
     )
     SELECT ST_Area(reference)::float8 AS reference_m2,
            ST_Area(predicted)::float8 AS predicted_m2,
            ST_Area(ST_Intersection(reference, predicted))::float8 AS inter_m2,
            ST_Area(ST_Union(reference, predicted))::float8 AS union_m2,
            ST_Area(clip)::float8 AS clip_m2
     FROM shapes`,
		[
			JSON.stringify(item.reference ?? EMPTY_MULTIPOLYGON),
			JSON.stringify(item.predicted ?? EMPTY_MULTIPOLYGON),
			item.clip === undefined || item.clip === null ? null : JSON.stringify(item.clip),
		],
	);
	const row = result.rows[0]!;
	const hasBothYears = item.referenceYear !== null && item.predictedYear !== null;
	const tolerance = options.yearTolerance ?? 0;

	return {
		id: item.id,
		split: item.split,
		referenceHa: row.reference_m2 / SQUARE_METERS_PER_HA,
		predictedHa: row.predicted_m2 / SQUARE_METERS_PER_HA,
		iou: ratio(row.inter_m2, row.union_m2),
		precision: ratio(row.inter_m2, row.predicted_m2),
		recall: ratio(row.inter_m2, row.reference_m2),
		areaErrorPct: row.reference_m2 > 0 ? ((row.predicted_m2 - row.reference_m2) / row.reference_m2) * 100 : 0,
		yearHit: hasBothYears ? Math.abs(item.referenceYear! - item.predictedYear!) <= tolerance : null,
		kind,
		stratum: item.stratum ?? null,
		chipHa: row.clip_m2 === null ? null : row.clip_m2 / SQUARE_METERS_PER_HA,
		falseAlarmHa: (row.predicted_m2 - row.inter_m2) / SQUARE_METERS_PER_HA,
	};
}

function mean(values: readonly number[]): number {
	return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarizeAccuracy(cases: readonly CaseAccuracy[]): AccuracySummary {
	const positives = cases.filter((item) => item.kind === 'positive');
	const negatives = cases.filter((item) => item.kind === 'negative');
	const withYear = positives.filter((item) => item.yearHit !== null);
	const referenceTotalHa = positives.reduce((sum, item) => sum + item.referenceHa, 0);
	const predictedTotalHa = positives.reduce((sum, item) => sum + item.predictedHa, 0);
	const negativeAreaHa = negatives.reduce((sum, item) => sum + (item.chipHa ?? 0), 0);

	return {
		cases: positives.length,
		meanIou: mean(positives.map((item) => item.iou)),
		meanPrecision: mean(positives.map((item) => item.precision)),
		meanRecall: mean(positives.map((item) => item.recall)),
		meanAbsAreaErrorPct: mean(positives.map((item) => Math.abs(item.areaErrorPct))),
		pooledAreaErrorPct: referenceTotalHa === 0 ? null : ((predictedTotalHa - referenceTotalHa) / referenceTotalHa) * 100,
		yearHitPct: withYear.length === 0 ? null : (withYear.filter((item) => item.yearHit).length / withYear.length) * 100,
		negatives: negatives.length,
		falseAlarmChipPct: negatives.length === 0 ? null : (negatives.filter((item) => item.falseAlarmHa > 0).length / negatives.length) * 100,
		falseAlarmHaPer100Ha:
			negatives.length === 0 || negativeAreaHa === 0
				? null
				: (negatives.reduce((sum, item) => sum + item.falseAlarmHa, 0) / negativeAreaHa) * 100,
	};
}

// Resumo por faixa de tamanho dos positivos (as faixas sem caso não aparecem)
export function summarizeByStratum(cases: readonly CaseAccuracy[]): Record<string, AccuracySummary> {
	const result: Record<string, AccuracySummary> = {};
	const strata = [...new Set(cases.filter((item) => item.kind === 'positive' && item.stratum).map((item) => item.stratum!))].sort();
	for (const stratum of strata) {
		result[stratum] = summarizeAccuracy(cases.filter((item) => item.stratum === stratum));
	}
	return result;
}
