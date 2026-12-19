# Recortes de mentira para os testes: 60 x 60 pixels de mata, com um bloco de 20 x 20 que vira solo exposto.
import numpy as np

from sicam_ml.dados import BAND_NAMES, LABEL_CLEARED, Chip

SIZE = 60
BLOCK = (slice(20, 40), slice(20, 40))

# Reflectância de mata e de solo exposto em cada banda (valores típicos do Sentinel-2)
FOREST = {"blue": 0.03, "green": 0.06, "red": 0.03, "nir": 0.35, "swir1": 0.15, "swir2": 0.06}
SOIL = {"blue": 0.10, "green": 0.14, "red": 0.18, "nir": 0.28, "swir1": 0.32, "swir2": 0.25}


def make_chip(chip_id: str = "pos-1", kind: str = "positive", with_clearing: bool = True, seed: int = 0) -> Chip:
    rng = np.random.default_rng(seed)

    def scene(cleared: bool) -> dict:
        bands = {}
        for name in BAND_NAMES:
            image = np.full((SIZE, SIZE), FOREST[name], dtype=np.float32)
            if cleared:
                image[BLOCK] = SOIL[name]
            # Um pouco de ruído, para os pixels não serem todos idênticos
            bands[name] = image + rng.normal(0, 0.005, (SIZE, SIZE)).astype(np.float32)
        return bands

    label = np.zeros((SIZE, SIZE), dtype=np.uint8)
    ndvi_mask = np.zeros((SIZE, SIZE), dtype=np.uint8)
    if with_clearing:
        label[BLOCK] = LABEL_CLEARED
        ndvi_mask[BLOCK] = 1
    return Chip(
        chip_id=chip_id,
        kind=kind,
        height=SIZE,
        width=SIZE,
        t0=scene(False),
        t1=scene(with_clearing),
        valid=np.ones((SIZE, SIZE), dtype=bool),
        label=label,
        ndvi_mask=ndvi_mask,
    )


def write_work_dir(work_dir, partitions: dict) -> dict:
    # Grava no disco, no formato do cacheBands e do exportTraining, os recortes falsos de cada divisão.
    # partitions: {"train": [Chip, ...], "val": [Chip, ...]}. Devolve os recortes por id.
    import json

    specs, mapping, by_id = [], {}, {}
    for partition, chips in partitions.items():
        for chip in chips:
            folder = work_dir / "cache" / chip.chip_id
            folder.mkdir(parents=True)
            (folder / "forma.json").write_text(json.dumps({"height": chip.height, "width": chip.width}))
            for label, bands in (("t0", chip.t0), ("t1", chip.t1)):
                for name in BAND_NAMES:
                    bands[name].astype(np.float32).tofile(folder / f"{label}_{name}.f32")
                # SCL 4 = vegetação: imagem limpa
                np.full((chip.height, chip.width), 4, dtype=np.uint8).tofile(folder / f"{label}_scl.u8")
            chip.label.tofile(folder / "rotulo.u8")
            chip.ndvi_mask.tofile(folder / "ndvi_ajustado.u8")
            specs.append({"id": chip.chip_id, "kind": chip.kind})
            mapping[chip.chip_id] = partition
            by_id[chip.chip_id] = chip
    (work_dir / "chips.json").write_text(json.dumps(specs))
    (work_dir / "particao.json").write_text(json.dumps(mapping))
    return by_id
