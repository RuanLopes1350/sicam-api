# Gera o modelo MÍNIMO usado nos testes do worker (tests/fixtures/modelo-minimo): sem treino, com a conta escrita à mão,
# para o teste em TypeScript conferir o resultado número a número. Não serve para analisar imagem de verdade.
#   probabilidade = sigmoide(-40 * queda do infravermelho próximo - 5)
# Sem mudança dá cerca de 0,7%; uma queda de 0,3 no infravermelho próximo dá cerca de 99,9%.
# Uso: ~/ml-sicam/.venv/bin/python ml/gerar_modelo_de_teste.py [--saida=tests/fixtures/modelo-minimo]
import argparse
import json
from pathlib import Path

import torch
import torch.nn as nn

from sicam_ml.dados import BAND_NAMES
from sicam_ml.exportacao import ProbabilityNetwork, export_onnx, sha256_of_file
from sicam_ml.tensores import NETWORK_CHANNELS

# Posição do canal "diferença do infravermelho próximo" (6 bandas de T0, 6 de T1, depois as 6 diferenças)
NIR_DIFFERENCE_CHANNEL = 12 + BAND_NAMES.index("nir")
NIR_WEIGHT = -40.0
BIAS = -5.0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--saida", default=str(Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "modelo-minimo"))
    args = parser.parse_args()
    output = Path(args.saida)
    output.mkdir(parents=True, exist_ok=True)

    network = nn.Conv2d(NETWORK_CHANNELS, 1, kernel_size=1)
    with torch.no_grad():
        network.weight.zero_()
        network.weight[0, NIR_DIFFERENCE_CHANNEL, 0, 0] = NIR_WEIGHT
        network.bias.fill_(BIAS)

    onnx_path = output / "modelo_rede.onnx"
    export_onnx(network, onnx_path, NETWORK_CHANNELS)
    meta = {
        "sha256": sha256_of_file(onnx_path),
        "limiar": 0.5,
        "canais_de_entrada": NETWORK_CHANNELS,
        # Média zero e desvio 1: a entrada fica igual à reflectância, e a conta do teste fica simples
        "normalizacao": {"mean": [0.0] * 18, "std": [1.0] * 18},
    }
    with open(output / "modelo_rede_meta.json", "w", encoding="utf-8") as file:
        json.dump(meta, file, indent=2)
    print(f"modelo de teste em {output} ({onnx_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
