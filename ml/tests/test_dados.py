import json

import numpy as np

from sicam_ml.dados import BAND_NAMES, chip_ids_of, list_partition, load_chip, read_kinds


def write_chip(work_dir, chip_id: str, scl_value: int = 4, height: int = 4, width: int = 5) -> None:
    folder = work_dir / "cache" / chip_id
    folder.mkdir(parents=True)
    (folder / "forma.json").write_text(json.dumps({"height": height, "width": width}))
    for label in ("t0", "t1"):
        for band in BAND_NAMES:
            np.full((height, width), 0.2, dtype=np.float32).tofile(folder / f"{label}_{band}.f32")
        np.full((height, width), scl_value, dtype=np.uint8).tofile(folder / f"{label}_scl.u8")
    np.zeros((height, width), dtype=np.uint8).tofile(folder / "rotulo.u8")
    np.ones((height, width), dtype=np.uint8).tofile(folder / "ndvi_ajustado.u8")


def write_work_dir(work_dir) -> None:
    write_chip(work_dir, "pos-a")
    write_chip(work_dir, "neg-b", scl_value=9)
    (work_dir / "chips.json").write_text(json.dumps([{"id": "pos-a", "kind": "positive"}, {"id": "neg-b", "kind": "negative"}]))
    (work_dir / "particao.json").write_text(json.dumps({"pos-a": "train", "neg-b": "val"}))


def test_le_o_recorte_com_o_tamanho_certo(tmp_path):
    write_work_dir(tmp_path)

    chip = load_chip(tmp_path, "pos-a", "positive")

    assert (chip.height, chip.width) == (4, 5)
    assert chip.t0["swir1"].shape == (4, 5)
    assert chip.valid.all()
    assert chip.ndvi_mask.sum() == 20
    assert chip.kind == "positive"


def test_imagem_com_nuvem_ou_sem_valor_nao_e_valida(tmp_path):
    write_work_dir(tmp_path)

    cloudy = load_chip(tmp_path, "neg-b", "negative")
    assert not cloudy.valid.any()

    folder = tmp_path / "cache" / "pos-a"
    broken = np.full((4, 5), 0.2, dtype=np.float32)
    broken[0, 0] = np.nan
    broken.tofile(folder / "t1_nir.f32")
    assert not load_chip(tmp_path, "pos-a", "positive").valid[0, 0]


def test_lista_recortes_por_divisao_e_carrega_cada_um(tmp_path):
    write_work_dir(tmp_path)

    assert chip_ids_of(tmp_path, "train") == ["pos-a"]
    assert chip_ids_of(tmp_path, "test") == []
    assert read_kinds(tmp_path) == {"pos-a": "positive", "neg-b": "negative"}
    assert list_partition(tmp_path, "val") == [("neg-b", "negative")]


def test_leitura_leve_descarta_as_bandas_mas_guarda_o_que_a_medicao_usa(tmp_path):
    write_work_dir(tmp_path)

    light = load_chip(tmp_path, "pos-a", "positive", keep_bands=False)

    assert light.t0 == {} and light.t1 == {}
    assert light.valid.shape == (4, 5)
    assert light.ndvi_mask.sum() == 20
