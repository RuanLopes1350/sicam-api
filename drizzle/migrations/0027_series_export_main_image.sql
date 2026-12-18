-- Imagem de fundo do mapa principal: 'auto', 'sentinel' ou o identificador de uma cena CBERS.
ALTER TABLE series_exports ADD COLUMN IF NOT EXISTS main_image TEXT NOT NULL DEFAULT 'auto';
