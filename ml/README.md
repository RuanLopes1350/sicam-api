# Treino do modelo de desmatamento (Fase 5)

Esta pasta tem o código Python que treina e mede o modelo que vai ajudar o NDVI a achar desmatamento. O NDVI sozinho perde mais da metade da área desmatada (resultado da Fase 4), principalmente quando a mata cortada vira pasto verde. O modelo recebe as duas imagens (antes e depois), inclusive o infravermelho de ondas curtas (SWIR), que muda mesmo quando o pasto continua verde.

Nada aqui usa dados pessoais: as imagens são do Sentinel-2 (INPE) e os rótulos são polígonos públicos do PRODES (INPE).

## Regras do código

- Só comentários de linha (`#`); nada de blocos de comentário nem textos longos entre aspas triplas.
- Nomes claros e funções curtas; quem lê não precisa conhecer sintaxe avançada.
- Os números do modelo e os do NDVI são sempre medidos com a mesma régua (`sicam_ml/metricas.py`).

## Ferramentas

Ficam fora do repositório, em `~/ml-sicam` (veja `~/ml-sicam/LEIA-ME.txt`): Python 3.12, PyTorch com CUDA 11.8, LightGBM, scikit-learn, ONNX e pytest. Para usar:

```bash
export PATH="$HOME/.local/bin:$PATH"
~/ml-sicam/.venv/bin/python --version
```

## Passo a passo

Todos os comandos de TypeScript rodam na pasta `sicam-api`; os de Python, também (com o caminho completo do Python acima).

1. **Sortear a amostra** (positivos do PRODES e controles de mata estável, com a mesma divisão treino e teste da Fase 4, por células de 5 km e a mesma semente):

   ```bash
   mkdir -p ~/treino-fase5 && cp -r ~/referencia-fase4/labels ~/treino-fase5/labels
   corepack pnpm exec tsx src/scripts/phase4/sample.cli.ts --dir=$HOME/treino-fase5 --per-stratum=160 --negatives=200
   ```

2. **Baixar as imagens, com o SWIR** (retomável; se parar, rode o mesmo comando; falhas ficam em `cache_falhas.jsonl` e o andamento em `cache.log`). Para deixar rodando sem prender o terminal:

   ```bash
   setsid nohup ./node_modules/.bin/tsx src/scripts/phase4/cacheBands.cli.ts --dir=$HOME/treino-fase5 --swir --concurrency=3 > $HOME/treino-fase5/cache_stdout.log 2>&1 < /dev/null &
   ```

3. **Gerar os rótulos pixel a pixel e a divisão treino, validação e teste**, e a máscara do NDVI ajustado para comparar:

   ```bash
   corepack pnpm exec tsx src/scripts/phase4/exportTraining.cli.ts --dir=$HOME/treino-fase5
   ```

   O rótulo de cada pixel é `1` (desmatamento do ano do recorte), `0` (sem mudança) ou `255` (ignorar). Polígonos do ano anterior e do ano seguinte ficam como `255`, porque a data do PRODES é a da detecção e o evento pode ter caído dentro ou fora do intervalo entre as duas imagens.

4. **Treinar o classificador de árvores e comparar com o NDVI na validação:**

   ```bash
   ~/ml-sicam/.venv/bin/python ml/treinar_arvores.py
   ```

   Grava o modelo em `~/treino-fase5/modelo_arvores`. O limiar de decisão é escolhido na validação, nunca no teste.

5. **Rede neural (U-Net pequena)**, que enxerga a forma e a textura da mancha. Prepara os tensores (formato rápido de ler por pedaços) e treina na GPU; o treino para sozinho se a validação deixar de melhorar:

   ```bash
   ~/ml-sicam/.venv/bin/python ml/preparar_tensores.py
   ~/ml-sicam/.venv/bin/python -u ml/treinar_rede.py
   ```

   O treino lê um recorte por vez do disco. Isso é de propósito: carregar todos os recortes de uma vez ocupa mais de 8 GB e travou a máquina (7,7 GB de RAM) na primeira tentativa.

6. **Teste final, uma única vez para cada modelo**, com o modelo e o limiar já congelados na validação:

   ```bash
   ~/ml-sicam/.venv/bin/python ml/avaliar_teste.py          # árvores
   ~/ml-sicam/.venv/bin/python ml/avaliar_teste_rede.py     # rede neural
   ```

   A segunda leitura exige `--forcar` (e uma justificativa anotada). Depois de ler o teste, não ajuste mais nada olhando para ele: qualquer melhoria nova deve ser decidida na validação.

7. **Diagnóstico antes de baixar mais recortes** (só validação; o teste não é lido). Responde se mais dados ajudariam e de onde vêm os erros:

   ```bash
   ~/ml-sicam/.venv/bin/python -u ml/curva_de_aprendizado_arvores.py   # árvores com 25%, 50%, 75% e 100% dos recortes
   ~/ml-sicam/.venv/bin/python -u ml/curva_de_aprendizado_rede.py      # rede com 25% e 50% (100% já existe)
   ~/ml-sicam/.venv/bin/python -u ml/analisar_erros.py --modelo=rede   # ou --modelo=arvores
   ```

   Os resultados ficam em `~/treino-fase5/resultado_curva_*.txt` e `analise_erros_*.txt`.

8. **Exportar a rede para ONNX** (o formato que roda em CPU dentro do worker, sem Python e sem GPU). Confere que o resultado é o mesmo do PyTorch (diferença máxima de 1e-4) e grava, junto do arquivo, o limiar, a normalização e o SHA-256:

   ```bash
   ~/ml-sicam/.venv/bin/python ml/exportar_onnx.py
   ```

   Para ligar no worker, aponte `DEFORESTATION_MODEL_DIR` (no `.env` da API) para a pasta `~/treino-fase5/modelo_rede`. O worker confere o SHA-256 a cada subida: arquivo trocado ou corrompido derruba a análise, de propósito. Em 19/12/2026, no `onnxruntime-node`, a diferença para o PyTorch foi de 1e-7, e um recorte de 520 x 520 pixels levou cerca de 0,3 s na CPU. O modelo mínimo que os testes do worker usam é gerado por `ml/gerar_modelo_de_teste.py` e fica em `tests/fixtures/modelo-minimo`.

9. **Rodar os testes do código Python:**

   ```bash
   cd ml && ~/ml-sicam/.venv/bin/python -m pytest -q
   ```

## O que cada arquivo faz

- `sicam_ml/dados.py`: lê as bandas e os rótulos guardados em disco e decide quais pixels têm imagem limpa nas duas datas.
- `sicam_ml/atributos.py`: calcula as "pistas" de cada pixel (bandas antes e depois, a diferença, os índices NDVI, NBR, NDMI e de solo exposto, médias na vizinhança e textura).
- `sicam_ml/metricas.py`: IoU, precisão, revocação, erro da área total e falso alarme em mata estável; limpeza das manchas pequenas (área mínima de 0,25 ha, como no NDVI).
- `sicam_ml/avaliacao.py`: o que é comum aos modelos (máscara a partir da probabilidade, escolha do limiar na validação, tabela de comparação com o NDVI).
- `sicam_ml/arvores.py`: treino do classificador de árvores (LightGBM).
- `sicam_ml/tensores.py`: prepara os recortes para a rede (arquivos `.npy`, normalização só com o treino).
- `sicam_ml/rede.py`: a U-Net pequena, o sorteio de pedaços de 128 x 128 pixels e o laço de treino.
- `sicam_ml/diagnostico.py`: sorteio de frações dos recortes, intervalo de confiança do IoU, medida por mancha (e não por pixel), mudança espectral comparada à mata estável e classificação dos falsos alarmes.
- `treinar_arvores.py`, `treinar_rede.py`, `preparar_tensores.py`, `avaliar_teste.py` e `avaliar_teste_rede.py`: os comandos que você roda.
- `curva_de_aprendizado_arvores.py`, `curva_de_aprendizado_rede.py` e `analisar_erros.py`: o diagnóstico do passo 7.
- `sicam_ml/exportacao.py`, `exportar_onnx.py` e `gerar_modelo_de_teste.py`: a exportação para ONNX do passo 8.

## Como ler os números

A régua é a mesma para o modelo e para o NDVI ajustado da Fase 4, mas não é idêntica à da Fase 4: lá a referência era só o polígono sorteado, e aqui é o desmatamento do mesmo ano que aparecer no recorte, com os anos vizinhos ignorados. Compare sempre as duas colunas da mesma tabela, e não com os números antigos.

Limites que valem para qualquer resultado:

- O PRODES só mapeia áreas de 6,25 ha ou mais. Clareiras menores dentro do recorte contam como "sem mudança" e podem puxar a precisão para baixo sem o modelo estar errado.
- Dos rótulos que foram conferidos à mão na Fase 4, cerca de 1 em cada 5 ficou em dúvida.
- Os eventos são de 2023 a 2025 (o catálogo do INPE só tem Sentinel-2 de 2022 em diante em Rondônia).
- O modelo só entra no sistema se superar com folga o NDVI ajustado no teste final.

## Resultado de 19/12/2026 (teste final, 240 recortes com desmatamento e 70 de mata estável)

| | Rede | Árvores | NDVI ajustado |
|---|---|---|---|
| IoU com os pixels juntos | 32,0% | 28,5% | 10,3% |
| Revocação | 41,0% | 40,7% | 11,9% |
| Precisão | 59,3% | 48,7% | 44,2% |
| Erro da área total | -30,9% | -16,4% | -73,1% |
| Falso alarme em mata (ha por 100 ha) | 0,46 | 0,46 | 0,06 |

Os dois modelos triplicam o IoU do NDVI e quase quadruplicam a revocação. A rede ganha das árvores só por pouco, e a validação (151 recortes) oscila bastante de uma avaliação para outra (IoU entre 29% e 40%). Os dois modelos têm mais falso alarme em mata estável que o NDVI, e ambos ainda perdem mais da metade da área desmatada no teste.
