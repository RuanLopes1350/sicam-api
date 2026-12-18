-- Ajuste manual dos vértices de um polígono detectado, guardando o original.
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'feature_geometry_adjusted';

-- original_* ficam vazios enquanto o polígono é o mesmo que o sistema detectou.
ALTER TABLE detected_features ADD COLUMN IF NOT EXISTS original_geom geometry(Polygon, 4674);
ALTER TABLE detected_features ADD COLUMN IF NOT EXISTS original_area_ha numeric(14, 4);
ALTER TABLE detected_features ADD COLUMN IF NOT EXISTS adjusted_by uuid REFERENCES users(id) ON DELETE RESTRICT;
ALTER TABLE detected_features ADD COLUMN IF NOT EXISTS adjusted_at timestamptz;

-- Substitui a regra da migration 0010: a geometria agora pode mudar, mas só na revisão,
-- e o próprio gatilho guarda o original e recalcula área e centro (não confia no cliente).
CREATE OR REPLACE FUNCTION fn_trg_detected_features_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_run_status run_status;
  v_utm_srid INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Feições detectadas nunca podem ser removidas. Utilize review_status = dismissed_noise.'
      USING ERRCODE = '42501';
  END IF;

  SELECT r.status, c.utm_srid INTO v_run_status, v_utm_srid
  FROM analysis_runs r
  JOIN analysis_cases c ON c.id = r.case_id
  WHERE r.id = NEW.run_id;

  IF TG_OP = 'INSERT' THEN
    IF v_run_status NOT IN ('vectorizing', 'processing_ndvi') THEN
      RAISE EXCEPTION 'Feições só podem ser inseridas enquanto a execução está em processamento (status atual: %).', v_run_status
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Daqui para baixo é UPDATE
  IF v_run_status <> 'ready_for_review' THEN
    RAISE EXCEPTION 'Revisão bloqueada: a execução encontra-se em estado %.', v_run_status
      USING ERRCODE = '42501';
  END IF;

  IF OLD.feature_class <> NEW.feature_class OR OLD.mean_delta_ndvi <> NEW.mean_delta_ndvi THEN
    RAISE EXCEPTION 'Classe e métricas espectrais de feições detectadas são imutáveis.'
      USING ERRCODE = '42501';
  END IF;

  -- ST_OrderingEquals compara vértice por vértice
  IF ST_OrderingEquals(OLD.geom, NEW.geom) THEN
    IF OLD.area_ha <> NEW.area_ha
       OR OLD.original_area_ha IS DISTINCT FROM NEW.original_area_ha
       OR OLD.original_geom::text IS DISTINCT FROM NEW.original_geom::text THEN
      RAISE EXCEPTION 'Área e polígono original só mudam junto com a geometria.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.original_geom IS NOT NULL AND ST_OrderingEquals(OLD.original_geom, NEW.geom) THEN
    -- Voltou ao polígono detectado: não há mais ajuste
    NEW.original_geom := NULL;
    NEW.original_area_ha := NULL;
  ELSE
    NEW.original_geom := COALESCE(OLD.original_geom, OLD.geom);
    NEW.original_area_ha := COALESCE(OLD.original_area_ha, OLD.area_ha);
  END IF;

  NEW.area_ha := fn_calc_area_ha_sirgas(NEW.geom, v_utm_srid);
  NEW.centroid_lat := ROUND(ST_Y(ST_PointOnSurface(NEW.geom))::numeric, 7);
  NEW.centroid_lon := ROUND(ST_X(ST_PointOnSurface(NEW.geom))::numeric, 7);
  NEW.centroid_utm_e := ROUND(ST_X(ST_Transform(ST_PointOnSurface(NEW.geom), v_utm_srid))::numeric, 2);
  NEW.centroid_utm_n := ROUND(ST_Y(ST_Transform(ST_PointOnSurface(NEW.geom), v_utm_srid))::numeric, 2);

  RETURN NEW;
END;
$$;
