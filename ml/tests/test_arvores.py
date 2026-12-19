import numpy as np

from recortes_falsos import BLOCK, make_chip, write_work_dir
from sicam_ml.arvores import (
    PIXELS_PER_CLASS,
    load_model,
    predict_probability,
    probabilities_for,
    sample_training_rows,
    save_model,
    train_model,
)
from sicam_ml.avaliacao import choose_threshold, score_model
from sicam_ml.atributos import build_features, feature_names
from sicam_ml.dados import LABEL_IGNORE, list_partition


def synthetic_set(count: int, first_seed: int) -> list:
    chips = [make_chip(f"pos-{first_seed + i}", seed=first_seed + i) for i in range(count)]
    chips.append(make_chip(f"neg-{first_seed}", kind="negative", with_clearing=False, seed=first_seed + 99))
    return chips


def test_sorteio_de_pixels_respeita_o_limite_e_ignora_o_que_manda_ignorar():
    chip = make_chip()
    chip.label[0:10, :] = LABEL_IGNORE
    features = build_features(chip)

    rows, labels = sample_training_rows(chip, features, np.random.default_rng(1))

    assert rows.shape[1] == len(feature_names())
    assert labels.sum() == 400
    assert len(labels) == 400 + (chip.height * chip.width - 400 - 600)
    assert len(labels) <= 2 * PIXELS_PER_CLASS


def test_sorteio_limita_cada_classe_quando_ha_pixels_demais(monkeypatch):
    monkeypatch.setattr("sicam_ml.arvores.PIXELS_PER_CLASS", 50)
    chip = make_chip()

    _, labels = sample_training_rows(chip, build_features(chip), np.random.default_rng(1))

    assert labels.sum() == 50
    assert len(labels) == 100


def test_o_modelo_aprende_o_bloco_de_solo_exposto_e_ganha_do_ruido(tmp_path):
    write_work_dir(tmp_path, {"train": synthetic_set(6, 0), "val": synthetic_set(2, 100)})
    train_refs, val_refs = list_partition(tmp_path, "train"), list_partition(tmp_path, "val")

    model = train_model(tmp_path, train_refs, val_refs, seed=7)
    val, probabilities = probabilities_for(model, tmp_path, val_refs)
    threshold = choose_threshold(val, probabilities)
    result = score_model(val, probabilities, threshold)

    # Os recortes devolvidos para a medição são a versão leve: sem bandas
    assert all(chip.t0 == {} for chip in val)
    positive_index = [chip.kind for chip in val].index("positive")
    assert probabilities[positive_index][BLOCK].mean() > 0.9
    assert probabilities[positive_index][0:10, 0:10].mean() < 0.1
    assert result["pooled_iou"] > 0.9
    assert result["false_alarm_ha_per_100ha"] == 0.0
    assert 0.1 <= threshold <= 0.95


def test_modelo_gravado_e_relido_da_o_mesmo_resultado(tmp_path):
    write_work_dir(tmp_path, {"train": synthetic_set(4, 0), "val": synthetic_set(1, 100)})
    model = train_model(tmp_path, list_partition(tmp_path, "train"), list_partition(tmp_path, "val"), seed=7)
    val_chip = make_chip("pos-100", seed=100)
    before = predict_probability(model, val_chip)

    save_model(tmp_path / "modelo", model, 0.4)
    loaded, threshold = load_model(tmp_path / "modelo")
    after = predict_probability(loaded, val_chip)

    assert threshold == 0.4
    assert np.allclose(before, after, atol=1e-6)
