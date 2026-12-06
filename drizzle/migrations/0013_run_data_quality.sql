-- Migration 0013: Qualidade dos dados raster por execução (cobertura dentro da AOI e tiles ignorados)
ALTER TABLE analysis_runs ADD COLUMN IF NOT EXISTS data_quality JSONB;
