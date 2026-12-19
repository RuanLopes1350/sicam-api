# Treina a rede neural (U-Net pequena) e compara com as árvores e com o NDVI na VALIDAÇÃO.
# O teste final fica para avaliar_teste_rede.py (uma única leitura).
# Uso: ~/ml-sicam/.venv/bin/python ml/treinar_rede.py [--pasta=~/treino-fase5] [--passos=6000] [--lote=16]
import argparse
import json
import time
from pathlib import Path

import torch

from sicam_ml.avaliacao import choose_threshold, format_comparison, score_model, score_ndvi
from sicam_ml.dados import list_partition
from sicam_ml.rede import CropSampler, SmallUNet, probabilities_for_network, save_network, train_network
from sicam_ml.tensores import read_normalization

# Durante o treino, o limiar é procurado só entre estes (para a avaliação ser rápida); no fim vale a lista completa
QUICK_THRESHOLDS = [0.3, 0.5, 0.7]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--passos", type=int, default=6000)
    parser.add_argument("--lote", type=int, default=16)
    parser.add_argument("--semente", type=int, default=2026)
    parser.add_argument("--avaliar-a-cada", type=int, default=500)
    parser.add_argument("--paciencia", type=int, default=5)
    # Hectares apontados em mata estável por 100 ha de mata: acima disso o limiar não é aceito
    parser.add_argument("--falso-alarme-maximo", type=float, default=1.0)
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    torch.manual_seed(args.semente)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"dispositivo: {device}")
    train_refs, val_refs = list_partition(work_dir, "train"), list_partition(work_dir, "val")
    normalization = read_normalization(work_dir)
    print(f"recortes: treino {len(train_refs)}, validação {len(val_refs)}")

    sampler = CropSampler(work_dir, train_refs, normalization, args.semente)
    model = SmallUNet()
    print(f"parâmetros da rede: {sum(parameter.numel() for parameter in model.parameters())}")

    def evaluate(current: SmallUNet) -> float:
        chips, probabilities = probabilities_for_network(current, work_dir, val_refs, normalization, device)
        threshold = choose_threshold(chips, probabilities, args.falso_alarme_maximo, QUICK_THRESHOLDS)
        result = score_model(chips, probabilities, threshold)
        return result["pooled_iou"] or 0.0

    started = time.time()
    trained = train_network(
        model, sampler, device, args.passos, args.lote, evaluate, args.avaliar_a_cada, args.paciencia,
    )
    print(f"melhor passo: {trained['best_step']} (IoU na validação {trained['best_score']:.4f}); {time.time() - started:.0f} s")

    model.load_state_dict(trained["state_dict"])
    chips, probabilities = probabilities_for_network(model, work_dir, val_refs, normalization, device)
    threshold = choose_threshold(chips, probabilities, args.falso_alarme_maximo)
    network_result = score_model(chips, probabilities, threshold)
    ndvi_result = score_ndvi(chips)
    print(f"limiar escolhido na validação: {threshold}")

    columns = [("Rede", network_result)]
    trees_file = work_dir / "modelo_arvores" / "resultado_validacao.json"
    if trees_file.exists():
        with open(trees_file, encoding="utf-8") as file:
            columns.append(("Árvores", json.load(file)["modelo"]))
    columns.append(("NDVI", ndvi_result))
    print(format_comparison("VALIDAÇÃO", columns))

    output = work_dir / "modelo_rede"
    save_network(output, model.state_dict(), threshold, normalization, {"best_step": trained["best_step"], "seed": args.semente})
    with open(output / "resultado_validacao.json", "w", encoding="utf-8") as file:
        json.dump({"modelo": network_result, "ndvi_ajustado": ndvi_result, "limiar": threshold}, file, indent=2)
    print(f"modelo e resultado gravados em {output}")


if __name__ == "__main__":
    main()
