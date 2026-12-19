# Treina o classificador de árvores e compara com o NDVI na VALIDAÇÃO (o teste final fica para avaliar_teste.py).
# Uso: ~/ml-sicam/.venv/bin/python ml/treinar_arvores.py [--pasta=~/treino-fase5] [--semente=2026]
import argparse
import json
import time
from pathlib import Path

from sicam_ml.arvores import probabilities_for, save_model, train_model
from sicam_ml.avaliacao import choose_threshold, format_comparison, score_model, score_ndvi
from sicam_ml.dados import list_partition


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--semente", type=int, default=2026)
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    started = time.time()
    train_refs = list_partition(work_dir, "train")
    val_refs = list_partition(work_dir, "val")
    print(f"recortes: treino {len(train_refs)}, validação {len(val_refs)}")

    model = train_model(work_dir, train_refs, val_refs, args.semente)
    print(f"árvores usadas: {model.best_iteration} ({time.time() - started:.0f} s no total)")

    val_chips, val_probabilities = probabilities_for(model, work_dir, val_refs)
    threshold = choose_threshold(val_chips, val_probabilities)
    model_result = score_model(val_chips, val_probabilities, threshold)
    ndvi_result = score_ndvi(val_chips)
    print(f"limiar escolhido na validação: {threshold}")
    print(format_comparison("VALIDAÇÃO", [("Árvores", model_result), ("NDVI", ndvi_result)]))

    output = work_dir / "modelo_arvores"
    save_model(output, model, threshold)
    with open(output / "resultado_validacao.json", "w", encoding="utf-8") as file:
        json.dump({"modelo": model_result, "ndvi_ajustado": ndvi_result, "limiar": threshold}, file, indent=2)
    print(f"modelo e resultado gravados em {output}")


if __name__ == "__main__":
    main()
