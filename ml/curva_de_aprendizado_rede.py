# Curva de aprendizado da rede neural: treina do zero com 25% e com 50% dos recortes de treino, com as mesmas
# configurações do treino completo, e mede na VALIDAÇÃO. O ponto de 100% vem do treino já feito (modelo_rede).
# O grupo de teste não é usado aqui.
# Uso: ~/ml-sicam/.venv/bin/python -u ml/curva_de_aprendizado_rede.py [--pasta=~/treino-fase5]
import argparse
import json
import time
from pathlib import Path

import torch

from sicam_ml.avaliacao import choose_threshold, score_model
from sicam_ml.dados import list_partition
from sicam_ml.diagnostico import subset_refs
from sicam_ml.rede import CropSampler, SmallUNet, probabilities_for_network, train_network
from sicam_ml.tensores import read_normalization

FRACTIONS = [0.25, 0.5]
QUICK_THRESHOLDS = [0.3, 0.5, 0.7]
MAX_FALSE_ALARM = 1.0
STEPS, BATCH, SEED = 6000, 16, 2026


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    train_refs, val_refs = list_partition(work_dir, "train"), list_partition(work_dir, "val")
    normalization = read_normalization(work_dir)
    rows = []

    for fraction in FRACTIONS:
        torch.manual_seed(SEED)
        refs = subset_refs(train_refs, fraction, 1)
        positives = sum(1 for _, kind in refs if kind == "positive")
        log(f"fração {fraction}: {len(refs)} recortes ({positives} com desmatamento)")
        sampler = CropSampler(work_dir, refs, normalization, SEED)
        model = SmallUNet()

        def evaluate(current: SmallUNet) -> float:
            chips, probabilities = probabilities_for_network(current, work_dir, val_refs, normalization, device)
            threshold = choose_threshold(chips, probabilities, MAX_FALSE_ALARM, QUICK_THRESHOLDS)
            return score_model(chips, probabilities, threshold)["pooled_iou"] or 0.0

        started = time.time()
        trained = train_network(model, sampler, device, STEPS, BATCH, evaluate, 500, 5, log=lambda text: None)
        model.load_state_dict(trained["state_dict"])
        chips, probabilities = probabilities_for_network(model, work_dir, val_refs, normalization, device)
        threshold = choose_threshold(chips, probabilities, MAX_FALSE_ALARM)
        result = score_model(chips, probabilities, threshold)
        row = {"fraction": fraction, "chips": len(refs), "positives": positives, "best_step": trained["best_step"], "threshold": threshold}
        row.update({key: result[key] for key in ["pooled_iou", "precision", "recall", "false_alarm_ha_per_100ha"]})
        rows.append(row)
        log(f"fração {fraction}: passo {trained['best_step']}, limiar {threshold}, IoU {100 * row['pooled_iou']:.1f}%, revocação {100 * row['recall']:.1f}%, precisão {100 * row['precision']:.1f}%, falso alarme {row['false_alarm_ha_per_100ha']:.2f} ({time.time() - started:.0f} s)")

    with open(work_dir / "modelo_rede" / "resultado_validacao.json", encoding="utf-8") as file:
        full = json.load(file)["modelo"]
    lines = ["Curva de aprendizado da rede (VALIDAÇÃO, 151 recortes)", f"{'fração':>7s} {'recortes':>9s} {'IoU':>7s} {'revocação':>10s} {'precisão':>9s} {'falso alarme':>13s}"]
    for row in rows:
        lines.append(f"{row['fraction']:>7.2f} {row['chips']:>9d} {100 * row['pooled_iou']:>6.1f}% {100 * row['recall']:>9.1f}% {100 * row['precision']:>8.1f}% {row['false_alarm_ha_per_100ha']:>13.2f}")
    lines.append(f"{1.0:>7.2f} {354:>9d} {100 * full['pooled_iou']:>6.1f}% {100 * full['recall']:>9.1f}% {100 * full['precision']:>8.1f}% {full['false_alarm_ha_per_100ha']:>13.2f}")
    report = "\n".join(lines)
    print(report)
    with open(work_dir / "resultado_curva_rede.txt", "w", encoding="utf-8") as file:
        file.write(report + "\n")


if __name__ == "__main__":
    main()
