# SICAM numa VPS compartilhada com outros projetos

Este roteiro põe o SICAM num servidor Linux que já hospeda outros sistemas em produção, sem atrapalhá-los. Tudo roda em Docker, isolado, com teto de memória e de CPU, e nenhuma porta do SICAM fica aberta para a internet: o proxy que você já usa (nginx, Caddy, Traefik) encaminha o tráfego.

Os arquivos ficam na pasta `deploy/` do `sicam-api`. O compose `deploy/docker-compose.prod.yml` foi testado de ponta a ponta: subida limpa, primeiro administrador, importação do IBGE, uma série de 3 anos e a geração do pacote com PDF, PNGs e zip, mais o backup.

## Medidas feitas no teste

| Etapa | Resultado |
|---|---|
| Análise de uma série de 3 anos (9 ha) | cerca de 1,5 minuto, worker abaixo de 260 MB |
| Pacote da série (cache frio, baixando do INPE) | 153 s, worker com pico de 1 GB, Node com pico de 572 MB |
| Parado, sem ninguém usando | worker 700 MB (o Chromium fica aberto), API 136 MB, banco 100 MB, tela 87 MB, arquivos 343 MB, Redis 6 MB |
| Espaço em disco | imagens Docker cerca de 6 GB (a do worker tem 3 GB por causa do Chromium), mais os dados |

## O que protege os outros projetos do servidor

| Cuidado | Como |
|---|---|
| Nenhuma porta pública | API e tela escutam só em `127.0.0.1`. Banco, Redis e arquivos não têm porta no servidor. |
| Teto de memória e CPU | Cada serviço tem limite. Passou do teto, só o container dele reinicia. Ajuste no `.env.prod`. |
| Prioridade do worker | O worker (o que mais gasta) é o primeiro a ser sacrificado pelo Linux se faltar memória (`oom_score_adj`). |
| Uma análise por vez | `WORKER_GEO_CONCURRENCY=1`. Pedidos extras esperam na fila em vez de disputar memória. |
| Limite de uso por pessoa | `MAX_ACTIVE_RUNS_PER_USER=2` e área máxima do lote `MAX_AOI_AREA_HA=5000`. |
| Nomes sem colisão | Containers, rede e volumes com prefixo `sicam-prod`. Nenhum nome comum como `postgres` ou `redis`. |
| Registros limitados | No máximo 30 MB de log por serviço. |
| Sem senha de exemplo | Em produção a API se recusa a subir com as senhas de exemplo do repositório público. O comando do primeiro administrador também. |
| Documentação da API fechada | A rota `/docs` fica desligada em produção. |

## Requisitos

- Linux com Docker e Docker Compose v2.
- Mínimo para poucos testadores: 2 vCPU, 4 GB de memória, 40 GB de disco. Com 4 GB, no `.env.prod` use `WORKER_MEM_LIMIT=2g` e `POSTGRES_MEM_LIMIT=768m`.
- Recomendado: 4 vCPU, 8 GB de memória.
- Um endereço (por exemplo `sicam.seudominio.com.br`) apontando para o servidor, com HTTPS. O login usa cookie seguro e só funciona em HTTPS.
- Saída para a internet: o SICAM baixa imagens do INPE, do catálogo da AWS e do ArcGIS Wayback, e a malha do IBGE.

## Passo a passo

1. Baixe os dois repositórios lado a lado:
   `mkdir -p ~/sicam && cd ~/sicam` e `git clone` do `sicam-api` e do `sicam-front` (use a branch combinada).
2. Gere as senhas e chaves, uma única vez:
   `cd sicam-api/deploy && ./gerar-segredos.sh https://sicam.seudominio.com.br seu@email.com "Seu Nome"`
   Anote a senha inicial que aparecer. Os arquivos `.env.prod` e `secrets/s3.json` ficam só no servidor (estão no `.gitignore`).
3. Se as portas 13333 ou 15173 já estiverem em uso, troque `API_HOST_PORT` e `WEB_HOST_PORT` no `.env.prod`.
4. Suba tudo: `docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --build`. A primeira vez demora (compila as imagens).
5. Crie o primeiro administrador:
   `docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm tarefas node dist/seeds/index.js`
6. Importe a malha de municípios (Rondônia): `... run --rm tarefas node dist/scripts/ibgeImport.cli.js --uf=RO`
7. Configure o proxy com um dos exemplos em `deploy/proxy/` (`nginx.sicam.conf.example` ou `Caddyfile.example`). As duas regras são: `/api/` vai para `127.0.0.1:13333` (sem armazenar a resposta em buffer, por causa do acompanhamento em tempo real) e o resto vai para `127.0.0.1:15173`.
8. Abra o endereço, entre com o administrador e troque a senha. Cadastre as pessoas que vão testar. Quem cria casos precisa do papel de analista (o administrador não cria casos).
9. Teste: `docker compose -f docker-compose.prod.yml --env-file .env.prod ps` deve mostrar tudo "healthy" ou "running".

## Dia a dia

- Ver o que está acontecendo: `docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail 100 worker` (troque `worker` por `api`).
- Consumo: `docker stats --no-stream` mostra memória e CPU de cada container.
- Parar sem apagar nada: `... stop`. Subir de novo: `... up -d`.
- Atualizar: faça backup, `git pull` nos dois repositórios e repita o comando do passo 4. As migrações do banco rodam sozinhas antes da API subir.
- Backup (banco e arquivos, criptografado), com os nomes dos containers de produção:
  `BACKUP_PASSPHRASE_FILE=$HOME/segredos/backup.txt BACKUP_DIR=$HOME/sicam-backups POSTGRES_CONTAINER=sicam-prod-postgres S3_CONTAINER=sicam-prod-s3 bash infra/backup/backup.sh`
  Agende no `crontab` e copie os arquivos para fora do servidor. Os detalhes de guarda e restauração estão em `docs/INSTALACAO_E_ATUALIZACAO.md` (Parte 6).
- Remover tudo (apaga os dados): `... down -v`.

## O que esperar na primeira vez

- A primeira série de uma área nova é lenta (alguns minutos), porque baixa as imagens de 2 m do INPE, que limita a 3 conexões e cerca de 700 KB/s no total. A segunda geração da mesma área é bem mais rápida, pois o recorte fica guardado.
- Esse cache cresce com o uso (centenas de MB por dezenas de áreas). Acompanhe o disco com `docker system df`.
- O modelo de aprendizado de máquina não vai nesta primeira implantação: a detecção é só por NDVI, que é o método medido e validado.
- Nenhum dado pessoal vai para serviços externos. As consultas externas levam só coordenadas e datas de imagens.
