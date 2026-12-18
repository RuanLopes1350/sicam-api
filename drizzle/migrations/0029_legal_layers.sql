-- Bases legais públicas (embargos, unidades de conservação, terras indígenas, autorizações) copiadas
-- para o PostGIS local. Os cruzamentos são feitos aqui: a área analisada nunca é enviada para fora.
-- Só guardamos geometria, número e data; nenhum nome de pessoa ou documento.
CREATE TABLE IF NOT EXISTS legal_features (
  id BIGSERIAL PRIMARY KEY,
  layer_key TEXT NOT NULL,
  reference TEXT,
  reference_date DATE,
  geom geometry(MultiPolygon, 4674) NOT NULL
);
CREATE INDEX IF NOT EXISTS legal_features_geom_idx ON legal_features USING GIST (geom);
CREATE INDEX IF NOT EXISTS legal_features_layer_idx ON legal_features (layer_key);

CREATE TABLE IF NOT EXISTS legal_layer_snapshots (
  layer_key TEXT PRIMARY KEY,
  fetched_at TIMESTAMPTZ NOT NULL,
  feature_count INTEGER NOT NULL
);

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, DELETE ON legal_features TO app_runtime;
    GRANT SELECT, INSERT, UPDATE ON legal_layer_snapshots TO app_runtime;
    GRANT USAGE, SELECT ON SEQUENCE legal_features_id_seq TO app_runtime;
  END IF;
END $$;
