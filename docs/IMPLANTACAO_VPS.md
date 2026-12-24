# SICAM na VPS Oracle (ARM64, Traefik, compartilhada com outros projetos)

Este roteiro segue o padrão da VPS Oracle: Traefik v3 na frente, rede `rede_proxy`, etiquetas `traefik.*` e `kuma.*`, limites de recursos, `no-new-privileges`, logs com rotação e redes internas para banco e Redis. O SICAM não abre nenhuma porta no servidor.

Os arquivos ficam na pasta `deploy/` do `sicam-api`. O compose foi testado de ponta a ponta atrás de um Traefik local com os mesmos argumentos do da VPS: subida limpa, primeiro administrador, importação do IBGE, série de 3 anos, pacote ZIP e PDF, canal de tempo real e backup.

## Estado do servidor de destino

Conferido em 19/12/2026, só leitura: Ubuntu em arm64 (Neoverse-N1), 2 vCPU, 16 GB de memória com cerca de 12 GB livres, 130 GB de disco livres, carga média 0,3, Docker 29 com Compose v5, 16 containers rodando.

- **A CPU é o recurso escasso, não a memória.** Os 2 vCPU são divididos com todos os projetos. Por isso o worker fica limitado a 1,5 CPU, o banco a 0,75 e a API a 0,5, todos com peso baixo (`cpu_shares` 256, o padrão é 1024): com o servidor ocupado, os outros projetos passam na frente. A carta demora mais que numa máquina maior, mas não tira CPU de ninguém.
- **ARM:** a imagem oficial `postgis/postgis` não existe para arm64. O banco é construído por `deploy/postgres/Dockerfile` (PostgreSQL 16 oficial com o PostGIS do Debian). SeaweedFS, Redis e Node têm versão arm64.

## Medidas feitas no teste (amd64, para ter uma referência)

| Etapa | Resultado |
|---|---|
| Análise de uma série de 6 anos (9 ha), uma comparação por vez | 77 s em média |
| A mesma, com 3 comparações e 4 anos em paralelo | 48 s em média (38% menos), worker abaixo de 300 MB |
| Pacote da série, cache frio (baixando do INPE) | 153 s para 3 anos e 531 s para 6 anos, worker com pico de 1 GB, Node com pico de 733 MB |
| Pacote da série depois do aquecimento do cache | 81 s para 6 anos (imagens de 2 m em 2,7 s) |
| Tudo parado, sem uso | cerca de 1,3 GB somados |
| Imagens Docker | cerca de 6 GB (a do worker tem 3 GB por causa do Chromium) |
| Lote de ~288 ha, série 2017 a 2026, cache frio (23/12/2026) | análise 77 s, pacote 346 s; com as imagens já guardadas, 27 s |

Na VPS, com 1,5 CPU para o worker, espere o pacote levar mais tempo que isso.

## O que protege os outros projetos

| Cuidado | Como |
|---|---|
| Nenhuma porta aberta no servidor | API e tela entram só na `rede_proxy`, por etiquetas do Traefik. |
| Redes internas | Banco, Redis e arquivos ficam em redes com `internal: true`, sem internet. Só API e worker têm uma rede com saída. |
| Teto de memória e CPU | Cada serviço tem limite. Passou do teto de memória, só o container dele reinicia. Ajuste no `.env.prod`. |
| Peso baixo de CPU | `cpu_shares` 256 em todos os serviços. |
| Prioridade do worker | É o primeiro a ser sacrificado pelo Linux se faltar memória (`oom_score_adj` 500). |
| Poucas análises ao mesmo tempo | `WORKER_GEO_CONCURRENCY=3` comparações e `SERIES_EPOCH_CONCURRENCY=4` anos por vez. São quase só espera de rede, então custam pouca CPU. Pedidos extras esperam na fila. Em servidor menor, diminua. |
| Limite de uso por pessoa | `MAX_ACTIVE_RUNS_PER_USER=2` e área máxima do lote `MAX_AOI_AREA_HA=5000`. |
| Nomes sem colisão | Containers, redes e volumes com prefixo `sicam-prod`. |
| Registros limitados | No máximo 30 MB de log por serviço. |
| Monitoramento | Etiquetas `kuma.*`: o AutoKuma cria sozinho os monitores de cada container e das URLs da tela e da API no Uptime Kuma. |
| Sem senha de exemplo | Em produção a API se recusa a subir com as senhas de exemplo do repositório público, e o comando do primeiro administrador também. |
| Documentação da API fechada | A rota `/docs` fica desligada em produção. |

## Passo a passo

### 1. No seu computador: construir as imagens ARM

A VPS tem só 2 núcleos, então as imagens são construídas aqui, com emulação de ARM (QEMU), e levadas prontas.

1. Ative a emulação uma vez (precisa de permissão para containers privilegiados; não sobrevive a reinício do computador):
   `docker run --rm --privileged multiarch/qemu-user-static --reset -p yes`
2. Coloque os dois repositórios lado a lado, na branch combinada.
3. Rode `deploy/construir-arm64.sh`. Ele constrói as quatro imagens (banco, API, worker e tela), confere se os módulos nativos carregam em ARM e gera `~/sicam-imagens-arm64.tar.gz`. Sob emulação, demora bastante (a API sozinha levou cerca de 6 minutos).

### 2. Levar à VPS (passo seu)

O script mostra os dois comandos no final: `scp` do arquivo para `/home/ubuntu/documents/docker_compose_files/sicam/` e `docker load` na VPS. Nada vai para o Docker Hub.

### 3. Na VPS: preparar

1. Copie a pasta `deploy/` do repositório para `/home/ubuntu/documents/docker_compose_files/sicam/` (junto com as imagens).
2. No DNS (Cloudflare), crie o registro `A` do domínio do SICAM apontando para o IP da VPS. Com o proxy da Cloudflare ligado, o modo SSL/TLS deve ser Full ou Full (strict).
3. Gere as senhas e chaves, uma única vez:
   `./gerar-segredos.sh https://sicam.seudominio.com.br seu@email.com "Seu Nome"`
   Anote a senha inicial. `.env.prod` e `secrets/s3.json` ficam só no servidor (estão no `.gitignore`).
4. Confira no `.env.prod`: `SICAM_DOMAIN`, `IMAGE_TAG=arm64`, `TRAEFIK_ENTRYPOINT=websecure` e `TRAEFIK_CERTRESOLVER=letsencrypt`.

### 4. Na VPS: subir

1. `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --no-build`
2. Primeiro administrador: `docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm tarefas node dist/seeds/index.js`
3. Malha de municípios de Rondônia: `... run --rm tarefas node dist/scripts/ibgeImport.cli.js --uf=RO`
4. Abra o endereço. O primeiro acesso pode levar alguns segundos enquanto o certificado é emitido (`docker logs traefik_proxy --tail=100`). Entre com o administrador e troque a senha.
5. Cadastre as pessoas que vão testar. Quem cria casos precisa do papel de analista (o administrador não cria casos).
6. Confira: `docker compose -f docker-compose.prod.yml --env-file .env.prod ps` deve mostrar tudo "healthy" ou "running". Cerca de 15 segundos depois, os monitores aparecem no Uptime Kuma (`docker logs autokuma_discovery --tail=50`).

## Dia a dia

- Registros: `docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail 100 worker` (troque `worker` por `api`).
- Consumo: `docker stats --no-stream`.
- Parar sem apagar nada: `... stop`. Subir de novo: `... up -d --no-build`.
- Atualizar: construa as imagens de novo no seu computador, leve à VPS, faça backup e repita o passo 4.1. As migrações do banco rodam sozinhas antes da API subir.
- Backup (banco e arquivos, criptografado), no servidor:
  `BACKUP_PASSPHRASE_FILE=$HOME/segredos/backup.txt BACKUP_DIR=$HOME/sicam-backups POSTGRES_CONTAINER=sicam-prod-postgres S3_CONTAINER=sicam-prod-s3 bash infra/backup/backup.sh`
  Agende no `crontab` e copie os arquivos para fora do servidor. Guarda e restauração: `docs/INSTALACAO_E_ATUALIZACAO.md` (Parte 6).
- Remover tudo (apaga os dados): `... down -v`.

## O que esperar na primeira vez

- **ARM real:** o worker e o Chromium em ARM só foram verificados por emulação. A primeira subida na VPS é o teste real; se a carta falhar, os registros do worker dizem o motivo.
- **Aquecimento do cache:** assim que a análise de uma série termina, o worker baixa as imagens de 2 m do INPE em segundo plano, enquanto a pessoa revisa as marcações. O INPE limita a 3 conexões e cerca de 700 KB/s; os anos de 2020 a 2022 são os pesados, cerca de 2 minutos cada (medido em 23/12/2026). Com as imagens guardadas, o pacote pedido depois sai em menos de 2 minutos. Quem pedir o pacote antes de o aquecimento terminar espera só o que faltar (os dois dividem o mesmo download). Só um aquecimento roda por vez; ele só vale para o foco no lote, o padrão.
- **Primeira série de uma área nova, sem revisão antes do pacote:** continua levando alguns minutos pelo mesmo motivo.
- **Limite de séries por IP:** a criação de série aceita 5 por hora por endereço. Atrás de proxy da Cloudflare, vários testadores podem aparecer como o mesmo endereço e dividir esse limite.
- **Disco:** esse cache cresce com o uso (centenas de MB por dezenas de áreas). Acompanhe com `docker system df`.
- **Modelo de aprendizado de máquina:** não vai nesta primeira implantação. A detecção é só por NDVI, que é o método medido e validado. A biblioteca do modelo só é carregada se ele for ligado.
- Nenhum dado pessoal vai para serviços externos. As consultas externas levam só coordenadas e datas de imagens.
