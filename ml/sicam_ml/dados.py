# Leitura dos recortes guardados em disco: bandas (cacheBands.cli.ts) e rótulos (exportTraining.cli.ts).
# Cada recorte é uma pasta em <pasta de trabalho>/cache/<id> com arquivos binários simples, sem cabeçalho.
import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# Ordem das bandas usadas pelo modelo (reflectância de 0 a 1)
BAND_NAMES = ["blue", "green", "red", "nir", "swir1", "swir2"]

# Classes SCL aceitas como imagem limpa, as mesmas do classifySclPixel do TypeScript:
# 2 sombra de relevo, 4 vegetação, 5 solo, 6 água e 7 não classificado
CLEAN_SCL_CLASSES = (2, 4, 5, 6, 7)

# Valores do arquivo rotulo.u8 (iguais aos de trainingExport.ts)
LABEL_NO_CHANGE = 0
LABEL_CLEARED = 1
LABEL_IGNORE = 255


@dataclass
class Chip:
    chip_id: str
    # "positive" tem desmatamento de referência; "negative" é mata estável
    kind: str
    height: int
    width: int
    # Uma imagem 2D por banda, em T0 (antes) e em T1 (depois). Ficam vazios quando o recorte foi lido sem as bandas
    # (cada recorte com bandas ocupa cerca de 17 MB; guardar todos de uma vez estoura a memória da máquina).
    t0: dict
    t1: dict
    # Verdadeiro onde as duas datas têm imagem limpa (sem nuvem, sombra de nuvem ou falta de dado)
    valid: np.ndarray
    # 0 sem mudança, 1 desmatamento do ano do recorte, 255 ignorar
    label: np.ndarray
    # O que o NDVI com os limiares ajustados (Fase 4) aponta neste recorte: 0 ou 1
    ndvi_mask: np.ndarray


def read_json(path: Path):
    with open(path, encoding="utf-8") as file:
        return json.load(file)


def read_partition(work_dir: Path) -> dict:
    # Mapa id do recorte -> "train", "val" ou "test"
    return read_json(work_dir / "particao.json")


def read_kinds(work_dir: Path) -> dict:
    # Mapa id do recorte -> "positive" ou "negative"
    return {spec["id"]: spec["kind"] for spec in read_json(work_dir / "chips.json")}


def chip_ids_of(work_dir: Path, partition: str) -> list:
    # Recortes exportados que pertencem à divisão pedida, em ordem alfabética (para o resultado não mudar de uma rodada para outra)
    mapping = read_partition(work_dir)
    return sorted(chip_id for chip_id, name in mapping.items() if name == partition)


def read_float_image(path: Path, height: int, width: int) -> np.ndarray:
    return np.fromfile(path, dtype=np.float32).reshape(height, width)


def read_byte_image(path: Path, height: int, width: int) -> np.ndarray:
    return np.fromfile(path, dtype=np.uint8).reshape(height, width)


def load_chip(work_dir: Path, chip_id: str, kind: str, keep_bands: bool = True) -> Chip:
    # keep_bands=False lê as bandas só para descobrir os pixels válidos e depois as descarta, deixando só o que a medição usa
    folder = work_dir / "cache" / chip_id
    shape = read_json(folder / "forma.json")
    height, width = shape["height"], shape["width"]

    t0 = {name: read_float_image(folder / f"t0_{name}.f32", height, width) for name in BAND_NAMES}
    t1 = {name: read_float_image(folder / f"t1_{name}.f32", height, width) for name in BAND_NAMES}

    scl0 = read_byte_image(folder / "t0_scl.u8", height, width)
    scl1 = read_byte_image(folder / "t1_scl.u8", height, width)
    valid = np.isin(scl0, CLEAN_SCL_CLASSES) & np.isin(scl1, CLEAN_SCL_CLASSES)
    # Pixel sem valor em alguma banda (NaN) também não serve
    for bands in (t0, t1):
        for image in bands.values():
            valid &= np.isfinite(image)

    return Chip(
        chip_id=chip_id,
        kind=kind,
        height=height,
        width=width,
        t0=t0 if keep_bands else {},
        t1=t1 if keep_bands else {},
        valid=valid,
        label=read_byte_image(folder / "rotulo.u8", height, width),
        ndvi_mask=read_byte_image(folder / "ndvi_ajustado.u8", height, width),
    )


def without_bands(chip: Chip) -> Chip:
    # Mesmo recorte sem as bandas: só o que a medição usa (pixels válidos, rótulo e máscara do NDVI)
    return Chip(chip.chip_id, chip.kind, chip.height, chip.width, {}, {}, chip.valid, chip.label, chip.ndvi_mask)


def list_partition(work_dir: Path, partition: str) -> list:
    # Lista de (id, tipo) dos recortes da divisão, sem ler nenhuma imagem. Cada recorte é lido só na hora de usar.
    kinds = read_kinds(work_dir)
    return [(chip_id, kinds[chip_id]) for chip_id in chip_ids_of(work_dir, partition)]
