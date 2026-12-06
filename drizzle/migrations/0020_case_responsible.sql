-- Identificação do responsável pelo dano (nome, CPF/CNPJ, município). Campos preparados e opcionais:
-- a origem é o cadastro da SEDAM, ainda sem integração; permanecem nulos até lá.
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS responsible_name text;
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS responsible_document text;
ALTER TABLE analysis_cases ADD COLUMN IF NOT EXISTS responsible_municipality text;
