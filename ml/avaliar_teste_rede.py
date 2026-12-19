# Avaliação FINAL da rede neural no grupo de teste. Só pode ser lida uma vez, depois de congelar a rede e o limiar:
# a segunda leitura exige --forcar (e anote por quê).
# Uso: ~/ml-sicam/.venv/bin/python ml/avaliar_teste_rede.py [--pasta=~/treino-fase5] [--forcar]
import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import torch

from sicam_ml.avaliacao import format_comparison, score_model, score_ndvi
from sicam_ml.dados import list_partition
from sicam_ml.rede import load_network, probabilities_for_network


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--forcar", action="store_true")
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    marker = work_dir / "teste_rede_ja_visto.json"
    if marker.exists() and not args.forcar:
        print("O grupo de teste já foi lido para esta rede. Só leia de novo com --forcar (e anote por quê).")
        sys.exit(3)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    model, threshold, normalization = load_network(work_dir / "modelo_rede", device)
    chips, probabilities = probabilities_for_network(model, work_dir, list_partition(work_dir, "test"), normalization, device)
    network_result = score_model(chips, probabilities, threshold)
    ndvi_result = score_ndvi(chips)

    columns = [("Rede", network_result)]
    trees_marker = work_dir / "teste_arvores_ja_visto.json"
    if trees_marker.exists():
        with open(trees_marker, encoding="utf-8") as file:
            columns.append(("Árvores", json.load(file)["modelo"]))
    columns.append(("NDVI", ndvi_result))
    print(format_comparison("TESTE FINAL", columns))

    with open(marker, "w", encoding="utf-8") as file:
        json.dump({"lido_em": datetime.now(timezone.utc).isoformat(), "limiar": threshold, "modelo": network_result, "ndvi_ajustado": ndvi_result}, file, indent=2)


if __name__ == "__main__":
    main()
