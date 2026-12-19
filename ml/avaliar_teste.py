# Avaliação FINAL no grupo de teste. Só pode ser lida uma vez, depois de congelar o modelo e o limiar:
# a segunda leitura exige --forcar (e anote por quê).
# Uso: ~/ml-sicam/.venv/bin/python ml/avaliar_teste.py [--pasta=~/treino-fase5] [--forcar]
import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from sicam_ml.arvores import load_model, probabilities_for
from sicam_ml.avaliacao import format_comparison, score_model, score_ndvi
from sicam_ml.dados import list_partition


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--forcar", action="store_true")
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    marker = work_dir / "teste_arvores_ja_visto.json"
    if marker.exists() and not args.forcar:
        print("O grupo de teste já foi lido para este modelo. Só leia de novo com --forcar (e anote por quê).")
        sys.exit(3)

    model, threshold = load_model(work_dir / "modelo_arvores")
    test_chips, probabilities = probabilities_for(model, work_dir, list_partition(work_dir, "test"))
    model_result = score_model(test_chips, probabilities, threshold)
    ndvi_result = score_ndvi(test_chips)
    print(format_comparison("TESTE FINAL", [("Árvores", model_result), ("NDVI", ndvi_result)]))

    with open(marker, "w", encoding="utf-8") as file:
        json.dump({"lido_em": datetime.now(timezone.utc).isoformat(), "limiar": threshold, "modelo": model_result, "ndvi_ajustado": ndvi_result}, file, indent=2)


if __name__ == "__main__":
    main()
