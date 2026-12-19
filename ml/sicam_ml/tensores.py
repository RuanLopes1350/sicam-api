# Prepara os recortes para a rede neural: cada um vira dois arquivos .npy pequenos e rápidos de ler por pedaços
# (memmap), em vez dos 18 arquivos binários do cache. Também calcula a normalização das bandas, só com o treino.
import json
from pathlib import Path

import numpy as np

from sicam_ml.dados import BAND_NAMES, LABEL_CLEARED, LABEL_IGNORE, load_chip

BANDS_FILE = "bandas.npy"
MASKS_FILE = "mascaras.npy"
NORMALIZATION_FILE = "normalizacao.json"

# Canais da rede: 6 bandas de T0, 6 bandas de T1 e 6 diferenças (T1 menos T0), mais a máscara de pixel válido
BAND_CHANNELS = 2 * len(BAND_NAMES)
NETWORK_CHANNELS = BAND_CHANNELS + len(BAND_NAMES) + 1

# Pixels sorteados de cada recorte para calcular a normalização
NORMALIZATION_SAMPLE_PER_CHIP = 20000


def tensor_dir(work_dir: Path, chip_id: str) -> Path:
    return work_dir / "tensores" / chip_id


def stack_bands(chip) -> np.ndarray:
    # (12, altura, largura) em float16: as 6 bandas de T0 seguidas das 6 de T1. Pixel inválido vira zero.
    layers = [chip.t0[name] for name in BAND_NAMES] + [chip.t1[name] for name in BAND_NAMES]
    stacked = np.stack(layers).astype(np.float32)
    stacked = np.where(chip.valid[None, :, :], np.clip(stacked, 0.0, 1.0), 0.0)
    return stacked.astype(np.float16)


def stack_masks(chip) -> np.ndarray:
    # (3, altura, largura) em uint8: pixel válido, rótulo (0, 1 ou 255) e máscara do NDVI ajustado
    return np.stack([chip.valid.astype(np.uint8), chip.label, chip.ndvi_mask])


def prepare_chip(work_dir: Path, chip_id: str, kind: str) -> None:
    chip = load_chip(work_dir, chip_id, kind)
    folder = tensor_dir(work_dir, chip_id)
    folder.mkdir(parents=True, exist_ok=True)
    np.save(folder / BANDS_FILE, stack_bands(chip))
    np.save(folder / MASKS_FILE, stack_masks(chip))


def network_channels(bands: np.ndarray) -> np.ndarray:
    # De (12, h, w) para (18, h, w): acrescenta as 6 diferenças entre T1 e T0
    bands = bands.astype(np.float32)
    count = len(BAND_NAMES)
    return np.concatenate([bands, bands[count:] - bands[:count]], axis=0)


def compute_normalization(work_dir: Path, train_refs: list, seed: int) -> dict:
    # Média e desvio padrão de cada um dos 18 canais, só com pixels válidos dos recortes de TREINO
    rng = np.random.default_rng(seed)
    samples = []
    for chip_id, _ in train_refs:
        folder = tensor_dir(work_dir, chip_id)
        channels = network_channels(np.load(folder / BANDS_FILE))
        valid = np.load(folder / MASKS_FILE)[0].astype(bool)
        indices = np.flatnonzero(valid.reshape(-1))
        if len(indices) > NORMALIZATION_SAMPLE_PER_CHIP:
            indices = rng.choice(indices, size=NORMALIZATION_SAMPLE_PER_CHIP, replace=False)
        samples.append(channels.reshape(channels.shape[0], -1)[:, indices])
    table = np.concatenate(samples, axis=1)
    stats = {"mean": table.mean(axis=1).tolist(), "std": (table.std(axis=1) + 1e-6).tolist()}
    with open(work_dir / "tensores" / NORMALIZATION_FILE, "w", encoding="utf-8") as file:
        json.dump(stats, file)
    return stats


def read_normalization(work_dir: Path) -> dict:
    with open(work_dir / "tensores" / NORMALIZATION_FILE, encoding="utf-8") as file:
        return json.load(file)


def build_network_input(bands: np.ndarray, valid: np.ndarray, normalization: dict) -> np.ndarray:
    # (19, h, w) em float32: os 18 canais normalizados (zero onde o pixel é inválido) e a máscara de pixel válido
    channels = network_channels(bands)
    mean = np.asarray(normalization["mean"], dtype=np.float32)[:, None, None]
    std = np.asarray(normalization["std"], dtype=np.float32)[:, None, None]
    normalized = np.where(valid[None, :, :], (channels - mean) / std, 0.0)
    return np.concatenate([normalized, valid[None, :, :].astype(np.float32)], axis=0).astype(np.float32)


def positive_pixels(masks: np.ndarray, limit: int, rng: np.random.Generator) -> np.ndarray:
    # Coordenadas (linha, coluna) de pixels desmatados e válidos, no máximo `limit` por recorte
    coordinates = np.argwhere((masks[1] == LABEL_CLEARED) & (masks[0] == 1))
    if len(coordinates) > limit:
        coordinates = coordinates[rng.choice(len(coordinates), size=limit, replace=False)]
    return coordinates


def training_weight(masks: np.ndarray) -> np.ndarray:
    # 1 onde o pixel conta no treino (imagem limpa e rótulo que não manda ignorar), 0 no resto
    return ((masks[0] == 1) & (masks[1] != LABEL_IGNORE)).astype(np.float32)
