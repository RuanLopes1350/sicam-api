import numpy as np

from recortes_falsos import BLOCK, SIZE, make_chip
from sicam_ml.avaliacao import THRESHOLDS, choose_threshold, format_comparison, model_mask, score_model, score_ndvi


def perfect_probability(chip) -> np.ndarray:
    return np.where(chip.label == 1, 1.0, 0.0).astype(np.float32)


def test_mascara_do_modelo_ignora_pixel_invalido():
    chip = make_chip()
    chip.valid[BLOCK] = False
    probability = np.ones((chip.height, chip.width), dtype=np.float32)

    mask = model_mask(chip, probability, 0.5)

    assert not mask[BLOCK].any()
    assert mask[0:10, 0:10].any()


def test_tabela_de_comparacao_mostra_as_colunas_lado_a_lado():
    chips = [make_chip("pos-1"), make_chip("neg-1", kind="negative", with_clearing=False)]
    model_result = score_model(chips, [perfect_probability(chip) for chip in chips], 0.5)
    ndvi_result = score_ndvi(chips)

    text = format_comparison("VALIDAÇÃO", [("Rede", model_result), ("Árvores", model_result), ("NDVI", ndvi_result)])

    assert "VALIDAÇÃO (1 recortes com desmatamento, 1 de mata estável)" in text
    assert "Rede" in text and "Árvores" in text and "NDVI" in text
    assert "100.0%" in text
    assert "Erro da área total" in text
    assert "+0.0%" in text


def test_tabela_mostra_traco_quando_nao_ha_numero():
    chips = [make_chip()]
    result = score_model(chips, [perfect_probability(chips[0])], 0.5)

    text = format_comparison("TESTE", [("Modelo", result)])

    assert text.splitlines()[-1].endswith(" -")


def test_escolhe_o_limiar_que_da_o_maior_iou():
    chip = make_chip()
    probability = np.full((chip.height, chip.width), 0.1, dtype=np.float32)
    # O bloco certo tem probabilidade 0,6; um bloco errado grande tem 0,3. Só limiares entre 0,3 e 0,6 isolam o bloco certo.
    probability[BLOCK] = 0.6
    probability[0:20, 0:20] = 0.3

    threshold = choose_threshold([chip], [probability])

    assert 0.3 < threshold <= 0.6


def test_limite_de_falso_alarme_descarta_limiares_frouxos():
    positive = make_chip()
    negative = make_chip("neg-1", kind="negative", with_clearing=False)
    # Na mata estável a probabilidade de falso alarme é 0,5: só limiares acima de 0,5 evitam o alarme
    wrong = np.zeros((SIZE, SIZE), dtype=np.float32)
    wrong[0:30, 0:30] = 0.5
    probabilities = [perfect_probability(positive), wrong]

    without_cap = choose_threshold([positive, negative], probabilities)
    with_cap = choose_threshold([positive, negative], probabilities, max_false_alarm=0.01)

    assert without_cap <= 0.5
    assert with_cap > 0.5


def test_se_nenhum_limiar_cumpre_o_limite_vale_o_mais_exigente():
    positive = make_chip()
    negative = make_chip("neg-1", kind="negative", with_clearing=False)
    always_wrong = np.ones((SIZE, SIZE), dtype=np.float32)

    threshold = choose_threshold([positive, negative], [perfect_probability(positive), always_wrong], max_false_alarm=0.0)

    assert threshold == THRESHOLDS[-1]
