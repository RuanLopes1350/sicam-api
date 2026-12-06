-- Fase 2: estratégia adaptativa "voltar até achar mata + N anos antes do desmate"
ALTER TABLE analysis_series
  ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT 'fixed_years'
    CHECK (strategy IN ('fixed_years', 'back_to_forest')),
  ADD COLUMN IF NOT EXISTS years_before_clearing INTEGER NOT NULL DEFAULT 2
    CHECK (years_before_clearing BETWEEN 1 AND 5),
  ADD COLUMN IF NOT EXISTS forest_min_pct NUMERIC(5,2) NOT NULL DEFAULT 50
    CHECK (forest_min_pct BETWEEN 5 AND 99),
  ADD COLUMN IF NOT EXISTS min_year INTEGER NOT NULL DEFAULT 2016,
  ADD COLUMN IF NOT EXISTS plan_summary JSONB;

ALTER TABLE analysis_series_epochs
  ADD COLUMN IF NOT EXISTS role TEXT,
  ADD COLUMN IF NOT EXISTS forest_cover_pct NUMERIC(5,2),
  ADD COLUMN IF NOT EXISTS forest_valid_pct NUMERIC(5,2);
