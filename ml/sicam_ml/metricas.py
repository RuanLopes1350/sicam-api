# Medição do resultado, com a mesma régua para o modelo e para o NDVI: pixel a pixel, só onde há imagem limpa
# nas duas datas e onde o rótulo não manda ignorar.
import numpy as np
from scipy.ndimage import binary_opening, label

from sicam_ml.dados import LABEL_CLEARED, LABEL_IGNORE, Chip

# Cada pixel tem 10 m x 10 m = 0,01 ha
HECTARES_PER_PIXEL = 0.01
# Área mínima mapeada, a mesma do NDVI (0,25 ha = 25 pixels)
MIN_MAPPING_PIXELS = 25


def clean_prediction(mask: np.ndarray, min_pixels: int = MIN_MAPPING_PIXELS) -> np.ndarray:
    # Abertura morfológica 3 x 3 (tira pontos soltos e fios) e remoção das manchas menores que a área mínima mapeada,
    # como faz o método atual (NDVI) antes de gerar os polígonos
    opened = binary_opening(mask, structure=np.ones((3, 3), dtype=bool))
    blobs, count = label(opened, structure=np.ones((3, 3), dtype=int))
    if count == 0:
        return opened
    sizes = np.bincount(blobs.reshape(-1))
    keep = sizes >= min_pixels
    keep[0] = False
    return keep[blobs]


def counts_for_chip(chip: Chip, predicted: np.ndarray) -> dict:
    # Contagens de pixels deste recorte: acertos (tp), falsos alarmes (fp), omissões (fn), e o total avaliado
    evaluated = chip.valid & (chip.label != LABEL_IGNORE)
    reference = (chip.label == LABEL_CLEARED) & evaluated
    guessed = predicted.astype(bool) & evaluated
    return {
        "tp": int((reference & guessed).sum()),
        "fp": int((~reference & guessed).sum()),
        "fn": int((reference & ~guessed).sum()),
        "evaluated": int(evaluated.sum()),
    }


def safe_ratio(numerator: float, denominator: float):
    return None if denominator == 0 else numerator / denominator


def iou_of(counts: dict):
    return safe_ratio(counts["tp"], counts["tp"] + counts["fp"] + counts["fn"])


def summarize(per_chip: list) -> dict:
    # per_chip: lista de (recorte, contagens). Resumo dos positivos (acerto) e dos negativos (falso alarme)
    positives = [counts for chip, counts in per_chip if chip.kind == "positive"]
    negatives = [counts for chip, counts in per_chip if chip.kind == "negative"]
    total = {key: sum(counts[key] for counts in positives) for key in ["tp", "fp", "fn", "evaluated"]}

    chip_ious = [value for value in (iou_of(counts) for counts in positives) if value is not None]
    reference_pixels = total["tp"] + total["fn"]
    guessed_pixels = total["tp"] + total["fp"]
    negative_area = sum(counts["evaluated"] for counts in negatives)

    return {
        "positive_chips": len(positives),
        "negative_chips": len(negatives),
        # Média dos IoU de cada recorte (é o número que a Fase 4 chamou de "IoU médio")
        "mean_iou": None if not chip_ious else float(np.mean(chip_ious)),
        # Todos os pixels dos positivos juntos
        "pooled_iou": iou_of(total),
        "precision": safe_ratio(total["tp"], guessed_pixels),
        "recall": safe_ratio(total["tp"], reference_pixels),
        # Erro da área total: (apontada - referência) / referência, em porcentagem
        "pooled_area_error_pct": None if reference_pixels == 0 else 100.0 * (guessed_pixels - reference_pixels) / reference_pixels,
        # Hectares apontados em mata estável, por 100 ha de mata avaliada
        "false_alarm_ha_per_100ha": None
        if negative_area == 0
        else 100.0 * sum(counts["fp"] for counts in negatives) / negative_area,
    }
