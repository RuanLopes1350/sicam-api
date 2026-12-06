-- Pacote de exportação da série (PDF + PNGs avulsos + manifesto), gerado em fila e guardado no S3 privado
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'series_export_generated';
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'series_export_downloaded';

DO $$ BEGIN
	CREATE TYPE series_export_status AS ENUM ('queued', 'processing', 'ready', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS series_exports (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	series_id uuid NOT NULL REFERENCES analysis_series(id) ON DELETE RESTRICT,
	status series_export_status NOT NULL DEFAULT 'queued',
	upscale integer NOT NULL DEFAULT 2 CHECK (upscale IN (1, 2, 4)),
	focus text NOT NULL DEFAULT 'aoi' CHECK (focus IN ('aoi', 'contexto')),
	requested_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
	storage_bucket text,
	pdf_storage_key text,
	pdf_size_bytes bigint,
	pdf_sha256 text,
	zip_storage_key text,
	zip_size_bytes bigint,
	zip_sha256 text,
	file_count integer,
	manifest jsonb,
	error_code text,
	error_detail text,
	queued_at timestamptz NOT NULL DEFAULT now(),
	finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS series_exports_series_idx ON series_exports (series_id, queued_at DESC);
