-- Regra v2: o ano com mata é definido pela área hoje sem mata (por pixel), não pelo % de mata da AOI.
ALTER TABLE analysis_series RENAME COLUMN forest_min_pct TO min_gain_pct;
ALTER TABLE analysis_series DROP CONSTRAINT IF EXISTS analysis_series_forest_min_pct_check;
ALTER TABLE analysis_series ALTER COLUMN min_gain_pct SET DEFAULT 5;
UPDATE analysis_series SET min_gain_pct = 5 WHERE strategy = 'back_to_forest' AND min_gain_pct = 50;
ALTER TABLE analysis_series ADD CONSTRAINT analysis_series_min_gain_pct_check CHECK (min_gain_pct BETWEEN 1 AND 50);
ALTER TABLE analysis_series_epochs ADD COLUMN IF NOT EXISTS forest_in_cleared_pct NUMERIC(5,2);
