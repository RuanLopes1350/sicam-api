-- Séries adaptativas (back_to_forest) nascem sem anos: os anos são decididos durante o planejamento.
ALTER TABLE analysis_series DROP CONSTRAINT IF EXISTS analysis_series_years_check;
ALTER TABLE analysis_series
  ADD CONSTRAINT analysis_series_years_check
  CHECK (strategy = 'back_to_forest' OR cardinality(years) >= 2);
