-- Cenas em dúvida de nuvem sobre o lote: o analista aprova ou recusa antes de o pacote ser gerado
CREATE TABLE IF NOT EXISTS series_image_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id UUID NOT NULL REFERENCES analysis_series(id) ON DELETE CASCADE,
  year INTEGER NOT NULL,
  scene_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  cloud_pct NUMERIC(5,1) NOT NULL,
  thumbnail_png TEXT NOT NULL,
  decision TEXT CHECK (decision IN ('approved', 'rejected')),
  decided_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT series_image_reviews_series_scene_key UNIQUE (series_id, scene_id)
);

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'series_image_reviewed';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON series_image_reviews TO app_runtime;
  END IF;
END $$;
