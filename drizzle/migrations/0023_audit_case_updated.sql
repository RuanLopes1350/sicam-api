-- Trilha de auditoria para edição dos metadados do caso, inclusive a identificação do responsável.
ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'case_updated';
