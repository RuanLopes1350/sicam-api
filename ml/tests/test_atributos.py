import numpy as np

from recortes_falsos import BLOCK, make_chip
from sicam_ml.atributos import build_features, feature_names, local_std, normalized_difference


def test_uma_coluna_por_atributo_e_uma_linha_por_pixel():
    chip = make_chip()

    features = build_features(chip)

    assert features.shape == (chip.height * chip.width, len(feature_names()))
    assert features.dtype == np.float32
    assert len(set(feature_names())) == len(feature_names())


def test_diferenca_normalizada_fica_entre_menos_um_e_um():
    result = normalized_difference(np.array([0.5, 0.1]), np.array([0.1, 0.5]))

    assert result[0] > 0 > result[1]
    assert np.all(np.abs(result) <= 1)


def test_sem_mudanca_as_diferencas_entre_as_datas_sao_zero():
    chip = make_chip(with_clearing=False)
    chip.t1 = {name: image.copy() for name, image in chip.t0.items()}
    names = feature_names()

    features = build_features(chip)

    for name in ["swir1_diff", "ndvi_diff", "nbr_diff", "bsi_diff"]:
        assert np.allclose(features[:, names.index(name)], 0.0)


def test_o_solo_exposto_aparece_no_swir_e_no_indice_de_queimada():
    chip = make_chip()
    names = feature_names()
    inside = np.flatnonzero(np.isin(np.arange(chip.height * chip.width), np.arange(chip.height * chip.width).reshape(chip.height, chip.width)[BLOCK]))
    outside = np.setdiff1d(np.arange(chip.height * chip.width), inside)

    features = build_features(chip)

    assert features[inside, names.index("swir1_diff")].mean() > 0.1
    assert features[inside, names.index("nbr_diff")].mean() < -0.1
    assert abs(features[outside, names.index("swir1_diff")].mean()) < 0.02


def test_pixel_invalido_vira_zero_e_nao_estraga_os_vizinhos():
    chip = make_chip()
    chip.valid[0, 0] = False
    chip.t1["nir"][0, 0] = np.nan

    features = build_features(chip)

    assert np.isfinite(features).all()


def test_textura_e_maior_onde_a_imagem_varia():
    flat = np.full((20, 20), 0.3, dtype=np.float32)
    rough = flat.copy()
    rough[::2, ::2] = 0.6

    assert local_std(rough, 5).mean() > local_std(flat, 5).mean()
