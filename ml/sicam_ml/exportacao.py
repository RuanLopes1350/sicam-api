# Exportação da rede neural para ONNX, o formato que roda em CPU dentro do worker (onnxruntime-node), sem Python e sem GPU.
import hashlib
from pathlib import Path

import numpy as np
import onnxruntime
import torch
import torch.nn as nn

from sicam_ml.rede import DOWNSAMPLE_FACTOR, SmallUNet

# Versão do conjunto de operações do ONNX. A 17 é aceita pelo onnxruntime-node.
ONNX_OPSET = 17


class ProbabilityNetwork(nn.Module):
    # A rede treinada devolve "logits"; o produto precisa da probabilidade de 0 a 1, então a conta final vai junto no arquivo
    def __init__(self, network: SmallUNet) -> None:
        super().__init__()
        self.network = network

    def forward(self, inputs: torch.Tensor) -> torch.Tensor:
        return torch.sigmoid(self.network(inputs))


def export_onnx(network: SmallUNet, path: Path, channels: int) -> None:
    # Altura e largura ficam livres (qualquer recorte, desde que múltiplo de 8); o lote também
    wrapper = ProbabilityNetwork(network.cpu().eval())
    example = torch.zeros(1, channels, 64, 64)
    torch.onnx.export(
        wrapper,
        example,
        str(path),
        input_names=["entrada"],
        output_names=["probabilidade"],
        dynamic_axes={"entrada": {0: "lote", 2: "altura", 3: "largura"}, "probabilidade": {0: "lote", 2: "altura", 3: "largura"}},
        opset_version=ONNX_OPSET,
        dynamo=False,
    )


def pad_to_multiple(inputs: np.ndarray) -> np.ndarray:
    # Completa com zeros à direita e embaixo até o tamanho ser múltiplo de 8, como a rede exige
    height, width = inputs.shape[-2:]
    pad_h = (-height) % DOWNSAMPLE_FACTOR
    pad_w = (-width) % DOWNSAMPLE_FACTOR
    return np.pad(inputs, [(0, 0)] * (inputs.ndim - 2) + [(0, pad_h), (0, pad_w)])


def run_onnx(path: Path, inputs: np.ndarray) -> np.ndarray:
    # inputs: (canais, altura, largura), altura e largura múltiplos de 8. Devolve (altura, largura) em probabilidade.
    session = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    output = session.run(None, {"entrada": inputs[None].astype(np.float32)})[0]
    return output[0, 0]


def run_torch(network: SmallUNet, inputs: np.ndarray) -> np.ndarray:
    network.cpu().eval()
    with torch.no_grad():
        output = torch.sigmoid(network(torch.from_numpy(inputs[None].astype(np.float32))))
    return output[0, 0].numpy()


def max_difference(network: SmallUNet, onnx_path: Path, inputs: np.ndarray) -> float:
    # Maior diferença de probabilidade, pixel a pixel, entre o PyTorch e o ONNX na CPU
    padded = pad_to_multiple(inputs)
    return float(np.abs(run_torch(network, padded) - run_onnx(onnx_path, padded)).max())


def sha256_of_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()
