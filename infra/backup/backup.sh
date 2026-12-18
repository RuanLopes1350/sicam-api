#!/usr/bin/env bash
# Backup do SICAM: banco de dados (pg_dump) e arquivos do SeaweedFS, juntos num único arquivo criptografado.
#
# Uso:    BACKUP_PASSPHRASE_FILE=/caminho/senha.txt ./backup.sh
# Opções (variáveis de ambiente, todas com padrão):
#   BACKUP_DIR              pasta de destino              (padrão: ./backups)
#   BACKUP_KEEP             quantos backups manter        (padrão: 14)
#   POSTGRES_CONTAINER      nome do container do banco    (padrão: sicam-postgres)
#   S3_CONTAINER            nome do container dos arquivos (padrão: sicam-s3)
#   POSTGRES_SUPERUSER      usuário do banco              (padrão: postgres)
#   POSTGRES_DB             nome do banco                 (padrão: sicam)
#
# Nada é enviado para fora da máquina. A senha fica só no arquivo indicado, nunca na linha de comando.
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-sicam-postgres}"
S3_CONTAINER="${S3_CONTAINER:-sicam-s3}"
POSTGRES_SUPERUSER="${POSTGRES_SUPERUSER:-postgres}"
POSTGRES_DB="${POSTGRES_DB:-sicam}"

if [[ -z "${BACKUP_PASSPHRASE_FILE:-}" || ! -s "$BACKUP_PASSPHRASE_FILE" ]]; then
	echo "ERRO: defina BACKUP_PASSPHRASE_FILE com o caminho de um arquivo que contém a senha do backup." >&2
	exit 1
fi

mkdir -p "$BACKUP_DIR"
WORK_DIR="$(mktemp -d)"
# A pasta de trabalho guarda dados sem criptografia: é apagada sempre, mesmo se algo falhar
trap 'rm -rf "$WORK_DIR"' EXIT

STAMP="$(date +%Y%m%d-%H%M%S)"
OUTPUT_FILE="$BACKUP_DIR/sicam-$STAMP.tar.gpg"

echo "1/4 Exportando o banco de dados ($POSTGRES_DB)..."
docker exec "$POSTGRES_CONTAINER" pg_dump -U "$POSTGRES_SUPERUSER" -d "$POSTGRES_DB" --format=custom > "$WORK_DIR/banco.dump"

echo "2/4 Copiando os arquivos guardados (SeaweedFS)..."
mkdir "$WORK_DIR/arquivos"
docker cp "$S3_CONTAINER:/data/." "$WORK_DIR/arquivos/"

echo "3/4 Registrando as somas de verificação (SHA-256)..."
(cd "$WORK_DIR" && find arquivos -type f -exec sha256sum {} + > somas.sha256 && sha256sum banco.dump >> somas.sha256)

echo "4/4 Criptografando (AES-256)..."
tar -cf "$WORK_DIR/pacote.tar" -C "$WORK_DIR" banco.dump arquivos somas.sha256
gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE" \
	--symmetric --cipher-algo AES256 --output "$OUTPUT_FILE" "$WORK_DIR/pacote.tar"

# Rodízio: os nomes têm data e hora, então a ordem alfabética é a ordem cronológica
EXISTING=("$BACKUP_DIR"/sicam-*.tar.gpg)
EXCESS=$(( ${#EXISTING[@]} - BACKUP_KEEP ))
for (( i = 0; i < EXCESS; i++ )); do
	rm -f "${EXISTING[$i]}"
done

echo "Backup pronto: $OUTPUT_FILE"
