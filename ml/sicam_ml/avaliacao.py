# Avaliação comum a todos os modelos: transforma o mapa de probabilidade em máscara, mede com a régua de metricas.py,
# escolhe o limiar na validação e monta a tabela que compara os modelos com o NDVI.
import numpy as np

from sicam_ml.dados import Chip
from sicam_ml.metricas import clean_prediction, counts_for_chip, summarize

# Limiares de probabilidade testados na validação
THRESHOLDS = [round(value, 2) for value in np.arange(0.10, 0.96, 0.05)]


def model_mask(chip: Chip, probability: np.ndarray, threshold: float) -> np.ndarray:
    # Pixel apontado = probabilidade acima do limiar, com imagem limpa, e sem manchas menores que a área mínima mapeada
    return clean_prediction((probability >= threshold) & chip.valid)


def score_model(chips: list, probabilities: list, threshold: float) -> dict:
    per_chip = [(chip, counts_for_chip(chip, model_mask(chip, probability, threshold))) for chip, probability in zip(chips, probabilities)]
    return summarize(per_chip)


def score_ndvi(chips: list) -> dict:
    # O NDVI com os limiares ajustados na Fase 4, medido com a mesma régua (já vem limpo do pipeline de produção)
    return summarize([(chip, counts_for_chip(chip, chip.ndvi_mask)) for chip in chips])


def choose_threshold(chips: list, probabilities: list, max_false_alarm=None, thresholds: list = THRESHOLDS) -> float:
    # O limiar que dá o maior IoU (todos os pixels dos positivos juntos) na validação.
    # Com max_false_alarm (hectares apontados em mata estável por 100 ha), limiares que passam disso ficam de fora;
    # se nenhum passar, vale o mais alto (o mais exigente).
    best_threshold, best_iou = None, -1.0
    for threshold in thresholds:
        result = score_model(chips, probabilities, threshold)
        false_alarm = result["false_alarm_ha_per_100ha"]
        if max_false_alarm is not None and false_alarm is not None and false_alarm > max_false_alarm:
            continue
        iou = result["pooled_iou"] or 0.0
        if iou > best_iou:
            best_threshold, best_iou = threshold, iou
    return thresholds[-1] if best_threshold is None else best_threshold


def format_percent(value) -> str:
    return "-" if value is None else f"{100 * value:.1f}%"


def format_signed_percent(value) -> str:
    return "-" if value is None else f"{value:+.1f}%"


def format_hectares(value) -> str:
    return "-" if value is None else f"{value:.2f}"


ROWS = [
    ("IoU médio por recorte", "mean_iou", format_percent),
    ("IoU com os pixels juntos", "pooled_iou", format_percent),
    ("Precisão", "precision", format_percent),
    ("Revocação", "recall", format_percent),
    ("Erro da área total", "pooled_area_error_pct", format_signed_percent),
    ("Falso alarme em mata (ha por 100 ha)", "false_alarm_ha_per_100ha", format_hectares),
]


def format_comparison(title: str, results: list) -> str:
    # results: lista de (nome da coluna, resultado de summarize). A primeira coluna dá o número de recortes do título.
    first = results[0][1]
    lines = [
        f"{title} ({first['positive_chips']} recortes com desmatamento, {first['negative_chips']} de mata estável)",
        f"{'':40s}" + "".join(f" {name:>10s}" for name, _ in results),
    ]
    for label, key, formatter in ROWS:
        lines.append(f"{label:40s}" + "".join(f" {formatter(result[key]):>10s}" for _, result in results))
    return "\n".join(lines)
