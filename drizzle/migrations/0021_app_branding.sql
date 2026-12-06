-- Identidade visual editável pelo administrador (nome/subtítulo da organização e logo) usada nos cabeçalhos dos PDFs.
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'branding_updated';

CREATE TABLE IF NOT EXISTS app_branding (
	id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
	organization_name text NOT NULL DEFAULT 'SICAM',
	organization_subtitle text,
	logo_storage_key text,
	logo_content_type text,
	logo_sha256 text,
	logo_size_bytes integer,
	updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
	updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO app_branding (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_runtime') THEN
    GRANT SELECT, INSERT, UPDATE ON app_branding TO app_runtime;
  END IF;
END $$;
