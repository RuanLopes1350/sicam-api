# Curva de aprendizado das árvores: treina com uma parte dos recortes de treino (25%, 50%, 75% e todos) e mede cada
# versão na VALIDAÇÃO. Se o resultado ainda sobe quando os dados dobram, vale baixar mais recortes; se estaciona, não.
# O grupo de teste não é usado aqui.
# Uso: ~/ml-sicam/.venv/bin/python -u ml/curva_de_aprendizado_arvores.py [--pasta=~/treino-fase5] [--semente=2026]
import argparse
import json
import time
from pathlib import Path

import numpy as np

from sicam_ml.arvores import fit_booster, join_parts, sample_rows_per_chip
from sicam_ml.atributos import build_features
from sicam_ml.avaliacao import choose_threshold, model_mask, score_model
from sicam_ml.dados import list_partition, load_chip, without_bands
from sicam_ml.diagnostico import bootstrap_pooled_iou, subset_refs
from sicam_ml.metricas import counts_for_chip

# Fração dos recortes de treino e as sementes de sorteio de cada uma (frações menores variam mais, por isso mais sorteios)
EXPERIMENTS = [(0.25, [1, 2, 3]), (0.5, [1, 2]), (0.75, [1]), (1.0, [1])]
# Grade de limiares: os modelos com menos dados podem precisar de limiares mais baixos
THRESHOLDS = [round(value, 2) for value in np.arange(0.30, 0.96, 0.05)]


def log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--semente", type=int, default=2026)
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    train_refs, val_refs = list_partition(work_dir, "train"), list_partition(work_dir, "val")
    log(f"recortes: treino {len(train_refs)}, validação {len(val_refs)}")

    # Os pixels sorteados de cada recorte são calculados uma vez; cada experimento só escolhe quais recortes usar
    rng = np.random.default_rng(args.semente)
    train_parts = dict(zip([ref[0] for ref in train_refs], sample_rows_per_chip(work_dir, train_refs, rng)))
    val_x, val_y = join_parts(sample_rows_per_chip(work_dir, val_refs, rng))
    log("tabelas de treino e de validação prontas")

    boosters = []
    for fraction, seeds in EXPERIMENTS:
        for seed in seeds:
            refs = train_refs if fraction == 1.0 else subset_refs(train_refs, fraction, seed)
            train_x, train_y = join_parts([train_parts[chip_id] for chip_id, _ in refs])
            started = time.time()
            booster = fit_booster(train_x, train_y, val_x, val_y, args.semente)
            positives = sum(1 for _, kind in refs if kind == "positive")
            log(f"fração {fraction} sorteio {seed}: {len(refs)} recortes ({positives} com desmatamento), {booster.best_iteration} árvores, {time.time() - started:.0f} s")
            boosters.append({"fraction": fraction, "seed": seed, "chips": len(refs), "positives": positives, "booster": booster})

    # Uma passada só pela validação: os atributos de cada recorte são calculados uma vez e servem a todos os modelos
    chips = []
    probabilities = [[] for _ in boosters]
    for chip_id, kind in val_refs:
        full = load_chip(work_dir, chip_id, kind)
        features = build_features(full)
        for position, entry in enumerate(boosters):
            booster = entry["booster"]
            prediction = booster.predict(features, num_iteration=booster.best_iteration)
            probabilities[position].append(np.asarray(prediction, dtype=np.float32).reshape(full.height, full.width))
        chips.append(without_bands(full))
    log("probabilidades da validação prontas")

    rows = []
    for position, entry in enumerate(boosters):
        threshold = choose_threshold(chips, probabilities[position], None, THRESHOLDS)
        result = score_model(chips, probabilities[position], threshold)
        row = {key: entry[key] for key in ["fraction", "seed", "chips", "positives"]}
        row.update({"threshold": threshold, **{key: result[key] for key in ["pooled_iou", "mean_iou", "precision", "recall"]}})
        if entry["fraction"] == 1.0:
            positive_counts = [counts_for_chip(chip, model_mask(chip, probability, threshold)) for chip, probability in zip(chips, probabilities[position]) if chip.kind == "positive"]
            row["iou_interval_95"] = bootstrap_pooled_iou(positive_counts, 1000, args.semente)
        rows.append(row)
        log(f"fração {row['fraction']} sorteio {row['seed']}: limiar {threshold}, IoU {100 * (row['pooled_iou'] or 0):.1f}%, revocação {100 * (row['recall'] or 0):.1f}%, precisão {100 * (row['precision'] or 0):.1f}%")

    lines = ["Curva de aprendizado das árvores (VALIDAÇÃO, 151 recortes)", f"{'fração':>7s} {'recortes':>9s} {'com desm.':>9s} {'IoU':>14s} {'revocação':>10s} {'precisão':>9s}"]
    for fraction, _ in EXPERIMENTS:
        group = [row for row in rows if row["fraction"] == fraction]
        ious = [100 * row["pooled_iou"] for row in group]
        iou_text = f"{np.mean(ious):.1f}" + (f" ({min(ious):.1f}-{max(ious):.1f})" if len(ious) > 1 else "")
        recall = np.mean([100 * row["recall"] for row in group])
        precision = np.mean([100 * row["precision"] for row in group])
        lines.append(f"{fraction:>7.2f} {group[0]['chips']:>9d} {group[0]['positives']:>9d} {iou_text:>14s} {recall:>9.1f}% {precision:>8.1f}%")
    full_rows = [row for row in rows if row["fraction"] == 1.0]
    low, high = full_rows[0]["iou_interval_95"]
    lines.append(f"Com todos os recortes, o IoU de {100 * full_rows[0]['pooled_iou']:.1f}% tem intervalo de 95% de {100 * low:.1f}% a {100 * high:.1f}% (só pela escolha dos recortes de validação).")
    report = "\n".join(lines)
    print(report)
    with open(work_dir / "resultado_curva_arvores.txt", "w", encoding="utf-8") as file:
        file.write(report + "\n")
    with open(work_dir / "resultado_curva_arvores.json", "w", encoding="utf-8") as file:
        json.dump(rows, file, indent=2)


if __name__ == "__main__":
    main()
