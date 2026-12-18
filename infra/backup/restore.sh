#!/usr/bin/env bash
# Restauração de um backup do SICAM para um banco NOVO (nunca sobrescreve o banco em uso).
#
# Uso:    BACKUP_PASSPHRASE_FILE=/caminho/senha.txt ./restore.sh sicam-AAAAMMDD-HHMMSS.tar.gpg [banco_novo] [pasta_dos_arquivos]
#   banco_novo           nome do banco a criar          (padrão: sicam_restauracao_teste)
#   pasta_dos_arquivos   onde colocar os arquivos do S3 (padrão: ./restauracao_arquivos)
#
# Depois de restaurar, o script confere as somas SHA-256 e mostra a contagem de algumas tabelas.
# Para colocar o banco restaurado em uso, siga o roteiro em docs/INSTALACAO_E_ATUALIZACAO.md.
set -euo pipefail

BACKUP_FILE="${1:-}"
TARGET_DB="${2:-sicam_restauracao_teste}"
FILES_DIR="${3:-./restauracao_arquivos}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-sicam-postgres}"
POSTGRES_SUPERUSER="${POSTGRES_SUPERUSER:-postgres}"
LIVE_DB="${POSTGRES_DB:-sicam}"

if [[ -z "$BACKUP_FILE" || ! -f "$BACKUP_FILE" ]]; then
	echo "ERRO: informe o arquivo de backup (.tar.gpg) como primeiro argumento." >&2
	exit 1
fi
if [[ -z "${BACKUP_PASSPHRASE_FILE:-}" || ! -s "$BACKUP_PASSPHRASE_FILE" ]]; then
	echo "ERRO: defina BACKUP_PASSPHRASE_FILE com o caminho do arquivo que contém a senha do backup." >&2
	exit 1
fi
if [[ "$TARGET_DB" == "$LIVE_DB" ]]; then
	echo "ERRO: o banco de destino não pode ser o banco em uso ($LIVE_DB). Restaure num banco novo e troque depois." >&2
	exit 1
fi
if [[ -e "$FILES_DIR" ]]; then
	echo "ERRO: a pasta $FILES_DIR já existe. Escolha outra ou apague a antiga." >&2
	exit 1
fi

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

echo "1/5 Descriptografando..."
gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE" \
	--decrypt --output "$WORK_DIR/pacote.tar" "$BACKUP_FILE"
tar -xf "$WORK_DIR/pacote.tar" -C "$WORK_DIR"

echo "2/5 Conferindo as somas SHA-256..."
(cd "$WORK_DIR" && sha256sum --check --quiet somas.sha256)

echo "3/5 Criando o banco $TARGET_DB..."
docker exec "$POSTGRES_CONTAINER" createdb -U "$POSTGRES_SUPERUSER" "$TARGET_DB"

echo "4/5 Restaurando as tabelas e os dados..."
docker exec -i "$POSTGRES_CONTAINER" pg_restore -U "$POSTGRES_SUPERUSER" -d "$TARGET_DB" --exit-on-error < "$WORK_DIR/banco.dump"

echo "5/5 Colocando os arquivos em $FILES_DIR..."
mkdir -p "$FILES_DIR"
cp -a "$WORK_DIR/arquivos/." "$FILES_DIR/"

echo "Conferência rápida (contagem de linhas no banco restaurado):"
for TABLE in users analysis_cases analysis_runs audit_logs; do
	COUNT=$(docker exec "$POSTGRES_CONTAINER" psql -U "$POSTGRES_SUPERUSER" -d "$TARGET_DB" -tA -c "SELECT COUNT(*) FROM $TABLE")
	echo "  $TABLE: $COUNT"
done
echo "Restauração concluída no banco $TARGET_DB."
