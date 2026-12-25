-- Conferência da marcação pelos operadores: os contornos comparados e cada resposta dada.
-- Serve para medir o acerto do sistema e ajustar os limites; não muda a análise nem a carta.
CREATE TABLE IF NOT EXISTS assessment_comparisons (
  run_id UUID PRIMARY KEY REFERENCES analysis_runs(id) ON DELETE CASCADE,
  variants JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Só recebe linhas novas: mudar de ideia cria outra resposta, e vale a mais recente
CREATE TABLE IF NOT EXISTS operator_assessments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('contour', 'partial_change', 'reference')),
  feature_id UUID REFERENCES detected_features(id) ON DELETE CASCADE,
  answer TEXT NOT NULL,
  geometry JSONB,
  context JSONB NOT NULL,
  note TEXT,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS operator_assessments_run_idx ON operator_assessments (run_id, created_at);

ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'assessment_recorded';

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT ON assessment_comparisons TO app_runtime;
    GRANT SELECT, INSERT ON operator_assessments TO app_runtime;
  END IF;
END $$;
