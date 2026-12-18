-- Nova estratégia: história anual desde 2016, usada pela regra temporal.
ALTER TABLE analysis_series DROP CONSTRAINT IF EXISTS analysis_series_strategy_check;
ALTER TABLE analysis_series
  ADD CONSTRAINT analysis_series_strategy_check CHECK (strategy IN ('fixed_years', 'back_to_forest', 'annual_history'));
