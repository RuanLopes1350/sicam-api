-- Migration 0014: Séries multitemporais (um ano = uma época; cada comparação entre épocas é um analysis_run)

DO $$ BEGIN
  CREATE TYPE series_status AS ENUM ('planning', 'running', 'ready_for_review', 'partial', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE series_epoch_status AS ENUM ('pending', 'selected', 'unusable', 'no_scene', 'error');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'series_created';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'series_planned';

CREATE TABLE IF NOT EXISTS analysis_series (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id                UUID NOT NULL REFERENCES analysis_cases(id) ON DELETE RESTRICT,
  series_number          INTEGER NOT NULL CHECK (series_number >= 1),
  status                 series_status NOT NULL DEFAULT 'planning',
  reference_year         INTEGER NOT NULL,
  anchor_year            INTEGER,
  years                  INTEGER[] NOT NULL CHECK (cardinality(years) >= 2),
  season_start           CHAR(5) NOT NULL,
  season_end             CHAR(5) NOT NULL,
  providers              stac_provider[] NOT NULL,
  max_global_cloud_pct   NUMERIC(5, 2) NOT NULL,
  max_aoi_cloud_pct      NUMERIC(5, 2) NOT NULL,
  min_aoi_coverage_pct   NUMERIC(5, 2) NOT NULL,
  comparison_mode        TEXT NOT NULL CHECK (comparison_mode IN ('consecutive', 'to_reference', 'both')),
  preset_name            TEXT NOT NULL,
  is_custom_params       BOOLEAN NOT NULL DEFAULT FALSE,
  algorithm_params       JSONB NOT NULL,
  engine_version         TEXT NOT NULL,
  bullmq_job_id          TEXT,
  error_code             TEXT,
  error_detail           TEXT,
  created_by             UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  queued_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  planned_at             TIMESTAMPTZ,
  finished_at            TIMESTAMPTZ,
  CONSTRAINT analysis_series_case_number_key UNIQUE (case_id, series_number)
);

CREATE TABLE IF NOT EXISTS analysis_series_epochs (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id              UUID NOT NULL REFERENCES analysis_series(id) ON DELETE RESTRICT,
  year                   INTEGER NOT NULL,
  status                 series_epoch_status NOT NULL DEFAULT 'pending',
  provider               stac_provider,
  collection             TEXT,
  item_ids               TEXT[],
  acquired_at            TIMESTAMPTZ,
  aoi_cloud_pct          NUMERIC(5, 2),
  aoi_coverage_pct       NUMERIC(5, 2),
  scene_metadata         JSONB,
  candidates_evaluated   INTEGER,
  rejection_reason       TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT analysis_series_epochs_series_year_key UNIQUE (series_id, year)
);

ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS series_id UUID REFERENCES analysis_series(id) ON DELETE RESTRICT;
ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS series_from_epoch_id UUID REFERENCES analysis_series_epochs(id) ON DELETE RESTRICT;
ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS series_to_epoch_id UUID REFERENCES analysis_series_epochs(id) ON DELETE RESTRICT;

-- Idempotência do planejamento: cada par (época origem -> época destino) gera no máximo um run por série
CREATE UNIQUE INDEX IF NOT EXISTS analysis_runs_series_pair_key
  ON analysis_runs (series_id, series_from_epoch_id, series_to_epoch_id)
  WHERE series_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_analysis_series_case ON analysis_series (case_id, series_number DESC);
CREATE INDEX IF NOT EXISTS idx_analysis_series_user_active ON analysis_series (created_by) WHERE status IN ('planning', 'running');
CREATE INDEX IF NOT EXISTS idx_analysis_runs_series ON analysis_runs (series_id) WHERE series_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON analysis_series, analysis_series_epochs TO app_runtime;
  END IF;
END $$;
