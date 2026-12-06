-- UF padrão do sistema (ex.: RO ou MT): pré-seleciona a UF e o enquadramento do mapa para os operadores
ALTER TABLE app_branding ADD COLUMN IF NOT EXISTS default_uf char(2) NOT NULL DEFAULT 'RO';
