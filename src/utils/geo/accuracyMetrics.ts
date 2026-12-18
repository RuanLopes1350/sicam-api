// Medição do método atual contra áreas de referência desenhadas à mão (fase 4 do plano).
// Os cálculos de interseção e união são feitos no PostGIS, em projeção de área (SIRGAS 2000 Policônica, 5880).
import { getPool } from '../../config/dbConfig.js';

export interface ReferenceCase {
	id: string;
	// "treino" ajusta os limiares; "teste" só é olhado no fim
	split: 'train' | 'test';
	referenceYear: number | null;
	predictedYear: number | null;
	// GeoJSON de Polygon ou MultiPolygon em SIRGAS 2000 (EPSG:4674)
	reference: unknown;
	predicted: unknown;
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
}

export interface AccuracySummary {
	cases: number;
	meanIou: number;
	meanPrecision: number;
	meanRecall: number;
	meanAbsAreaErrorPct: number;
	yearHitPct: number | null;
}

const SQUARE_METERS_PER_HA = 10_000;

function ratio(part: number, whole: number): number {
	return whole > 0 ? part / whole : 0;
}

export async function measureCase(item: ReferenceCase): Promise<CaseAccuracy> {
	const result = await getPool().query<{ reference_m2: number; predicted_m2: number; inter_m2: number; union_m2: number }>(
		`WITH shapes AS (
       SELECT ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1), 4674)), 5880) AS reference,
              ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($2), 4674)), 5880) AS predicted
     )
     SELECT ST_Area(reference)::float8 AS reference_m2,
            ST_Area(predicted)::float8 AS predicted_m2,
            ST_Area(ST_Intersection(reference, predicted))::float8 AS inter_m2,
            ST_Area(ST_Union(reference, predicted))::float8 AS union_m2
     FROM shapes`,
		[JSON.stringify(item.reference), JSON.stringify(item.predicted)],
	);
	const row = result.rows[0]!;
	const hasBothYears = item.referenceYear !== null && item.predictedYear !== null;

	return {
		id: item.id,
		split: item.split,
		referenceHa: row.reference_m2 / SQUARE_METERS_PER_HA,
		predictedHa: row.predicted_m2 / SQUARE_METERS_PER_HA,
		iou: ratio(row.inter_m2, row.union_m2),
		precision: ratio(row.inter_m2, row.predicted_m2),
		recall: ratio(row.inter_m2, row.reference_m2),
		areaErrorPct: row.reference_m2 > 0 ? ((row.predicted_m2 - row.reference_m2) / row.reference_m2) * 100 : 0,
		yearHit: hasBothYears ? item.referenceYear === item.predictedYear : null,
	};
}

function mean(values: readonly number[]): number {
	return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarizeAccuracy(cases: readonly CaseAccuracy[]): AccuracySummary {
	const withYear = cases.filter((item) => item.yearHit !== null);
	return {
		cases: cases.length,
		meanIou: mean(cases.map((item) => item.iou)),
		meanPrecision: mean(cases.map((item) => item.precision)),
		meanRecall: mean(cases.map((item) => item.recall)),
		meanAbsAreaErrorPct: mean(cases.map((item) => Math.abs(item.areaErrorPct))),
		yearHitPct: withYear.length === 0 ? null : (withYear.filter((item) => item.yearHit).length / withYear.length) * 100,
	};
}
