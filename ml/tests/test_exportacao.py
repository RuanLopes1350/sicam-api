# Teste da exportação para ONNX: uma rede pequena, de pesos aleatórios, tem de dar o mesmo resultado no PyTorch e no ONNX,
# em qualquer tamanho de recorte (a altura e a largura são livres).
import numpy as np
import torch

from sicam_ml.exportacao import export_onnx, max_difference, pad_to_multiple, run_onnx, sha256_of_file
from sicam_ml.rede import SmallUNet
from sicam_ml.tensores import NETWORK_CHANNELS


def test_onnx_gives_the_same_probability_as_pytorch_for_different_sizes(tmp_path):
    torch.manual_seed(0)
    network = SmallUNet(base=4)
    path = tmp_path / "modelo.onnx"
    export_onnx(network, path, NETWORK_CHANNELS)

    rng = np.random.default_rng(1)
    for height, width in [(64, 64), (50, 77), (96, 40)]:
        inputs = rng.normal(size=(NETWORK_CHANNELS, height, width)).astype(np.float32)
        assert max_difference(network, path, inputs) < 1e-4


def test_pad_to_multiple_only_pads_right_and_bottom():
    padded = pad_to_multiple(np.ones((2, 10, 13), dtype=np.float32))

    assert padded.shape == (2, 16, 16)
    assert padded[:, :10, :13].min() == 1.0
    assert padded[:, 10:, :].max() == 0.0
    assert padded[:, :, 13:].max() == 0.0


def test_exported_probability_is_between_zero_and_one(tmp_path):
    torch.manual_seed(0)
    path = tmp_path / "modelo.onnx"
    export_onnx(SmallUNet(base=4), path, NETWORK_CHANNELS)

    output = run_onnx(path, np.random.default_rng(2).normal(size=(NETWORK_CHANNELS, 32, 32)).astype(np.float32))

    assert output.shape == (32, 32)
    assert output.min() >= 0.0 and output.max() <= 1.0


def test_sha256_changes_when_the_file_changes(tmp_path):
    path = tmp_path / "arquivo.bin"
    path.write_bytes(b"abc")
    first = sha256_of_file(path)
    path.write_bytes(b"abd")

    assert first != sha256_of_file(path)
    assert len(first) == 64
