import numpy as np
import torch

from recortes_falsos import BLOCK, SIZE, make_chip, write_work_dir
from sicam_ml.avaliacao import choose_threshold, score_model
from sicam_ml.dados import LABEL_IGNORE, list_partition
from sicam_ml.rede import (
    CROP_SIZE,
    CropSampler,
    SmallUNet,
    load_network,
    masked_loss,
    pad_to_size,
    predict_probability_map,
    probabilities_for_network,
    save_network,
    train_network,
)
from sicam_ml.tensores import (
    NETWORK_CHANNELS,
    build_network_input,
    compute_normalization,
    network_channels,
    positive_pixels,
    prepare_chip,
    read_normalization,
    training_weight,
)

CPU = torch.device("cpu")


def prepared_work_dir(tmp_path):
    chips = {
        "train": [make_chip(f"pos-{i}", seed=i) for i in range(4)] + [make_chip("neg-t", kind="negative", with_clearing=False, seed=50)],
        "val": [make_chip("pos-v", seed=60), make_chip("neg-v", kind="negative", with_clearing=False, seed=61)],
    }
    write_work_dir(tmp_path, chips)
    for partition in chips:
        for chip_id, kind in list_partition(tmp_path, partition):
            prepare_chip(tmp_path, chip_id, kind)
    normalization = compute_normalization(tmp_path, list_partition(tmp_path, "train"), seed=1)
    return list_partition(tmp_path, "train"), list_partition(tmp_path, "val"), normalization


def test_canais_da_rede_somam_as_diferencas_e_a_mascara_de_valido():
    bands = np.random.default_rng(0).random((12, 8, 8)).astype(np.float16)
    valid = np.ones((8, 8), dtype=bool)
    valid[0, 0] = False
    normalization = {"mean": [0.0] * 18, "std": [1.0] * 18}

    assert network_channels(bands).shape == (18, 8, 8)
    inputs = build_network_input(bands, valid, normalization)

    assert inputs.shape == (NETWORK_CHANNELS, 8, 8)
    assert inputs[:, 0, 0].tolist() == [0.0] * NETWORK_CHANNELS
    assert inputs[-1].sum() == 63


def test_normalizacao_sai_do_treino_e_e_relida_do_disco(tmp_path):
    _, _, normalization = prepared_work_dir(tmp_path)

    assert len(normalization["mean"]) == 18 and len(normalization["std"]) == 18
    assert all(value > 0 for value in normalization["std"])
    assert read_normalization(tmp_path) == normalization


def test_normalizacao_sorteia_quando_ha_pixels_demais(tmp_path, monkeypatch):
    monkeypatch.setattr("sicam_ml.tensores.NORMALIZATION_SAMPLE_PER_CHIP", 100)
    write_work_dir(tmp_path, {"train": [make_chip()]})
    prepare_chip(tmp_path, "pos-1", "positive")

    stats = compute_normalization(tmp_path, list_partition(tmp_path, "train"), seed=1)

    assert len(stats["mean"]) == 18


def test_pixels_positivos_e_peso_de_treino():
    chip = make_chip()
    chip.label[0, :] = LABEL_IGNORE
    chip.valid[BLOCK[0].start, BLOCK[1].start] = False
    masks = np.stack([chip.valid.astype(np.uint8), chip.label, chip.ndvi_mask])

    coordinates = positive_pixels(masks, 100, np.random.default_rng(0))
    weight = training_weight(masks)

    assert len(coordinates) == 100
    assert len(positive_pixels(masks, 10_000, np.random.default_rng(0))) == 399
    assert weight[0, :].sum() == 0
    assert weight[BLOCK[0].start, BLOCK[1].start] == 0
    assert weight[5, 5] == 1


def test_sorteio_de_pedacos_tem_o_formato_certo_e_vai_para_zero_fora_do_recorte(tmp_path):
    train_refs, _, normalization = prepared_work_dir(tmp_path)
    sampler = CropSampler(tmp_path, train_refs, normalization, seed=3)

    inputs, target, weight = sampler.sample_batch(6)

    # Os recortes de teste têm 60 pixels de lado: o pedaço de 128 é completado com zeros
    assert inputs.shape == (6, NETWORK_CHANNELS, CROP_SIZE, CROP_SIZE)
    assert target.shape == weight.shape == (6, 1, CROP_SIZE, CROP_SIZE)
    assert weight.sum() <= 6 * SIZE * SIZE
    assert target.sum() > 0


def test_pedacos_dos_recortes_com_desmatamento_costumam_ter_pixels_desmatados(tmp_path):
    train_refs, _, normalization = prepared_work_dir(tmp_path)
    sampler = CropSampler(tmp_path, train_refs, normalization, seed=3)

    _, target, _ = sampler.sample_batch(40, positive_share=1.0, centered_share=1.0)

    assert all(target[i].sum() > 0 for i in range(40))


def test_sem_recorte_negativo_so_sorteia_positivos(tmp_path):
    chips = {"train": [make_chip("pos-1")]}
    write_work_dir(tmp_path, chips)
    prepare_chip(tmp_path, "pos-1", "positive")
    compute_normalization(tmp_path, list_partition(tmp_path, "train"), seed=1)
    sampler = CropSampler(tmp_path, list_partition(tmp_path, "train"), read_normalization(tmp_path), seed=3)

    assert sampler.pick_chip(positive_share=0.0) == "pos-1"


def test_pedaco_dentro_de_recorte_maior_que_o_pedaco(tmp_path):
    big = make_chip("pos-1")
    write_work_dir(tmp_path, {"train": [big]})
    prepare_chip(tmp_path, "pos-1", "positive")
    compute_normalization(tmp_path, list_partition(tmp_path, "train"), seed=1)
    sampler = CropSampler(tmp_path, list_partition(tmp_path, "train"), read_normalization(tmp_path), seed=3)

    row, col = sampler.pick_window_start("pos-1", 32, centered_share=1.0)
    other_row, other_col = sampler.pick_window_start("pos-1", 32, centered_share=0.0)

    assert 0 <= row <= SIZE - 32 and 0 <= col <= SIZE - 32
    assert 0 <= other_row <= SIZE - 32 and 0 <= other_col <= SIZE - 32


def test_completar_com_zeros_so_quando_o_pedaco_e_menor():
    small = np.ones((2, 5, 7), dtype=np.float32)

    padded = pad_to_size(small, 8)

    assert padded.shape == (2, 8, 8)
    assert padded.sum() == 70
    assert pad_to_size(padded, 8) is padded


def test_rede_devolve_um_mapa_do_tamanho_do_recorte_mesmo_fora_de_multiplo_de_8():
    model = SmallUNet(base=4)
    inputs = np.random.default_rng(0).random((NETWORK_CHANNELS, 37, 45)).astype(np.float32)

    probability = predict_probability_map(model, inputs, CPU)

    assert probability.shape == (37, 45)
    assert ((probability >= 0) & (probability <= 1)).all()


def test_perda_menor_quando_a_previsao_acerta_e_pixel_sem_peso_nao_conta():
    target = torch.zeros(1, 1, 8, 8)
    target[..., :4, :4] = 1
    weight = torch.ones_like(target)
    good = (target * 20.0) - 10.0
    bad = -good

    assert masked_loss(good, target, weight) < masked_loss(bad, target, weight)
    assert masked_loss(bad, target, torch.zeros_like(weight)) < 1.0 + 1e-3


def test_a_rede_aprende_o_bloco_e_gravar_e_reler_nao_muda_o_resultado(tmp_path):
    train_refs, val_refs, normalization = prepared_work_dir(tmp_path)
    sampler = CropSampler(tmp_path, train_refs, normalization, seed=3)
    torch.manual_seed(0)
    model = SmallUNet(base=8)
    logs = []

    def evaluate(current):
        chips, probabilities = probabilities_for_network(current, tmp_path, val_refs, normalization, CPU)
        return score_model(chips, probabilities, 0.5)["pooled_iou"] or 0.0

    trained = train_network(model, sampler, CPU, steps=200, batch_size=8, evaluate=evaluate, evaluate_every=100, patience=5, log=logs.append)
    model.load_state_dict(trained["state_dict"])
    chips, probabilities = probabilities_for_network(model, tmp_path, val_refs, normalization, CPU)
    threshold = choose_threshold(chips, probabilities)
    result = score_model(chips, probabilities, threshold)

    assert trained["best_score"] > 0.5
    assert result["pooled_iou"] > 0.5
    assert any("passo 100/200" in line for line in logs)

    save_network(tmp_path / "rede", model.state_dict(), threshold, normalization, {"best_step": trained["best_step"]}, base=8)
    loaded, loaded_threshold, loaded_normalization = load_network(tmp_path / "rede", CPU)
    reloaded = probabilities_for_network(loaded, tmp_path, val_refs, loaded_normalization, CPU)[1]
    assert loaded_threshold == threshold
    assert np.allclose(reloaded[0], probabilities[0], atol=1e-4)


def test_treino_para_cedo_quando_a_validacao_nao_melhora(tmp_path):
    train_refs, _, normalization = prepared_work_dir(tmp_path)
    sampler = CropSampler(tmp_path, train_refs, normalization, seed=3)
    logs = []

    trained = train_network(SmallUNet(base=4), sampler, CPU, steps=300, batch_size=4, evaluate=lambda _: 0.1, evaluate_every=10, patience=3, log=logs.append)

    # A primeira avaliação melhora (de -1 para 0,1) e as três seguintes não: para no passo 40
    assert trained["best_step"] == 10
    assert any("parando no passo 40" in line for line in logs)


def test_treino_sem_avaliacao_guarda_a_rede_do_ultimo_passo(tmp_path):
    train_refs, _, normalization = prepared_work_dir(tmp_path)
    sampler = CropSampler(tmp_path, train_refs, normalization, seed=3)

    trained = train_network(SmallUNet(base=4), sampler, CPU, steps=5, batch_size=2, log=lambda _: None)

    assert trained["best_step"] == 5
