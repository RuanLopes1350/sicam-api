import numpy as np

from recortes_falsos import BLOCK, SIZE, make_chip
from sicam_ml.dados import LABEL_IGNORE
from sicam_ml.metricas import clean_prediction, counts_for_chip, iou_of, safe_ratio, summarize


def test_limpeza_tira_mancha_pequena_e_ponto_solto_e_mantem_a_grande():
    mask = np.zeros((SIZE, SIZE), dtype=bool)
    mask[BLOCK] = True
    mask[2:5, 2:5] = True
    mask[50, 50] = True

    cleaned = clean_prediction(mask)

    assert cleaned[BLOCK].all()
    assert not cleaned[2:5, 2:5].any()
    assert not cleaned[50, 50]


def test_limpeza_de_mascara_vazia_devolve_vazio():
    assert not clean_prediction(np.zeros((10, 10), dtype=bool)).any()


def test_contagens_acertos_falsos_alarmes_e_omissoes():
    chip = make_chip()
    predicted = np.zeros((SIZE, SIZE), dtype=np.uint8)
    # Acerta metade do bloco (200 pixels) e aponta 100 pixels fora dele
    predicted[20:30, 20:40] = 1
    predicted[0:5, 0:20] = 1

    counts = counts_for_chip(chip, predicted)

    assert counts == {"tp": 200, "fp": 100, "fn": 200, "evaluated": SIZE * SIZE}
    assert iou_of(counts) == 200 / 500


def test_pixel_invalido_e_pixel_ignorado_nao_entram_na_conta():
    chip = make_chip()
    chip.valid[20:30, 20:40] = False
    chip.label[30:40, 20:30] = LABEL_IGNORE
    predicted = np.ones((SIZE, SIZE), dtype=np.uint8)

    counts = counts_for_chip(chip, predicted)

    # Sobram 100 pixels do bloco (30:40 x 30:40) como referência avaliada
    assert counts["tp"] == 100
    assert counts["fn"] == 0
    assert counts["evaluated"] == SIZE * SIZE - 200 - 100


def test_resumo_separa_positivos_de_negativos():
    positive = make_chip("pos-1")
    negative = make_chip("neg-1", kind="negative", with_clearing=False)
    perfect = positive.ndvi_mask
    false_alarm = np.zeros((SIZE, SIZE), dtype=np.uint8)
    false_alarm[0:10, 0:10] = 1

    result = summarize([(positive, counts_for_chip(positive, perfect)), (negative, counts_for_chip(negative, false_alarm))])

    assert result["positive_chips"] == 1
    assert result["negative_chips"] == 1
    assert result["mean_iou"] == 1.0
    assert result["pooled_iou"] == 1.0
    assert result["precision"] == 1.0
    assert result["recall"] == 1.0
    assert result["pooled_area_error_pct"] == 0.0
    # 100 pixels de falso alarme em 3600 pixels de mata: 2,78 por 100 ha
    assert abs(result["false_alarm_ha_per_100ha"] - 100 * 100 / 3600) < 1e-9


def test_resumo_sem_negativos_ou_sem_referencia_nao_divide_por_zero():
    only_negative = make_chip("neg-1", kind="negative", with_clearing=False)
    nothing = summarize([(only_negative, counts_for_chip(only_negative, np.zeros((SIZE, SIZE), dtype=np.uint8)))])
    no_negatives = summarize([(make_chip(), counts_for_chip(make_chip(), np.zeros((SIZE, SIZE), dtype=np.uint8)))])

    assert nothing["mean_iou"] is None
    assert nothing["pooled_iou"] is None
    assert nothing["pooled_area_error_pct"] is None
    assert nothing["false_alarm_ha_per_100ha"] == 0.0
    assert no_negatives["false_alarm_ha_per_100ha"] is None
    assert no_negatives["recall"] == 0.0
    assert safe_ratio(1, 0) is None
