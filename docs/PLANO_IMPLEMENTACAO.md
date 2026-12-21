# SICAM: plano de implementação

Versão de 17/12/2026. Iniciativa de policiais, sem orçamento.

> Cópia local. A versão que vale, com o progresso, está em https://claude.ai/artifact/8j9iFznVJoUaPHMynzxdq7

## 1. Objetivo e regras

Gerar, com pouco trabalho manual, uma carta-imagem de análise temporal para apoiar o Batalhão de Polícia Ambiental na avaliação de desmatamento e dano ambiental.

Regras que valem para todas as fases:

1. **Custo zero:** só software livre, dados abertos e máquinas já disponíveis.
2. **Sem GPU em produção:** tudo roda em processador comum.
3. **O sistema propõe, uma pessoa decide:** nenhum polígono vira conclusão sem revisão.
4. **Nada depende de acesso que ainda não temos** (dados da SEDAM, cadastro de autuados, Brasil MAIS).
5. **Dados pessoais ficam locais:** nunca no git, no Colab/Kaggle ou em serviço externo.
6. **Identidade própria:** o layout pode seguir o das cartas de campo, mas sem logotipos ou nome da SEDAM e do MPRO sem autorização.

## 2. Situação atual

Verificado em 17/12/2026, numa cópia do código:

| Item | Resultado |
|---|---|
| API: typecheck e testes unitários | passam (84 testes) |
| Front: typecheck e testes | passam (45 testes) |
| Testes de integração da API | **não executados** (exigem banco, Redis e S3) |
| Sistema rodando de ponta a ponta | **não verificado** neste ambiente (sem Docker) |

### 2.1 O que reaproveitar

| Parte | Onde | Uso no plano |
|---|---|---|
| Casos, execuções, revisão, auditoria, papéis | `sicam-api/src/{service,repository}` | mantido |
| Leitura de COG por recorte e grade UTM de 10 m | `utils/geo/core/{cogBandReader,canonicalGrid}.ts` | base para o modelo |
| Morfologia, área mínima, vetorização | `utils/geo/core/` | aplicados também à saída do modelo |
| Série multitemporal, inclusive volta no tempo até achar mata | `service/seriesService.ts` | base da regra temporal |
| Referência histórica com Landsat | `service/anchorService.ts` | 2008 e 1998 |
| Pranchas com vértices, centroide e quadro de responsável | `utils/geo/cartography/seriesPlates.ts` | base da carta final |
| Croqui de acesso (OpenStreetMap) | `utils/geo/cartography/accessSketch.ts` | mantido |
| Identidade visual configurável | tela `admin/branding` | cabeçalho do Batalhão |
| Importação de GeoJSON e desenho da área | front, `components/cases/` | ampliada |

Não reescrever a arquitetura. Ela passa nos testes; o que falta é função.

### 2.2 Lacunas

| Lacuna | Fase |
|---|---|
| Nome, CPF/CNPJ e município existem no banco e na prancha da série, mas não encontrei rota nem tela para preenchê-los | 1 |
| Uma só geometria (área de interesse): a carta de campo separa **limite do lote** e **dano ambiental** | 1 |
| Não há ponto de referência, nem importação de KML ou shapefile | 1 |
| A prancha da execução simples não traz vértices nem responsável | 1 |
| Vértices além do sexto ficam fora da prancha | 1 |
| Imagem de análise só a 10 m; o alto detalhe vem do Esri Wayback, cujos termos para documento oficial não verifiquei | 2 |
| A API aceita âncora a partir de 1985, mas o front fixa 2008, com textos fixos; só há uma âncora por série | 2 |
| Corte seguido de rebrota pode passar despercebido na comparação entre duas datas | 3 |
| Limiares de NDVI nunca foram medidos contra uma referência | 4 |

## 3. Fases

Tamanho relativo: **P** (pequena), **M** (média), **G** (grande). Cada fase termina com algo utilizável.

### Fase 0: colocar para funcionar (P)

**Situação:** sistema rodando neste WSL e funcionamento já validado pelo autor em testes anteriores. Não é preciso repetir o teste manual; seguir para a fase 1. Os testes de integração continuam sem registro de execução.

- [ ] Instalar o **Docker Engine** dentro do WSL (o Docker Desktop é pago para órgãos de governo).
- [ ] `docker compose up -d` (Postgres, Redis, SeaweedFS), `pnpm db:migrate`, `pnpm db:seed`, `pnpm ibge:import`, `pnpm playwright:install`.
- [ ] Subir API, worker e front.
- [ ] Rodar os testes de integração e registrar as falhas.
- [ ] Escolher um gerenciador de pacotes na API (há `pnpm-lock.yaml` e `package-lock.json`; o `package.json` declara pnpm).
- [ ] Conferir se os repositórios no GitHub são privados e não contêm segredos.

**Pronto quando:** um caso vai da área desenhada ao PDF baixado.

### Fase 1: carta no padrão de campo (M)

**Identificação**
- [x] Aceitar `responsibleName`, `responsibleDocument` e `responsibleMunicipality` em `caseValidation.ts`, `caseService.ts` e `caseRepository.ts`.
- [x] Campos opcionais no formulário. Vazios saem como linhas para preenchimento à mão.
- [x] Validar dígitos de CPF/CNPJ; mascarar na tela para quem não precisa ver; registrar alterações na auditoria.
- [x] Testes e demonstrações só com dados fictícios.

**Geometrias** (migração `0023`)
- [ ] Separar `limite do lote` (opcional), `dano ambiental` (um ou mais) e `ponto de referência`.
- [ ] Importar KML, GeoJSON e shapefile zipado (cobre GPS de campo, CAR e SIGEF).
- [ ] Permitir ajustar os vértices do polígono proposto, guardando o original e o editado.

**Prancha**
- [ ] Partir de `seriesPlates.ts`, com duas páginas: (1) mapa atual, croqui, município, legenda, vértices, centroide, área, identificação e fontes; (2) quadro temporal com 6 datas.
- [ ] Lista completa de vértices em anexo quando passar de 6.
- [ ] Área, vértices e centroide calculados da **mesma** geometria.
- [ ] Bloquear a emissão com campo de modelo não preenchido ou geometria inválida.
- [ ] Cabeçalho com a identidade do Batalhão e a indicação "material de apoio".

**Pronto quando:** as duas cartas de exemplo são reproduzidas (com nomes fictícios) e a diferença de área é explicada. Os vértices reais ficam em arquivo local, fora do git.

### Fase 2: imagens (M)

| Fonte | Período | Resolução | Uso |
|---|---|---|---|
| CBERS-4A fusionada (`CB4A-WPM-PCA-FUSED-1`) | 2023 em diante | 2 m, só colorida | mapa principal e conferência |
| CBERS-4A WPM L4 (`CB4A-WPM-L4-DN-1`) | 2020 em diante | 2 m pancromática, 8 m multiespectral | anos anteriores a 2023 |
| Sentinel-2 | 2016 em diante | 10 m | análise |
| Landsat 5 | 1998 e 2008 | 30 m | referências históricas |

- [ ] Novo provedor CBERS em `stacClient.ts` e `enums.ts`; o domínio `data.inpe.br` já é permitido.
- [ ] O catálogo do CBERS não informa nuvens: mostrar miniaturas para a pessoa escolher.
- [ ] A coleção L4 entrega números digitais, não reflectância: **não** aplicar nela os limiares de NDVI.
- [ ] Citar a fonte em cada quadro (CBERS: CC BY 4.0).
- [ ] Tornar o CBERS o padrão no lugar do Wayback na exportação.
- [ ] Âncoras 1998 e 2008 juntas: trocar `anchorYear` por uma lista; ajustar `SeriesCreateModal.tsx` e os textos da tela da série.
- [ ] Guardar em disco os recortes já baixados, para uso com internet ruim.

**Pronto quando:** uma série mostra 1998, 2008, anos intermediários e o atual, com data e sensor em cada quadro.

**Regra das imagens da carta (decisão de 20/12/2026, ajustada em 21/12):** nenhum ano da série pode ficar de fora, e nenhuma imagem pode ser borrada. Cada ano usa a imagem CBERS-4A de 2 m (2020 em diante). Sem ela (2019 e antes, ou cena com nuvem), usa-se a foto do Esri Wayback da safra mais próxima (a até 150 dias da cena do cálculo), com a fonte e a data da foto escritas no quadro, no rodapé e no resumo.
- A data da foto do Wayback vem dos metadados da safra, nunca da data de publicação. Safra sem data confirmada não é usada; a consulta tem espera de 30 s, é repetida em caso de falha e a data confirmada fica guardada.
- O quadro temporal traz todos os anos da série (passando de uma folha, continua na seguinte). O rodapé lista os anos de cada fonte em trechos, sem afirmar fusão onde ela não houve.
- Se um ano não tiver imagem nítida em nenhuma das duas fontes, a carta **não é emitida** (`ERR_EMISSION_BLOCKED`, a mensagem diz o ano e o motivo) e a busca para nesse ano, sem baixar os demais. Esta regra ainda depende de uma decisão do usuário (ver seção 8).
- A Sentinel-2 de 10 m nunca é mostrada, só entra no cálculo. As áreas calculadas por pixel (âncora de 2008, supressão) nunca passam da área do lote.
- O CBERS-4 de 5 m (PAN5M com MUX) foi testado em 21/12 e descartado: fica visivelmente borrado ao lado do 2 m e do Wayback. Não há par da mesma data em todos os anos (no lote de teste, 2016 não tem).
- Licença do Wayback: o item do ArcGIS diz que a camada não é feita para exportar tiles para uso offline (Esri Master License Agreement). Uso em documento oficial sem autorização confirmada.

### Fase 3: regra temporal (M)

Não usa aprendizado de máquina.

- [ ] Série anual na mesma época seca, a partir de 2016.
- [ ] Pixel que perdeu mata uma vez fica marcado como suprimido, mesmo que volte a ficar verde.
- [ ] Informar o **intervalo em que ocorreu a primeira supressão** e, à parte, a área em rebrota.
- [ ] Ano com nuvem ou fumaça conta como "sem observação", nunca como mata.
- [ ] Testes sintéticos: mata, corte, rebrota, novo corte.

**Pronto quando:** o padrão da carta B (mata em 2019, corte, rebrota, novo corte) é identificado corretamente.

### Fase 4: conjunto de referência e medição (M)

- [ ] 30 a 50 áreas em Rondônia, variando tamanho, época e tipo (corte raso, degradação, rebrota, pasto antigo, água).
- [ ] Polígonos desenhados no QGIS por uma pessoa e conferidos por outra, quando possível.
- [ ] Usar imagem CBERS de 2 m; incluir cartas antigas se os vetores forem obtidos.
- [ ] Separar um terço como **teste final**, que nunca entra em treino nem em ajuste.
- [ ] Script que calcula IoU, precisão, revocação, erro de área em hectares e acerto do ano.
- [ ] Medir o NDVI atual (os dois presets) e a regra da fase 3.

**Ponto de decisão:** se o erro já for aceitável para os policiais, adiar as fases 5 e 6.

### Fase 5: treino do modelo (G)

Pasta separada `sicam-ml/` (Python).

**Modelo:** U-Net com encoder ResNet18 (`segmentation_models_pytorch`), recortes de 256 x 256, 4 bandas do Sentinel-2 (azul, verde, vermelho, infravermelho próximo), saída **mata / não mata / água**. A rebrota vem da regra temporal, não do modelo.

**Dados**
- [ ] Rótulos amplos: coleção anual do MapBiomas (30 m), descartando pixels em que discorda do PRODES.
- [ ] Casos de mudança: MapBiomas Alerta, com datas de antes e depois.
- [ ] Cerca de 10 mil recortes, de anos e regiões variados (algo como 6 GB).
- [ ] Divisão treino/validação **por região geográfica**, não por recorte sorteado.
- [ ] Conferir os termos de uso e a forma de citação de cada base.

**Treino**
- [ ] Um único script retomável, salvando a cada época (o acesso à GPU é pontual).
- [ ] Montar e testar tudo na máquina pessoal com poucos recortes; levar para a GPU só o treino.
- [ ] Na primeira sessão na RTX 2060, medir a velocidade por 5 minutos e recalcular a estimativa abaixo.
- [ ] Registrar versão dos dados, parâmetros e métricas de cada rodada.
- [ ] Exportar para ONNX e conferir se o resultado é igual ao do PyTorch.

**Estimativa de tempo (não medida)**

| Onde | Um treino completo (10 mil recortes, 60 épocas) |
|---|---|
| RTX 2060 6 GB | 1 a 4 horas |
| GPU gratuita do Kaggle ou Colab | ordem parecida, sujeita a cotas e interrupções |
| MX230 2 GB | dezenas de horas; só para testar o código |

Conte com 10 a 15 rodadas até chegar a um bom modelo, ou seja, algo como 15 a 60 horas de GPU. Baixar e preparar os dados deve dar mais trabalho que treinar.

**Pronto quando:** no conjunto de teste, o modelo supera o NDVI no erro de área e no IoU. Meta inicial, a ajustar com os policiais: erro de área abaixo de 10% em polígonos de 5 ha ou mais. Se não superar, não entra.

### Fase 6: integrar o modelo (M)

- [ ] `onnxruntime-node` no worker, processando em blocos com sobreposição.
- [ ] Classificador novo ao lado de `ndviClassifier.ts`, escolhido por preset; o NDVI continua disponível.
- [ ] Gravar nome, versão e SHA-256 do modelo na execução e no manifesto.
- [ ] Máscara de nuvens continua vindo da banda SCL.
- [ ] Destacar onde modelo e NDVI discordam, para revisão.
- [ ] Modelo só para Sentinel-2. Em 1998 e 2008, manter o NDVI conferido com o MapBiomas.
- [ ] Medir tempo e memória numa máquina igual às do Batalhão.

### Fase 7: uso real (M)

- [ ] Uma máquina como servidor (4 núcleos, 8 GB de RAM, SSD); as outras usam o navegador. Validar os 8 GB com o sistema inteiro rodando.
- [ ] Senhas e chaves próprias (trocar as de desenvolvimento), acesso só pela rede local.
- [ ] Backup automático do banco e dos arquivos, com restauração testada.
- [ ] Manual de uma página e treinamento de quem vai usar.
- [ ] Piloto em casos já concluídos, comparando com o trabalho manual (tempo e divergências).
- [ ] Consultar a assessoria jurídica ou o MPRO sobre o que a carta gerada pode instruir.
- [ ] Uma segunda pessoa capaz de instalar e restaurar o sistema.

## 4. Ordem e dependências

`0 → 1 → 2 → 3 → 4 → (decisão) → 5 → 6 → 7`

A fase 7 pode começar em piloto logo após a fase 1, sem esperar o modelo. A preparação de dados da fase 5 pode andar junto com a fase 4.

## 5. Quando houver acesso

| Acesso | Ganho | Até lá |
|---|---|---|
| Vetores de cartas da SEDAM | referência melhor | polígonos desenhados pela equipe |
| Dados de autuados | preenchimento automático | digitação ou campo em branco |
| Brasil MAIS (exige adesão formal e contrapartida) | imagens Planet | CBERS e Sentinel-2 |
| Conjunto SPOT 2008 do Google (Earth Engine, 5 m, feito para o marco de 22/07/2008) | figura nítida da âncora | Landsat e CBERS-2B HRC. O acesso exige um formulário do Google, ainda sem resposta. Alternativa: SPOT World Heritage do CNES |

## 6. Riscos

| Risco | Resposta |
|---|---|
| Projeto depende de uma pessoa | fases pequenas, documentação, segunda pessoa na fase 7 |
| Serviço público de imagens fora do ar ou mudando | recortes guardados em disco, mais de um provedor |
| Modelo não supera o NDVI | ficar com NDVI e regra temporal |
| Acesso à GPU não se repete | Kaggle ou Colab |
| Nuvem e fumaça | escolha de época, máscara e revisão humana |
| Carta questionada | fonte, data, parâmetros, revisão e hash registrados |
| Vazamento de dados pessoais | armazenamento local, papéis de acesso, nada no git |

## 7. Fora deste plano

Detecção de objetos em drone (tratores, toras, balsas) com YOLO ou similar, aplicativo de celular, alertas automáticos e uso fora de Rondônia.

## 8. Estado em 21/12/2026 e próximos passos

**Enviado ao remoto** (branch `feat/identificacao-responsavel`): API `7fc8c1f`, front `ae5c069`. API com 131 arquivos e 1119 testes, front com 57 arquivos e 702 testes, ambos com 100% de cobertura.

**Medido em 20 e 21/12:**
- Análise de uma série de 6 anos em área nova: de 77 s para 48 s com mais comparações em paralelo.
- Pacote com o cache de imagens quente: cerca de 81 s. Com o cache frio, o tempo é do INPE (de 700 a 860 KB/s no total): os anos de 2020 a 2022 levam cerca de 3,5 min cada, porque o arquivo é comprimido em linhas de 57 mil pixels e a linha inteira precisa ser baixada. No lote de teste de 13 ha, de 3 a 11 min.
- Fontes de imagem levantadas: servem CBERS-4A (2 m, 2020 em diante), CBERS-4 (5 m, 2015 em diante, borrado), CBERS-2B HRC (2,7 m só em cinza, 2007 a 2010), Sentinel-2, Landsat, Sentinel-1 e o Wayback (com a reserva de licença). Descartadas: NICFI/Planet (o programa acabou em janeiro de 2025), Google e Bing pela API (proíbem guardar tiles e traçar a partir deles) e Mapbox (sem uso offline).

**Próximos passos, em ordem:**
1. Medir a nuvem só dentro do lote e escolher a cena mais limpa. Hoje a estimativa olha a cena inteira, e a imagem de 2022 do "Teste 2 New" saiu com nuvem sobre o lote.
2. Sessão: fazer o front de desenvolvimento repassar `/api` para a API, para o cookie de renovação funcionar com qualquer endereço. Hoje, acessando por `localhost` com a API em outro IP, o login cai a cada 15 minutos.
3. Tela do caso: o botão principal deve ser "Nova linha do tempo" (série); a comparação T0 e T1 vira botão discreto.
4. Mostrar o andamento do pacote por ano e trocar o "ERR_HTTP_500" de falha de conexão por uma mensagem clara.
5. **Decisão do usuário:** anos sem imagem nítida em nenhuma fonte (2014 a 2017 no lote de teste). Opções: A, começar a linha do tempo no primeiro ano com imagem nítida e deixar os anteriores só nos números (recomendada); B, mostrar a melhor imagem real com aviso na imagem; C, manter o bloqueio.
6. Figura nítida de 2008: conjunto SPOT do Google (formulário pendente) ou SPOT World Heritage do CNES.
7. Licença do Wayback para documento oficial.
8. Conferência do desmate com PRODES, DETER, MapBiomas Alerta e Hansen, sem bloquear a carta (proposta, ainda não decidida).
9. Deploy na VPS: refazer as imagens ARM64 com este código (`deploy/construir-arm64.sh`, cerca de 30 min sob QEMU), transferir, criar o DNS e subir.
10. Abertos de antes: matrícula do analista para testadores externos, console de administração e permissões por perfil no front, taxa de uso por usuário em vez de por IP, e dados pessoais em exemplos de PDF do histórico do repositório (sinalizado, não mexido).
