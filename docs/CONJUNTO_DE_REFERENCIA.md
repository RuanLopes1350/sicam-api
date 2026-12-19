# Como montar o conjunto de referência (Fase 4)

Este roteiro é para quem vai desenhar, à mão, as áreas que servem de "gabarito" para medir o erro do método atual. Depois de montado, um único comando compara o gabarito com o que o sistema detectou e mostra o erro. Com esse número o comando decide se vale a pena treinar um modelo (Fases 5 e 6) ou se o método atual já basta.

## O que é preciso

- De 30 a 50 áreas em Rondônia, com desmatamento conhecido e conferido por uma pessoa que enxerga bem a imagem.
- O QGIS (gratuito) com imagem de satélite de fundo.
- Uma análise do SICAM já feita para cada área (o sistema precisa ter detectado algo para ser comparado).

## Regras importantes

- **Um terço das áreas é "teste final".** Elas só são olhadas no fim, depois de ajustados os limiares. Se você ajustar o método olhando as áreas de teste, a medição perde o valor. Marque cada área como `train` (treino) ou `test` (teste).
- **Sorteie a divisão antes de desenhar**, para não escolher de propósito as áreas fáceis para o teste.
- **Varie os casos:** áreas pequenas e grandes, perto e longe de nuvem, mata densa e cerrado, desmatamento recente e antigo.
- **Dados pessoais não entram.** Os arquivos só têm geometria e ano. Não coloque nome de proprietário, CPF, número de processo ou protocolo. Mantenha a pasta fora do repositório (os repositórios do SICAM são públicos).

## Passo a passo

1. No QGIS, abra a imagem de fundo e a área de interesse da análise.
2. Desenhe o polígono do que é desmatamento de verdade (camada nova do tipo polígono, sistema SIRGAS 2000, EPSG:4674). Desenhe o contorno da área desmatada, não do lote inteiro.
3. Exporte essa camada como GeoJSON (botão direito na camada, Exportar, Salvar feições como, formato GeoJSON, SRC EPSG:4674).
4. Pegue o que o sistema detectou: no pacote técnico (.zip) da carta emitida, os polígonos detectados ficam na pasta `03_vetores`, em arquivos `.geojson`.
5. Crie um arquivo `.json` por área, com este formato (o arquivo precisa ter só um objeto):

```
{
  "id": "area-001",
  "split": "train",
  "referenceYear": 2019,
  "predictedYear": 2019,
  "reference": { "type": "Polygon", "coordinates": [ ... o desenho do passo 3 ... ] },
  "predicted": { "type": "Polygon", "coordinates": [ ... o polígono do passo 4 ... ] }
}
```

   - `split` é `train` ou `test`.
   - `referenceYear` é o ano em que a pessoa que desenhou diz que o desmatamento aconteceu. `predictedYear` é o ano que o sistema apontou. Se algum dos dois não for conhecido, escreva `null` e o acerto do ano não é calculado para essa área.
   - `reference` e `predicted` aceitam `Polygon` ou `MultiPolygon`. Se for só a geometria, copie o campo `geometry` do arquivo GeoJSON, não o arquivo inteiro.
6. Junte todos os arquivos numa pasta, por exemplo `~/referencia-fase4`.

## Medir

```
cd ~/sicam/sicam-api
corepack pnpm accuracy:report --dir=$HOME/referencia-fase4
```

O resultado mostra, separados para treino e teste: IoU médio (quanto o desenho do sistema coincide com o gabarito), precisão (quanto do que o sistema marcou está certo), revocação (quanto do desmatamento real foi achado), erro médio de área e acerto do ano.

## Como ler o resultado e decidir

- Ajuste os limiares de NDVI olhando só o grupo de treino.
- Quando estiver satisfeito, olhe o grupo de teste uma única vez. Esse é o erro verdadeiro do método.
- Se o erro de área e o IoU forem aceitáveis para o uso (decisão do comando e do analista, não do sistema), adie as Fases 5 e 6. Se não forem, o treino do modelo passa a valer o esforço.

Registre no plano o número que apareceu no teste e a decisão tomada.

## Caminho com rótulos públicos (PRODES), sem desenhar à mão

Em 19/12/2026 a Fase 4 foi feita com os polígonos do PRODES (INPE, TerraBrasilis), que são públicos. Os comandos ficam em `src/scripts/phase4/` e gravam tudo em `~/referencia-fase4` (fora do repositório). Em ordem:

1. `corepack pnpm exec tsx src/scripts/phase4/fetchLabels.cli.ts` baixa os polígonos de Rondônia por ano (só geometria, ano, data da imagem e área).
2. `corepack pnpm exec tsx src/scripts/phase4/sample.cli.ts --per-stratum=25 --negatives=34` sorteia a amostra com semente fixa, em quatro faixas de tamanho, e divide treino e teste por células de 5 km. Por padrão usa eventos de 2023 a 2025, porque o catálogo do INPE só tem Sentinel-2 de 2022 em diante em Rondônia (`--years=` muda).
3. `corepack pnpm exec tsx src/scripts/phase4/cacheBands.cli.ts --concurrency=3` escolhe as cenas de antes e depois (INPE primeiro; `--with-aws` inclui a AWS) e guarda as bandas em disco. É retomável.
4. `corepack pnpm exec tsx src/scripts/phase4/review.cli.ts` gera a página de conferência (`conferencia/conferencia.html`) para uma pessoa marcar, em cerca de 40 áreas, se o rótulo confere com o que se vê. A página não mostra o que o método apontou.
5. `corepack pnpm exec tsx src/scripts/phase4/tune.cli.ts` ajusta os limiares só no grupo de treino e grava `melhores_parametros.json`.
6. `corepack pnpm exec tsx src/scripts/phase4/predict.cli.ts --split=test --params=... --also-preset --conferencia=...` lê o grupo de teste uma única vez (a segunda leitura exige `--force`) e grava os casos, também sem as áreas marcadas como errado ou dúvida.
7. `corepack pnpm accuracy:report --dir=~/referencia-fase4/casos_test --year-tolerance=1` mostra a nota.

Cuidados: a data de uma base pública é a da detecção, por isso o acerto do ano aceita um ano de diferença; os controles de mata estável (sem desmatamento conhecido) medem o falso alarme; e o "erro médio de área" explode quando uma referência recortada fica minúscula, então vale olhar o "erro da área total".

## Treino do modelo (Fase 5)

O passo a passo do treino, com SWIR e comparação com o NDVI ajustado, está em `ml/README.md`. O leitor de bandas aceita as bandas B11 e B12 (`withSwir: true`), e o `cacheBands.cli.ts` as guarda com `--swir`.

