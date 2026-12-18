// Gravação das bases legais e cruzamento espacial com o lote e o dano.
import { getPool } from '../config/dbConfig.js';
import { LEGAL_LAYERS } from '../utils/geo/legal/legalLayers.js';
import type { LegalFeature } from '../utils/geo/legal/sedamWfsClient.js';

const INSERT_BATCH = 500;
// Sobreposições menores que isto são ruído de digitalização
const MIN_OVERLAP_HA = 0.01;

export interface LegalOverlap {
	label: string;
	reference: string | null;
	referenceDate: string | null;
	lotHa: number;
	damageHa: number | null;
}

export interface LegalCrossing {
	// consultedAt null = base ainda não importada nesta instalação
	sources: Array<{ label: string; consultedAt: string | null }>;
	overlaps: LegalOverlap[];
}

// Data no fuso de Rondônia (AAAA-MM-DD); em UTC a consulta da noite cairia no dia seguinte
function toLocalDate(moment: Date): string {
	return moment.toLocaleDateString('sv-SE', { timeZone: 'America/Porto_Velho' });
}

class LegalRepository {
	// Troca todo o conteúdo de uma camada dentro de uma transação
	async replaceLayer(layerKey: string, features: readonly LegalFeature[], fetchedAt: Date): Promise<void> {
		const client = await getPool().connect();
		try {
			await client.query('BEGIN');
			await client.query('DELETE FROM legal_features WHERE layer_key = $1', [layerKey]);
			for (let start = 0; start < features.length; start += INSERT_BATCH) {
				const batch = features.slice(start, start + INSERT_BATCH);
				await client.query(
					`INSERT INTO legal_features (layer_key, reference, reference_date, geom)
           SELECT $1, item->>'reference', (item->>'referenceDate')::date, shape.geom
           FROM jsonb_array_elements($2::jsonb) AS item
           CROSS JOIN LATERAL (
             SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(
               ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON(item->'geometry'), 4674))), 3)) AS geom
           ) AS shape
           WHERE NOT ST_IsEmpty(shape.geom)`,
					[layerKey, JSON.stringify(batch)],
				);
			}
			await client.query(
				`INSERT INTO legal_layer_snapshots (layer_key, fetched_at, feature_count) VALUES ($1, $2, $3)
         ON CONFLICT (layer_key) DO UPDATE SET fetched_at = $2, feature_count = $3`,
				[layerKey, fetchedAt, features.length],
			);
			await client.query('COMMIT');
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	}

	// null quando nenhuma base foi importada: a carta não afirma nada sobre sobreposições
	async findCrossing(params: {
		aoiGeoJson: unknown;
		damageGeoJson: unknown | null;
		utmSrid: number;
	}): Promise<LegalCrossing | null> {
		const snapshots = await getPool().query<{ layer_key: string; fetched_at: Date }>(
			'SELECT layer_key, fetched_at FROM legal_layer_snapshots',
		);
		if (snapshots.rows.length === 0) return null;

		const damage = params.damageGeoJson ? JSON.stringify(params.damageGeoJson) : null;
		const result = await getPool().query<{
			layer_key: string;
			reference: string | null;
			reference_date: string | null;
			lot_ha: number;
			damage_ha: number | null;
		}>(
			`WITH area AS (
         SELECT ST_SetSRID(ST_GeomFromGeoJSON($1), 4674) AS lot_geo,
                ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($1), 4674), $3::int) AS lot,
                ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4674), $3::int) AS damage
       ), hit AS (
         SELECT f.layer_key, f.reference, f.reference_date, ST_Union(ST_Transform(f.geom, $3::int)) AS geom
         FROM legal_features f, area
         WHERE ST_Intersects(f.geom, area.lot_geo)
         GROUP BY f.layer_key, f.reference, f.reference_date
       )
       SELECT hit.layer_key, hit.reference, to_char(hit.reference_date, 'YYYY-MM-DD') AS reference_date,
              (ST_Area(ST_Intersection(hit.geom, area.lot)) / 10000)::float8 AS lot_ha,
              (ST_Area(ST_Intersection(hit.geom, area.damage)) / 10000)::float8 AS damage_ha
       FROM hit, area
       ORDER BY hit.layer_key, lot_ha DESC`,
			[JSON.stringify(params.aoiGeoJson), damage, params.utmSrid],
		);

		const fetchedAt = new Map(snapshots.rows.map((row) => [row.layer_key, toLocalDate(row.fetched_at)]));
		const labels = new Map(LEGAL_LAYERS.map((layer) => [layer.key, layer.label]));

		return {
			sources: LEGAL_LAYERS.map((layer) => ({ label: layer.label, consultedAt: fetchedAt.get(layer.key) ?? null })),
			overlaps: result.rows
				.filter((row) => row.lot_ha >= MIN_OVERLAP_HA)
				.map((row) => ({
					label: labels.get(row.layer_key) ?? row.layer_key,
					reference: row.reference,
					referenceDate: row.reference_date,
					lotHa: row.lot_ha,
					damageHa: row.damage_ha,
				})),
		};
	}
}

export const legalRepository = new LegalRepository();
