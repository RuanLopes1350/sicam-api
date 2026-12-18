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
