# Análise dos erros de um modelo (e do NDVI, para comparar) na VALIDAÇÃO. Responde, sem baixar nada:
#   1. Medindo por mancha (o que o operador vê), quantas manchas do rótulo o modelo acha e quantas apontadas estão certas?
#   2. Quanto do rótulo mostra uma queda de NDVI visível entre as duas datas? (o teto de quem só olha essas duas imagens)
#   3. De que tipo são os falsos alarmes? (ano vizinho, borda, não era floresta, perda de floresta sem rótulo...)
# O grupo de teste não é usado aqui.
# Uso: ~/ml-sicam/.venv/bin/python -u ml/analisar_erros.py --modelo=rede|arvores [--pasta=~/treino-fase5]
import argparse
from pathlib import Path

import numpy as np
import torch

from sicam_ml.arvores import load_model, predict_probability
from sicam_ml.avaliacao import model_mask
from sicam_ml.dados import list_partition, load_chip, without_bands
from sicam_ml.diagnostico import (
    CATEGORIES,
    SIZE_CLASSES,
    band_changes,
    detectable_change,
    format_ratio,
    missed_pixel_counts,
    predicted_records,
    reference_records,
    stable_forest_limits,
    summarize_false_alarms,
    summarize_objects,
)
from sicam_ml.rede import light_chip, load_network, predict_probability_map
from sicam_ml.tensores import BANDS_FILE, MASKS_FILE, build_network_input, tensor_dir


def empty_collection() -> dict:
    return {"reference": [], "predicted": [], "missed": {"reference": 0, "changed": 0, "missed": 0, "missed_changed": 0}}


def add_chip(collection: dict, chip, predicted, ndvi_before, changed) -> None:
    collection["reference"] += reference_records(chip, predicted, changed)
    collection["predicted"] += predicted_records(chip, predicted, ndvi_before, changed)
    for key, value in missed_pixel_counts(chip, predicted, changed).items():
        collection["missed"][key] += value


def collect(args, work_dir: Path):
    # Passa pelos recortes de validação um de cada vez e junta os registros do modelo e os do NDVI
    refs = list_partition(work_dir, "val")
    # O que conta como "mudança além do normal" vem só da mata estável do TREINO
    limits = stable_forest_limits(work_dir, list_partition(work_dir, "train"), 2026)
    model_collection, ndvi_collection = empty_collection(), empty_collection()

    if args.modelo == "rede":
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        network, threshold, normalization = load_network(work_dir / "modelo_rede", device)
    else:
        booster, threshold = load_model(work_dir / "modelo_arvores")

    for chip_id, kind in refs:
        changes = band_changes(work_dir, chip_id)
        if args.modelo == "rede":
            folder = tensor_dir(work_dir, chip_id)
            masks = np.load(folder / MASKS_FILE)
            chip = light_chip(chip_id, kind, masks)
            inputs = build_network_input(np.load(folder / BANDS_FILE), chip.valid, normalization)
            probability = predict_probability_map(network, inputs, device)
        else:
            full = load_chip(work_dir, chip_id, kind)
            probability = predict_probability(booster, full)
            chip = without_bands(full)
        changed = detectable_change(changes, limits)
        add_chip(model_collection, chip, model_mask(chip, probability, threshold), changes["ndvi_before"], changed)
        add_chip(ndvi_collection, chip, chip.ndvi_mask.astype(bool) & chip.valid, changes["ndvi_before"], changed)
    return model_collection, ndvi_collection, threshold, limits


def build_report(args, model_collection: dict, ndvi_collection: dict, threshold: float, limits: dict) -> str:
    names = {"rede": "Rede", "arvores": "Árvores"}
    model_name = names[args.modelo]
    model_objects = summarize_objects(model_collection["reference"], model_collection["predicted"])
    ndvi_objects = summarize_objects(ndvi_collection["reference"], ndvi_collection["predicted"])
    lines = [f"ANÁLISE DE ERROS NA VALIDAÇÃO ({model_name}, limiar {threshold})", ""]

    lines.append("1. Medida por mancha (o que o operador enxerga). Acerto = pelo menos metade da mancha dentro da outra.")
    total = model_objects["reference_objects"]
    lines.append(f"Manchas do rótulo com 0,25 ha ou mais: {total}")
    for name, objects in ((model_name, model_objects), ("NDVI", ndvi_objects)):
        lines.append(f"  {name:8s} achou (metade ou mais coberta): {format_ratio(objects['found'], total)}; tocou em alguma parte: {format_ratio(objects['touched'], total)}")
    lines.append("  Achadas por tamanho da mancha do rótulo:")
    for size in SIZE_CLASSES:
        group = model_objects["by_size"][size]
        ndvi_group = ndvi_objects["by_size"][size]
        lines.append(f"    {size:18s} {model_name} {format_ratio(group['found'], group['total'])}; NDVI {format_ratio(ndvi_group['found'], ndvi_group['total'])}")
    for name, objects in ((model_name, model_objects), ("NDVI", ndvi_objects)):
        lines.append(f"Manchas apontadas pelo {name}: {objects['predicted_objects']}, das quais certas (metade ou mais dentro do rótulo): {format_ratio(objects['predicted_right'], objects['predicted_objects'])}")

    missed = model_collection["missed"]
    changed_missed = missed["missed_changed"]
    lines += ["", f"2. Teto de quem olha só as duas datas (mudança além do normal: NBR abaixo de {limits['nbr']:+.3f} ou SWIR1 acima de {limits['swir1']:+.3f}, os limites que 95% da mata estável do treino respeita)"]
    lines.append(f"Pixels do rótulo que mudaram de verdade entre as duas datas: {format_ratio(missed['changed'], missed['reference'])}")
    lines.append(f"Pixels do rótulo sem mudança nenhuma (iguais à mata estável; rótulo em outra data ou desalinhado): {format_ratio(missed['reference'] - missed['changed'], missed['reference'])}")
    lines.append(f"Pixels do rótulo que a {model_name} perdeu: {format_ratio(missed['missed'], missed['reference'])}")
    lines.append(f"  Desses perdidos, sem mudança nenhuma (nenhum modelo acharia): {format_ratio(missed['missed'] - changed_missed, missed['missed'])}")
    lines.append(f"  Desses perdidos, com mudança de verdade (falha do modelo): {format_ratio(changed_missed, missed['missed'])}")
    recall_on_changed = 1.0 - changed_missed / missed["changed"] if missed["changed"] else 0.0
    lines.append(f"Revocação da {model_name} só nos pixels que mudaram de verdade: {100 * recall_on_changed:.1f}%")

    lines += ["", f"3. Falsos alarmes da {model_name}, por tipo de mancha apontada fora do rótulo"]
    for scope, kind in (("Em recortes com desmatamento", "positive"), ("Em recortes de mata estável", "negative")):
        summary = summarize_false_alarms([record for record in model_collection["predicted"] if record["kind"] == kind])
        hectares_total = sum(entry["hectares"] for entry in summary.values())
        lines.append(f"{scope} (total de {hectares_total:.1f} ha de falso alarme pela régua):")
        for category in CATEGORIES:
            entry = summary[category]
            share = 0.0 if hectares_total == 0 else 100.0 * entry["hectares"] / hectares_total
            sizes = ", ".join(f"{count} de {size}" for size, count in entry["by_size"].items())
            lines.append(f"  {category}: {entry['objects']} manchas, {entry['hectares']:.1f} ha ({share:.0f}%); {sizes}")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--modelo", choices=["rede", "arvores"], required=True)
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    model_collection, ndvi_collection, threshold, limits = collect(args, work_dir)
    report = build_report(args, model_collection, ndvi_collection, threshold, limits)
    print(report)
    with open(work_dir / f"analise_erros_{args.modelo}.txt", "w", encoding="utf-8") as file:
        file.write(report + "\n")


if __name__ == "__main__":
    main()
