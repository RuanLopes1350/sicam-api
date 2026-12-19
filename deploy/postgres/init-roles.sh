#!/bin/sh
# Cria os papéis do banco na primeira inicialização, com as senhas do .env.prod (nunca as de exemplo).
# O papel app_migrator cria e altera tabelas; o app_runtime, usado pela API, só lê e grava dados.
set -e

psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
	-v migrator_password="$APP_MIGRATOR_PASSWORD" \
	-v runtime_password="$APP_RUNTIME_PASSWORD" <<'SQL'
CREATE ROLE app_migrator WITH LOGIN PASSWORD :'migrator_password' CREATEDB;
CREATE ROLE app_runtime WITH LOGIN PASSWORD :'runtime_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER DATABASE sicam OWNER TO app_migrator;
GRANT CONNECT ON DATABASE sicam TO app_migrator, app_runtime;
GRANT ALL PRIVILEGES ON SCHEMA public TO app_migrator;
-- PostGIS e pgcrypto exigem superusuário na primeira ativação
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
SQL
