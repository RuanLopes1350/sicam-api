-- A âncora deixa de ser um único ano: a série pode pedir 2008 (marco legal) e 1998 (referência histórica).
ALTER TABLE analysis_series ADD COLUMN IF NOT EXISTS anchor_years INTEGER[] NOT NULL DEFAULT '{}';

UPDATE analysis_series SET anchor_years = ARRAY[anchor_year] WHERE anchor_year IS NOT NULL;

ALTER TABLE analysis_series DROP COLUMN IF EXISTS anchor_year;
