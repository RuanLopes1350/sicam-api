#!/usr/bin/env bash
# Constrói as imagens do SICAM para ARM64 (a arquitetura da VPS Oracle) neste computador, com emulação (QEMU),
# confere se os módulos nativos carregam em ARM e junta tudo num arquivo para levar à VPS.
# Nada é enviado para a internet nem para a VPS: o envio é um passo seu (as instruções aparecem no final).
#
# Uso: ./construir-arm64.sh [arquivo de saída]     (padrão: ~/sicam-imagens-arm64.tar.gz)
# Requisito: o repositório sicam-front ao lado da pasta do sicam-api.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${1:-$HOME/sicam-imagens-arm64.tar.gz}"
TAG=arm64
cd "$HERE"

# 1) A emulação de ARM precisa estar ativa neste computador
if ! docker run --rm --platform linux/arm64 node:22-bookworm-slim uname -m 2>/dev/null | grep -q aarch64; then
	echo "ERRO: este computador ainda não emula ARM. Ative uma vez com:" >&2
	echo "  docker run --rm --privileged multiarch/qemu-user-static --reset -p yes" >&2
	exit 1
fi

# 2) Construção das quatro imagens do SICAM (a do banco, a da API, a do worker e a da tela)
echo "1/4 Banco (PostgreSQL com PostGIS)..."
docker buildx build --platform linux/arm64 -t "sicam-prod-postgres:$TAG" --load ./postgres
echo "2/4 API..."
docker buildx build --platform linux/arm64 --target api -t "sicam-prod-api:$TAG" --load ..
echo "3/4 Worker (com o Chromium)..."
docker buildx build --platform linux/arm64 --target worker -t "sicam-prod-worker:$TAG" --load ..
echo "4/4 Tela..."
docker buildx build --platform linux/arm64 --build-arg NEXT_PUBLIC_API_BASE_URL="" -t "sicam-prod-web:$TAG" --load ../../sicam-front

# 3) Conferência em ARM: os módulos nativos carregam e o Chromium existe?
echo "Conferindo os módulos nativos em ARM..."
# O onnxruntime-node fica de fora desta conferência: sob emulação ele trava, mas só é carregado quando o modelo
# de desmatamento é ligado (DEFORESTATION_MODEL_DIR), o que não acontece na primeira implantação.
docker run --rm --platform linux/arm64 "sicam-prod-api:$TAG" node -e "
	require('@node-rs/argon2'); require('sharp');
	console.log('módulos nativos ok em', process.arch);"
docker run --rm --platform linux/arm64 --entrypoint node "sicam-prod-worker:$TAG" -e "
	const { chromium } = require('playwright');
	const fs = require('fs'); const path = chromium.executablePath();
	if (!fs.existsSync(path)) { console.error('Chromium ausente:', path); process.exit(1); }
	console.log('Chromium presente:', path);"

# 4) Um arquivo só, compactado, com as quatro imagens
echo "Gerando $OUT ..."
docker save "sicam-prod-postgres:$TAG" "sicam-prod-api:$TAG" "sicam-prod-worker:$TAG" "sicam-prod-web:$TAG" | gzip > "$OUT"
ls -lh "$OUT" | awk '{print "Arquivo pronto:", $9, "(" $5 ")"}'
echo
echo "Para levar à VPS (rode você, de um terminal com acesso a ela):"
echo "  scp -i <chave> \"$OUT\" ubuntu@<ip-da-vps>:/home/ubuntu/documents/docker_compose_files/sicam/"
echo "  ssh -i <chave> ubuntu@<ip-da-vps> 'gunzip -c /home/ubuntu/documents/docker_compose_files/sicam/$(basename "$OUT") | docker load'"
