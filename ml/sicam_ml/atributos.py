# Atributos (as "pistas" que o classificador de árvores recebe) calculados para cada pixel de um recorte.
# Todos usam as duas datas: o que o pixel era antes, o que é depois e quanto mudou.
import numpy as np
from scipy.ndimage import uniform_filter

from sicam_ml.dados import BAND_NAMES, Chip

# Índices espectrais, como pares (nome, banda positiva, banda negativa). O SWIR ajuda onde o NDVI falha:
# mata cortada vira pasto verde (NDVI continua alto), mas o infravermelho de ondas curtas muda.
NORMALIZED_INDICES = [
    ("ndvi", "nir", "red"),
    ("nbr", "nir", "swir2"),
    ("ndmi", "nir", "swir1"),
]

# Ordem em que os índices entram nos atributos: os três normalizados e o de solo exposto
INDEX_ORDER = ["ndvi", "nbr", "ndmi", "bsi"]

# Janelas de vizinhança em pixels (de 10 m): 5 x 5 são 50 m, 11 x 11 são 110 m
SMALL_WINDOW = 5
LARGE_WINDOW = 11


def normalized_difference(first: np.ndarray, second: np.ndarray) -> np.ndarray:
    # (a - b) / (a + b), com um valor pequeno no denominador para não dividir por zero
    return (first - second) / (first + second + 1e-6)


def bare_soil_index(bands: dict) -> np.ndarray:
    # Índice de solo exposto: sobe quando a vegetação some e o solo aparece
    soil = bands["swir1"] + bands["red"]
    vegetation = bands["nir"] + bands["blue"]
    return normalized_difference(soil, vegetation)


def local_mean(image: np.ndarray, window: int) -> np.ndarray:
    return uniform_filter(image, size=window, mode="nearest")


def local_std(image: np.ndarray, window: int) -> np.ndarray:
    # Desvio padrão na vizinhança: mede a "textura" (mata é rugosa, pasto é liso)
    mean = local_mean(image, window)
    mean_of_squares = local_mean(image * image, window)
    return np.sqrt(np.maximum(mean_of_squares - mean * mean, 0.0))


def clean_bands(bands: dict, valid: np.ndarray) -> dict:
    # Pixels inválidos viram zero (não entram no treino, mas os filtros de vizinhança precisam de números)
    return {name: np.where(valid, np.clip(image, 0.0, 1.0), 0.0).astype(np.float32) for name, image in bands.items()}


def feature_names() -> list:
    names = []
    for band in BAND_NAMES:
        names += [f"{band}_t0", f"{band}_t1", f"{band}_diff"]
    for index_name in INDEX_ORDER:
        names += [f"{index_name}_t0", f"{index_name}_t1", f"{index_name}_diff"]
    names += [
        f"ndvi_diff_media{SMALL_WINDOW}",
        f"nbr_diff_media{SMALL_WINDOW}",
        f"swir1_diff_media{SMALL_WINDOW}",
        f"ndvi_diff_media{LARGE_WINDOW}",
        f"nbr_diff_media{LARGE_WINDOW}",
        f"nir_t0_desvio{SMALL_WINDOW}",
        f"nir_t1_desvio{SMALL_WINDOW}",
        f"nir_desvio{SMALL_WINDOW}_diff",
    ]
    return names


def build_features(chip: Chip) -> np.ndarray:
    # Matriz com uma linha por pixel (na ordem da imagem, linha por linha) e uma coluna por atributo
    t0 = clean_bands(chip.t0, chip.valid)
    t1 = clean_bands(chip.t1, chip.valid)
    columns = []

    for band in BAND_NAMES:
        columns += [t0[band], t1[band], t1[band] - t0[band]]

    indices = {}
    for name, positive, negative in NORMALIZED_INDICES:
        indices[name] = (
            normalized_difference(t0[positive], t0[negative]),
            normalized_difference(t1[positive], t1[negative]),
        )
    indices["bsi"] = (bare_soil_index(t0), bare_soil_index(t1))
    for name in INDEX_ORDER:
        before, after = indices[name]
        columns += [before, after, after - before]

    ndvi_diff = indices["ndvi"][1] - indices["ndvi"][0]
    nbr_diff = indices["nbr"][1] - indices["nbr"][0]
    swir1_diff = t1["swir1"] - t0["swir1"]
    std_before = local_std(t0["nir"], SMALL_WINDOW)
    std_after = local_std(t1["nir"], SMALL_WINDOW)
    columns += [
        local_mean(ndvi_diff, SMALL_WINDOW),
        local_mean(nbr_diff, SMALL_WINDOW),
        local_mean(swir1_diff, SMALL_WINDOW),
        local_mean(ndvi_diff, LARGE_WINDOW),
        local_mean(nbr_diff, LARGE_WINDOW),
        std_before,
        std_after,
        std_after - std_before,
    ]

    return np.stack([column.reshape(-1) for column in columns], axis=1).astype(np.float32)
