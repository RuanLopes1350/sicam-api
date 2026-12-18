# SICAM: instalação, atualização e backup numa máquina do Batalhão

Este roteiro é para quem vai instalar o SICAM num computador Windows, sem pagar nada. Siga na ordem. Cada passo diz o que digitar e o que deve aparecer na tela. Se algo for diferente do esperado, pare e anote a mensagem de erro antes de continuar.

Máquina recomendada: 4 núcleos, 8 GB de memória, disco SSD com pelo menos 60 GB livres. Placa de vídeo não é necessária.

Todos os comandos abaixo, exceto os da Parte 1, são digitados no terminal do Ubuntu (WSL). Os repositórios são públicos, mas as senhas e chaves desta máquina nunca vão para o GitHub.

## Parte 1: preparar o Windows (uma vez só)

1. Abra o PowerShell como administrador e digite `wsl --install -d Ubuntu`. Reinicie o computador quando pedido e crie o usuário e a senha do Ubuntu.
2. Abra o Ubuntu pelo menu Iniciar. Digite `sudo apt update` e depois `sudo apt install -y ca-certificates curl git gnupg`.
3. Instale o Docker Engine dentro do Ubuntu, seguindo a página oficial "Install Docker Engine on Ubuntu" (docs.docker.com/engine/install/ubuntu), método "apt repository". O Docker Desktop não é necessário e tem restrições de licença para organizações grandes.
4. Permita usar o Docker sem sudo: `sudo usermod -aG docker $USER`. Feche e abra o Ubuntu de novo.
5. Teste com `docker run --rm hello-world`. Deve aparecer "Hello from Docker!".
6. Instale o Node.js 24 e o pnpm: `curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource.sh`, depois `sudo bash nodesource.sh`, depois `sudo apt install -y nodejs` e por fim `sudo corepack enable`.

## Parte 2: baixar o sistema

1. `mkdir -p ~/sicam && cd ~/sicam`
2. `git clone https://github.com/<organização>/sicam-api.git` e `git clone https://github.com/<organização>/sicam-front.git` (use o endereço real dos repositórios).
3. Anote a versão instalada: `cd sicam-api && git rev-parse --short HEAD`. Você vai precisar dela para voltar atrás numa atualização.

## Parte 3: senhas e chaves próprias

Nada de senha de exemplo em produção. Gere valores novos e guarde-os num cofre de senhas da equipe.

1. Dentro de `sicam-api`: `cp .env.example .env`.
2. Gere as chaves de assinatura do login (JWT). O comando está na Etapa 1 do arquivo `docs/GUIA_TECNICO_PASSO_A_PASSO.md`. Cole as duas linhas geradas no `.env`.
3. Troque no `.env`: `NODE_ENV=production`, `COOKIE_SECURE=false` (continua falso enquanto o acesso for por http na rede local) e `FRONTEND_ORIGIN=http://<IP-da-máquina>:5173`.
4. Crie senhas novas (24 caracteres ou mais) para o banco: `openssl rand -base64 24` gera uma. Defina no `.env` `POSTGRES_SUPERUSER_PASSWORD`, `APP_MIGRATOR_PASSWORD` e `APP_RUNTIME_PASSWORD`.
5. No `.env`, ajuste também `DATABASE_URL` e `DATABASE_MIGRATOR_URL` com essas senhas novas (o endereço continua `localhost:5432`), porque os comandos de importação da Parte 4 rodam direto no Ubuntu.
6. Chaves do armazenamento de arquivos: `cp infra/seaweedfs/s3.json infra/seaweedfs/s3.local.json`, edite `accessKey` e `secretKey` com valores novos e coloque os mesmos no `.env` (`S3_ACCESS_KEY_ID` e `S3_SECRET_ACCESS_KEY`) junto com `S3_CONFIG_FILE=./infra/seaweedfs/s3.local.json`. O arquivo `s3.local.json` já está no `.gitignore`.
7. Proteja o `.env`: `chmod 600 .env`.

## Parte 4: subir tudo

1. Dentro de `sicam-api`: `docker compose --profile full up -d --build`. A primeira vez demora, pois baixa e compila as imagens.
2. Troque as senhas padrão dos papéis do banco, que o script de criação ainda usa na primeira vez. Digite, trocando os valores pelos do seu `.env`:
   `docker exec sicam-postgres psql -U postgres -c "ALTER ROLE app_migrator PASSWORD 'SENHA_DO_MIGRATOR'"` e
   `docker exec sicam-postgres psql -U postgres -c "ALTER ROLE app_runtime PASSWORD 'SENHA_DO_RUNTIME'"`.
3. Instale as dependências de comando (`corepack pnpm install`) e importe a malha do IBGE e o primeiro administrador, conforme as etapas 3 e 4 do `docs/GUIA_TECNICO_PASSO_A_PASSO.md` (`corepack pnpm db:seed` e `corepack pnpm ibge:import --uf=RO`).
4. Importe as bases legais (embargos e outras): `corepack pnpm legal:sync`.
5. Suba a tela: `cd ../sicam-front`, `cp .env.example .env`, ajuste `NEXT_PUBLIC_API_BASE_URL=http://<IP-da-máquina>:3333` e rode `docker compose up -d --build`.
6. Teste: abra `http://<IP-da-máquina>:5173` num navegador de outro computador da mesma rede. Deve aparecer a tela de login. Entre com o administrador criado no passo 3.

## Parte 5: acesso só pela rede local

- O banco, o Redis e o armazenamento de arquivos escutam apenas em 127.0.0.1 (configurado no `docker-compose.yml`): não aparecem na rede.
- Só duas portas devem ficar abertas para a rede do Batalhão: 5173 (tela) e 3333 (API).
- No Windows, abra o Firewall do Windows com Segurança Avançada e crie uma regra de entrada permitindo as portas 5173 e 3333 somente para a rede privada. Não encaminhe essas portas no roteador.
- O WSL pode mudar de endereço interno quando o Windows reinicia. Se a tela deixar de abrir pela rede depois de reiniciar, peça apoio de TI para fixar o encaminhamento de portas do WSL ou use o modo de rede "mirrored" do WSL (arquivo `.wslconfig` com `networkingMode=mirrored`).

## Parte 6: backup automático e restauração

O backup junta o banco de dados e todos os arquivos guardados (PDFs, pacotes, rasters) num único arquivo criptografado com AES-256.

1. Crie um arquivo com a senha do backup, fora da pasta do projeto: `mkdir -p ~/segredos && openssl rand -base64 32 > ~/segredos/backup.txt && chmod 600 ~/segredos/backup.txt`. Guarde uma cópia dessa senha no cofre da equipe. Sem ela, o backup não abre.
2. Teste o backup na mão: `cd ~/sicam/sicam-api && BACKUP_PASSPHRASE_FILE=$HOME/segredos/backup.txt BACKUP_DIR=$HOME/sicam-backups bash infra/backup/backup.sh`. Ao final aparece o caminho do arquivo `sicam-AAAAMMDD-HHMMSS.tar.gpg`.
3. Agende todo dia às 2h: digite `crontab -e` e acrescente a linha
   `0 2 * * * cd $HOME/sicam/sicam-api && BACKUP_PASSPHRASE_FILE=$HOME/segredos/backup.txt BACKUP_DIR=$HOME/sicam-backups bash infra/backup/backup.sh >> $HOME/sicam-backups/backup.log 2>&1`
   Por padrão ficam guardados os 14 backups mais recentes. Para o cron rodar no WSL, o Ubuntu precisa estar aberto ou ter o serviço cron ativo (`sudo service cron start`).
4. Copie os arquivos `.tar.gpg` para um disco externo ou outra máquina da rede toda semana. Backup que mora só no mesmo computador não protege contra defeito do disco.
5. Teste a restauração pelo menos uma vez por mês, num banco novo que não afeta o sistema em uso: `BACKUP_PASSPHRASE_FILE=$HOME/segredos/backup.txt bash infra/backup/restore.sh $HOME/sicam-backups/sicam-AAAAMMDD-HHMMSS.tar.gpg`. No final o script mostra a contagem de linhas de algumas tabelas. Compare com o sistema em uso: devem ser iguais, exceto o que foi feito depois do backup. Depois apague o banco de teste: `docker exec sicam-postgres dropdb -U postgres sicam_restauracao_teste` e a pasta `restauracao_arquivos`.

### Cuidados com os dados dos backups (proposta para o comando decidir)

O backup contém dados pessoais (nome e CPF de quem assina as cartas). Enquanto o comando do Batalhão e o jurídico não decidirem, siga esta proposta:

- **Quem acessa:** só o administrador do sistema e um substituto indicado por escrito. A senha do backup fica no cofre da equipe, nunca em e-mail ou mensagem.
- **Onde fica:** só no servidor, no disco externo da equipe e na outra máquina da rede. Nunca em serviço de nuvem pessoal, nem no GitHub.
- **Por quanto tempo:** os 14 mais recentes ficam no servidor (padrão do script). Na cópia externa, guarde no máximo 90 dias. Ajuste esse prazo quando o jurídico responder.
- **Como apagar:** apague o arquivo `.tar.gpg` e, se existir, a pasta `restauracao_arquivos`. A mesma senha vale para todos os backups, então a criptografia protege o arquivo mas não substitui apagá-lo. Antes de entregar ou descartar um disco, apague os arquivos com `shred -u arquivo`.
- **Quando houver dúvida ou perda:** se um disco com backup for perdido ou roubado, troque a senha do backup (passo 1 acima), avise o comando e registre a ocorrência.

### Voltar a usar um backup (desastre)

1. Restaure para um banco novo: `restore.sh <arquivo> sicam_novo ./restauracao_arquivos`.
2. Pare a API e o worker: `docker compose stop api worker`.
3. Troque os bancos de lugar (reversível): `docker exec sicam-postgres psql -U postgres -c "ALTER DATABASE sicam RENAME TO sicam_antigo"` e depois `... "ALTER DATABASE sicam_novo RENAME TO sicam"`.
4. Pare o armazenamento (`docker compose stop s3`), copie o conteúdo de `restauracao_arquivos` para dentro do volume (`docker cp ./restauracao_arquivos/. sicam-s3:/data/`) e suba de novo (`docker compose start s3 api worker`).
5. Entre no sistema e abra um caso antigo e um PDF emitido para conferir. Use a tela "Verificar Integridade" com um PDF emitido antes do backup.
6. Só apague o `sicam_antigo` depois de alguns dias de uso normal.

## Parte 7: atualizar o sistema

Faça sempre um backup antes (Parte 6, passo 2).

1. `cd ~/sicam/sicam-api && git pull` e `cd ../sicam-front && git pull`.
2. Rebuild da API: `cd ../sicam-api && docker compose --profile full up -d --build`. O serviço `migrator` aplica as migrações do banco sozinho antes da API subir.
3. Rebuild da tela: `cd ../sicam-front && docker compose up -d --build`.
4. Confira: `curl http://localhost:3333/api/v1/health/ready` deve responder com tudo pronto, e a tela de login deve abrir.
5. Teste rápido de uso: abra um caso existente e confira se as execuções antigas aparecem.

### Voltar à versão anterior

1. Nas duas pastas: `git checkout <versão anotada na Parte 2>`.
2. Refaça o passo 2 e o passo 3 da atualização.
3. Se a atualização aplicou migrações novas no banco, a versão antiga pode não entender o banco novo. Nesse caso, restaure o backup feito antes da atualização (seção "Voltar a usar um backup").

## Se algo der errado

- `docker compose ps` mostra o estado de cada serviço. Todos devem estar "healthy" ou "running".
- `docker compose logs --tail 100 api` mostra os últimos registros da API. Troque `api` por `worker` para ver o processamento das análises e das cartas.
- Mensagem sobre Chromium ausente no worker: a imagem do worker já inclui o navegador; refaça o build com `docker compose --profile full build --no-cache worker`.
- Disco cheio: apague backups antigos de `~/sicam-backups` e rode `docker system prune` (isso apaga apenas imagens e caches sem uso, nunca os volumes do SICAM).
