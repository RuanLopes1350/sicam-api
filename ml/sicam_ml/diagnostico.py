# Ferramentas para entender os erros dos modelos e quanto eles melhoram com mais dados.
# Tudo aqui é para a VALIDAÇÃO: o teste já foi lido e não deve mais guiar nenhuma decisão.
from pathlib import Path

import numpy as np
from scipy.ndimage import binary_dilation, label

from sicam_ml.dados import LABEL_CLEARED, LABEL_IGNORE, Chip, load_chip
from sicam_ml.metricas import HECTARES_PER_PIXEL, MIN_MAPPING_PIXELS
from sicam_ml.tensores import BANDS_FILE, tensor_dir

# Vizinhança de 8 pixels: duas manchas que se encostam pela diagonal contam como uma só
EIGHT_NEIGHBORS = np.ones((3, 3), dtype=int)

# Limiar do NDVI ajustado na Fase 4 (melhores_parametros.json): acima disso o pixel era floresta
FOREST_NDVI_MIN = 0.55

# Uma mancha apontada vale como acerto quando pelo menos esta fração dela cai dentro do rótulo (e vice-versa)
OBJECT_MATCH_FRACTION = 0.5

# Mancha "encostada" no rótulo: a maior parte dela está a até 5 pixels (50 m) de um pixel do rótulo
NEAR_PIXELS = 5

# O PRODES só mapeia áreas a partir de 6,25 ha
PRODES_MIN_HECTARES = 6.25

# Posição das bandas no arquivo bandas.npy (6 bandas de T0, depois as 6 de T1, na ordem blue, green, red, nir, swir1, swir2)
RED_T0, NIR_T0, SWIR1_T0, SWIR2_T0 = 2, 3, 4, 5
RED_T1, NIR_T1, SWIR1_T1, SWIR2_T1 = 8, 9, 10, 11

# Mudança "além do normal": a mata estável varia um pouco entre duas datas (umidade, sol, atmosfera).
# Um pixel só conta como mudado quando passa do que 95% da mata estável de TREINO apresenta.
STABLE_PERCENTILE = 5
STABLE_SAMPLE_PER_CHIP = 1500

CATEGORY_NEIGHBOR_YEAR = "ano vizinho do rótulo (provavelmente real)"
CATEGORY_TOUCHING = "encostado no rótulo (borda ou extensão)"
CATEGORY_NOT_FOREST = "não era floresta antes"
CATEGORY_NO_CHANGE = "era floresta e não mudou além do normal (alarme sem evidência)"
CATEGORY_REAL_CHANGE = "era floresta e mudou de verdade, sem rótulo (possível desmatamento não mapeado)"
CATEGORIES = [CATEGORY_NEIGHBOR_YEAR, CATEGORY_TOUCHING, CATEGORY_NOT_FOREST, CATEGORY_NO_CHANGE, CATEGORY_REAL_CHANGE]


def subset_refs(refs: list, fraction: float, seed: int) -> list:
    # Sorteia a fração pedida dos recortes mantendo a mesma proporção de positivos e negativos
    rng = np.random.default_rng(seed)
    chosen = []
    for kind in ("positive", "negative"):
        group = [ref for ref in refs if ref[1] == kind]
        if not group:
            continue
        count = max(1, round(len(group) * fraction))
        positions = sorted(rng.permutation(len(group))[:count])
        chosen += [group[position] for position in positions]
    return chosen


def bootstrap_pooled_iou(positive_counts: list, resamples: int, seed: int):
    # Intervalo de 95% do IoU com os pixels juntos, sorteando recortes com reposição.
    # Mostra o quanto o número muda só por sorte na escolha dos recortes da validação.
    rng = np.random.default_rng(seed)
    hits = np.array([counts["tp"] for counts in positive_counts], dtype=np.float64)
    false_alarms = np.array([counts["fp"] for counts in positive_counts], dtype=np.float64)
    misses = np.array([counts["fn"] for counts in positive_counts], dtype=np.float64)
    values = []
    for _ in range(resamples):
        picked = rng.integers(0, len(positive_counts), len(positive_counts))
        union = hits[picked].sum() + false_alarms[picked].sum() + misses[picked].sum()
        if union > 0:
            values.append(hits[picked].sum() / union)
    return float(np.percentile(values, 2.5)), float(np.percentile(values, 97.5))


def normalized_difference(first: np.ndarray, second: np.ndarray) -> np.ndarray:
    return (first - second) / (first + second + 1e-6)


def band_changes(work_dir: Path, chip_id: str) -> dict:
    # NDVI antes e depois, mudança do NBR e mudança do SWIR1, a partir das bandas guardadas para a rede.
    # Pixel inválido fica com valor sem sentido e deve ser filtrado por chip.valid.
    bands = np.load(tensor_dir(work_dir, chip_id) / BANDS_FILE).astype(np.float32)
    nbr_before = normalized_difference(bands[NIR_T0], bands[SWIR2_T0])
    nbr_after = normalized_difference(bands[NIR_T1], bands[SWIR2_T1])
    return {
        "ndvi_before": normalized_difference(bands[NIR_T0], bands[RED_T0]),
        "ndvi_after": normalized_difference(bands[NIR_T1], bands[RED_T1]),
        "nbr_change": nbr_after - nbr_before,
        "swir1_change": bands[SWIR1_T1] - bands[SWIR1_T0],
    }


def stable_forest_limits(work_dir: Path, refs: list, seed: int) -> dict:
    # Quanto a mata estável (recortes negativos) muda sem ter sido desmatada: o NBR cai no máximo até "nbr"
    # e o SWIR1 sobe no máximo até "swir1" em 95% dos pixels. Passar disso é mudança de verdade.
    rng = np.random.default_rng(seed)
    nbr_values, swir1_values = [], []
    for chip_id, kind in refs:
        if kind != "negative":
            continue
        chip = load_chip(work_dir, chip_id, kind, keep_bands=False)
        changes = band_changes(work_dir, chip_id)
        positions = np.flatnonzero((chip.valid & (chip.label == 0)).reshape(-1))
        if len(positions) == 0:
            continue
        picked = positions[rng.integers(0, len(positions), min(STABLE_SAMPLE_PER_CHIP, len(positions)))]
        nbr_values.append(changes["nbr_change"].reshape(-1)[picked])
        swir1_values.append(changes["swir1_change"].reshape(-1)[picked])
    if not nbr_values:
        raise ValueError("Nenhum pixel de mata estável encontrado nos recortes negativos")
    return {
        "nbr": float(np.percentile(np.concatenate(nbr_values), STABLE_PERCENTILE)),
        "swir1": float(np.percentile(np.concatenate(swir1_values), 100 - STABLE_PERCENTILE)),
    }


def detectable_change(changes: dict, limits: dict) -> np.ndarray:
    # Pixels cujo NBR caiu ou cujo SWIR1 subiu além do que a mata estável faz
    return (changes["nbr_change"] <= limits["nbr"]) | (changes["swir1_change"] >= limits["swir1"])


def size_class(pixels: int) -> str:
    hectares = pixels * HECTARES_PER_PIXEL
    if hectares < 1:
        return "menos de 1 ha"
    if hectares < PRODES_MIN_HECTARES:
        return "1 a 6,25 ha"
    return "6,25 ha ou mais"


SIZE_CLASSES = ["menos de 1 ha", "1 a 6,25 ha", "6,25 ha ou mais"]


def sums_per_blob(blobs: np.ndarray, count: int, values: np.ndarray) -> np.ndarray:
    # Soma de values dentro de cada mancha numerada (a posição 0 é o fundo)
    return np.bincount(blobs.reshape(-1), weights=values.reshape(-1).astype(np.float64), minlength=count + 1)


def reference_records(chip: Chip, predicted: np.ndarray, changed: np.ndarray) -> list:
    # Uma linha por mancha do rótulo (desmatamento de referência com pelo menos a área mínima mapeada):
    # quanto dela o modelo cobriu e que fração dela mudou de verdade entre as duas datas
    evaluated = chip.valid & (chip.label != LABEL_IGNORE)
    reference = (chip.label == LABEL_CLEARED) & evaluated
    blobs, count = label(reference, structure=EIGHT_NEIGHBORS)
    if count == 0:
        return []
    pixels = sums_per_blob(blobs, count, reference)
    covered = sums_per_blob(blobs, count, reference & predicted.astype(bool))
    changed_pixels = sums_per_blob(blobs, count, reference & changed)
    records = []
    for index in range(1, count + 1):
        if pixels[index] < MIN_MAPPING_PIXELS:
            continue
        records.append(
            {
                "pixels": int(pixels[index]),
                "covered_fraction": covered[index] / pixels[index],
                "changed_fraction": changed_pixels[index] / pixels[index],
            }
        )
    return records


def missed_pixel_counts(chip: Chip, predicted: np.ndarray, changed: np.ndarray) -> dict:
    # Pixels do rótulo, quantos mudaram de verdade entre as duas datas, quantos o modelo perdeu e quantos desses
    # perdidos tinham mudado. Pixel do rótulo que não mudou nada (igual à mata estável) não pode ser achado por
    # nenhum modelo que olha essas duas imagens: ou o rótulo está em outra data, ou desalinhado.
    evaluated = chip.valid & (chip.label != LABEL_IGNORE)
    reference = (chip.label == LABEL_CLEARED) & evaluated
    missed = reference & ~predicted.astype(bool)
    return {
        "reference": int(reference.sum()),
        "changed": int((reference & changed).sum()),
        "missed": int(missed.sum()),
        "missed_changed": int((missed & changed).sum()),
    }


def predicted_records(chip: Chip, predicted: np.ndarray, ndvi_before: np.ndarray, changed: np.ndarray) -> list:
    # Uma linha por mancha apontada pelo modelo: quanto dela cai dentro do rótulo, no ano vizinho (ignorado),
    # perto do rótulo, como era o NDVI antes e que fração dela mudou de verdade entre as duas datas
    evaluated = chip.valid & (chip.label != LABEL_IGNORE)
    reference = (chip.label == LABEL_CLEARED) & evaluated
    ignored = (chip.label == LABEL_IGNORE) & chip.valid
    near_reference = binary_dilation(reference, iterations=NEAR_PIXELS)
    shown = predicted.astype(bool) & chip.valid
    blobs, count = label(shown, structure=EIGHT_NEIGHBORS)
    if count == 0:
        return []
    pixels = sums_per_blob(blobs, count, shown)
    inside = sums_per_blob(blobs, count, shown & reference)
    in_ignored = sums_per_blob(blobs, count, shown & ignored)
    near = sums_per_blob(blobs, count, shown & near_reference)
    before_sum = sums_per_blob(blobs, count, np.where(shown, ndvi_before, 0.0))
    changed_pixels = sums_per_blob(blobs, count, shown & changed)
    records = []
    for index in range(1, count + 1):
        records.append(
            {
                "kind": chip.kind,
                "pixels": int(pixels[index]),
                "inside_fraction": inside[index] / pixels[index],
                "ignored_fraction": in_ignored[index] / pixels[index],
                "near_fraction": near[index] / pixels[index],
                "mean_before": before_sum[index] / pixels[index],
                "changed_fraction": changed_pixels[index] / pixels[index],
                # Pixels fora do rótulo e fora do ano vizinho: são os que a régua conta como falso alarme
                "false_pixels": int(pixels[index] - inside[index] - in_ignored[index]),
            }
        )
    return records


def false_alarm_category(record: dict):
    # Por que uma mancha apontada fora do rótulo pode ter sido apontada. Devolve None quando ela é um acerto.
    if record["inside_fraction"] >= OBJECT_MATCH_FRACTION:
        return None
    if record["ignored_fraction"] >= OBJECT_MATCH_FRACTION:
        return CATEGORY_NEIGHBOR_YEAR
    if record["near_fraction"] >= OBJECT_MATCH_FRACTION:
        return CATEGORY_TOUCHING
    if record["mean_before"] < FOREST_NDVI_MIN:
        return CATEGORY_NOT_FOREST
    if record["changed_fraction"] < OBJECT_MATCH_FRACTION:
        return CATEGORY_NO_CHANGE
    return CATEGORY_REAL_CHANGE


def summarize_objects(reference: list, predicted: list) -> dict:
    # Medida por mancha (o que o operador enxerga), em vez de pixel a pixel
    found = [record for record in reference if record["covered_fraction"] >= OBJECT_MATCH_FRACTION]
    touched = [record for record in reference if record["covered_fraction"] > 0]
    right = [record for record in predicted if record["inside_fraction"] >= OBJECT_MATCH_FRACTION]
    by_size = {}
    for name in SIZE_CLASSES:
        group = [record for record in reference if size_class(record["pixels"]) == name]
        by_size[name] = {
            "total": len(group),
            "found": sum(1 for record in group if record["covered_fraction"] >= OBJECT_MATCH_FRACTION),
        }
    return {
        "reference_objects": len(reference),
        "found": len(found),
        "touched": len(touched),
        "predicted_objects": len(predicted),
        "predicted_right": len(right),
        "by_size": by_size,
    }


def summarize_false_alarms(predicted: list) -> dict:
    # Para cada categoria: quantas manchas e quantos hectares de falso alarme, separando por tamanho
    summary = {}
    for category in CATEGORIES:
        summary[category] = {"objects": 0, "hectares": 0.0, "by_size": {name: 0 for name in SIZE_CLASSES}}
    for record in predicted:
        category = false_alarm_category(record)
        if category is None:
            continue
        entry = summary[category]
        entry["objects"] += 1
        entry["hectares"] += record["false_pixels"] * HECTARES_PER_PIXEL
        entry["by_size"][size_class(record["pixels"])] += 1
    return summary


def format_ratio(count: int, total: int) -> str:
    return "-" if total == 0 else f"{count} de {total} ({100.0 * count / total:.0f}%)"
