-- Dano ambiental (um ou mais polígonos) e ponto de referência, separados do limite do lote (AOI).
-- Diferente da AOI, são anotações do analista e podem ser ajustadas depois da criação do caso.
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS damage_geom geometry(MultiPolygon, 4674)
  CHECK (damage_geom IS NULL OR ST_IsValid(damage_geom));
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS damage_area_ha numeric(14, 4);
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS reference_point geometry(Point, 4674);

CREATE OR REPLACE FUNCTION fn_trg_analysis_cases_damage_area()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.damage_area_ha := CASE
    WHEN NEW.damage_geom IS NULL THEN NULL
    ELSE fn_calc_area_ha_sirgas(NEW.damage_geom, NEW.utm_srid)
  END;
  RETURN NEW;
END;
$$;

-- O "z_" garante que roda depois do geo_guard (ordem alfabética), com utm_srid já definido
DROP TRIGGER IF EXISTS trg_analysis_cases_z_damage_area ON analysis_cases;
CREATE TRIGGER trg_analysis_cases_z_damage_area
  BEFORE INSERT OR UPDATE ON analysis_cases
  FOR EACH ROW
  EXECUTE FUNCTION fn_trg_analysis_cases_damage_area();
