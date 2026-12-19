#!/usr/bin/env bash
# Gera o .env.prod e o secrets/s3.json com senhas e chaves novas e aleatórias. Rode UMA vez, no servidor.
#
# Uso: ./gerar-segredos.sh https://sicam.seudominio.com.br admin@seudominio.com.br "Nome do Administrador"
#
# Nada sai do servidor. Os dois arquivos criados ficam com permissão só do seu usuário e estão no .gitignore.
set -euo pipefail

if [[ $# -lt 2 ]]; then
	echo "Uso: $0 <endereço público com https> <e-mail do administrador> [nome do administrador]" >&2
	exit 1
fi
PUBLIC_URL="${1%/}"
ADMIN_EMAIL="$2"
ADMIN_NAME="${3:-Administrador}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ "$PUBLIC_URL" != https://* ]]; then
	echo "ERRO: o endereço público precisa começar com https:// (o login só funciona com cookie seguro)." >&2
	exit 1
fi
if [[ -e "$HERE/.env.prod" || -e "$HERE/secrets/s3.json" ]]; then
	echo "ERRO: .env.prod ou secrets/s3.json já existe. Apague-os de propósito se quiser gerar tudo de novo (isso troca as senhas)." >&2
	exit 1
fi

# Valores só com letras e números: entram em endereços de conexão sem precisar de escape
random_token() { openssl rand -hex "$1"; }
umask 077
mkdir -p "$HERE/secrets"

# Par de chaves que assina o login (Ed25519), em uma linha cada
PRIVATE_PEM="$(openssl genpkey -algorithm ed25519)"
PUBLIC_PEM="$(printf '%s\n' "$PRIVATE_PEM" | openssl pkey -pubout)"
JWT_PRIVATE_B64="$(printf '%s\n' "$PRIVATE_PEM" | base64 -w0)"
JWT_PUBLIC_B64="$(printf '%s\n' "$PUBLIC_PEM" | base64 -w0)"

S3_ACCESS_KEY="sicam$(random_token 6)"
S3_SECRET_KEY="$(random_token 24)"
ADMIN_PASSWORD="$(random_token 10)Aa1!"

cat > "$HERE/.env.prod" <<ENV
# Gerado por gerar-segredos.sh em $(date -u +%Y-%m-%dT%H:%M:%SZ). Não coloque este arquivo no git.
SICAM_PUBLIC_URL=$PUBLIC_URL

POSTGRES_SUPERUSER_PASSWORD=$(random_token 24)
APP_MIGRATOR_PASSWORD=$(random_token 24)
APP_RUNTIME_PASSWORD=$(random_token 24)
REDIS_PASSWORD=$(random_token 24)
S3_ACCESS_KEY_ID=$S3_ACCESS_KEY
S3_SECRET_ACCESS_KEY=$S3_SECRET_KEY
JWT_ED25519_PRIVATE_KEY_B64=$JWT_PRIVATE_B64
JWT_ED25519_PUBLIC_KEY_B64=$JWT_PUBLIC_B64

# Primeiro administrador (usado só pelo comando de criação inicial). Troque a senha no primeiro acesso.
SEED_ADMIN_EMAIL=$ADMIN_EMAIL
SEED_ADMIN_NAME=$ADMIN_NAME
SEED_ADMIN_PASSWORD=$ADMIN_PASSWORD

# Portas só no 127.0.0.1 do servidor (o proxy encaminha para elas). Mude se alguma já estiver em uso.
API_HOST_PORT=13333
WEB_HOST_PORT=15173

# Tetos de uso. Servidor com 4 GB: WORKER_MEM_LIMIT=2g e POSTGRES_MEM_LIMIT=768m.
WORKER_MEM_LIMIT=3g
WORKER_CPUS=2
WORKER_GEO_CONCURRENCY=1
MAX_AOI_AREA_HA=5000
MAX_ACTIVE_RUNS_PER_USER=2
ENV

cat > "$HERE/secrets/s3.json" <<JSON
{
  "identities": [
    {
      "name": "sicam-runtime",
      "credentials": [{ "accessKey": "$S3_ACCESS_KEY", "secretKey": "$S3_SECRET_KEY" }],
      "actions": ["Admin", "Read", "List", "Tagging", "Write"]
    }
  ]
}
JSON

echo "Criados: deploy/.env.prod e deploy/secrets/s3.json (permissão 600)."
echo "Administrador inicial: $ADMIN_EMAIL"
echo "Senha inicial (anote agora, ela também está no .env.prod): $ADMIN_PASSWORD"
