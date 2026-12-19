# Rede neural U-Net pequena para o desmatamento: recebe as duas datas e devolve, para cada pixel, a probabilidade
# de ter sido desmatado. Diferente das árvores, ela enxerga a vizinhança (forma e textura da mancha).
import copy
import json
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as functional

from sicam_ml.dados import LABEL_CLEARED, Chip
from sicam_ml.tensores import (
    BANDS_FILE,
    MASKS_FILE,
    NETWORK_CHANNELS,
    build_network_input,
    positive_pixels,
    tensor_dir,
    training_weight,
)

# Três reduções de tamanho pela metade: o tamanho do recorte precisa ser múltiplo de 8
DOWNSAMPLE_FACTOR = 8
CROP_SIZE = 128
POSITIVES_KEPT_PER_CHIP = 2000
# Largura da primeira camada da rede (as outras são múltiplos dela)
NETWORK_BASE = 16


def double_convolution(in_channels: int, out_channels: int) -> nn.Sequential:
    return nn.Sequential(
        nn.Conv2d(in_channels, out_channels, kernel_size=3, padding=1, bias=False),
        nn.BatchNorm2d(out_channels),
        nn.ReLU(inplace=True),
        nn.Conv2d(out_channels, out_channels, kernel_size=3, padding=1, bias=False),
        nn.BatchNorm2d(out_channels),
        nn.ReLU(inplace=True),
    )


class SmallUNet(nn.Module):
    # Caminho de descida (resume o contexto), caminho de subida (devolve o detalhe) e atalhos entre os dois
    def __init__(self, in_channels: int = NETWORK_CHANNELS, base: int = NETWORK_BASE) -> None:
        super().__init__()
        self.down1 = double_convolution(in_channels, base)
        self.down2 = double_convolution(base, base * 2)
        self.down3 = double_convolution(base * 2, base * 4)
        self.middle = double_convolution(base * 4, base * 8)
        self.up3 = double_convolution(base * 8 + base * 4, base * 4)
        self.up2 = double_convolution(base * 4 + base * 2, base * 2)
        self.up1 = double_convolution(base * 2 + base, base)
        self.output = nn.Conv2d(base, 1, kernel_size=1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        first = self.down1(x)
        second = self.down2(functional.max_pool2d(first, 2))
        third = self.down3(functional.max_pool2d(second, 2))
        middle = self.middle(functional.max_pool2d(third, 2))
        merged = self.up3(torch.cat([functional.interpolate(middle, scale_factor=2), third], dim=1))
        merged = self.up2(torch.cat([functional.interpolate(merged, scale_factor=2), second], dim=1))
        merged = self.up1(torch.cat([functional.interpolate(merged, scale_factor=2), first], dim=1))
        return self.output(merged)


def masked_loss(logits: torch.Tensor, target: torch.Tensor, weight: torch.Tensor) -> torch.Tensor:
    # Entropia cruzada mais perda "dice" (que olha a sobreposição), as duas só nos pixels que contam (weight = 1)
    bce = functional.binary_cross_entropy_with_logits(logits, target, reduction="none")
    bce = (bce * weight).sum() / weight.sum().clamp(min=1.0)
    probability = torch.sigmoid(logits) * weight
    intersection = (probability * target).sum()
    dice = 1.0 - (2.0 * intersection + 1.0) / (probability.sum() + (target * weight).sum() + 1.0)
    return bce + dice


class CropSampler:
    # Sorteia pedaços de 128 x 128 pixels dos recortes de treino, lendo só o pedaço do disco (memmap)
    def __init__(self, work_dir: Path, refs: list, normalization: dict, seed: int) -> None:
        self.work_dir = work_dir
        self.normalization = normalization
        self.rng = np.random.default_rng(seed)
        self.positive_chips = [chip_id for chip_id, kind in refs if kind == "positive"]
        self.negative_chips = [chip_id for chip_id, kind in refs if kind == "negative"]
        self.bands = {}
        self.masks = {}
        self.positives = {}
        for chip_id, _ in refs:
            folder = tensor_dir(work_dir, chip_id)
            self.bands[chip_id] = np.load(folder / BANDS_FILE, mmap_mode="r")
            self.masks[chip_id] = np.load(folder / MASKS_FILE, mmap_mode="r")
        for chip_id in self.positive_chips:
            self.positives[chip_id] = positive_pixels(np.asarray(self.masks[chip_id]), POSITIVES_KEPT_PER_CHIP, self.rng)

    def pick_chip(self, positive_share: float) -> str:
        use_positive = self.rng.random() < positive_share or not self.negative_chips
        pool = self.positive_chips if use_positive else self.negative_chips
        return pool[int(self.rng.integers(len(pool)))]

    def pick_window_start(self, chip_id: str, size: int, centered_share: float) -> tuple:
        # Canto superior esquerdo do pedaço. Nos recortes com desmatamento, na maior parte das vezes o pedaço é centrado
        # em um pixel desmatado (senão a rede quase só veria mata).
        _, height, width = self.bands[chip_id].shape
        max_row, max_col = max(height - size, 0), max(width - size, 0)
        coordinates = self.positives.get(chip_id)
        if coordinates is not None and len(coordinates) > 0 and self.rng.random() < centered_share:
            row, col = coordinates[int(self.rng.integers(len(coordinates)))]
            return (int(np.clip(row - size // 2, 0, max_row)), int(np.clip(col - size // 2, 0, max_col)))
        return (int(self.rng.integers(max_row + 1)), int(self.rng.integers(max_col + 1)))

    def sample_crop(self, positive_share: float, centered_share: float, size: int = CROP_SIZE):
        chip_id = self.pick_chip(positive_share)
        row, col = self.pick_window_start(chip_id, size, centered_share)
        bands = np.asarray(self.bands[chip_id][:, row : row + size, col : col + size])
        masks = np.asarray(self.masks[chip_id][:, row : row + size, col : col + size])
        inputs = build_network_input(bands, masks[0] == 1, self.normalization)
        target = (masks[1] == LABEL_CLEARED).astype(np.float32)
        weight = training_weight(masks)
        inputs, target, weight = pad_to_size(inputs, size), pad_to_size(target, size), pad_to_size(weight, size)
        # Giros e espelhamentos: a mesma transformação em tudo, para a rede não decorar a orientação
        turns = int(self.rng.integers(4))
        flip = self.rng.random() < 0.5

        def transform(array: np.ndarray) -> np.ndarray:
            array = np.rot90(array, turns, axes=(-2, -1))
            return np.flip(array, axis=-1) if flip else array

        return tuple(np.ascontiguousarray(transform(array)) for array in (inputs, target, weight))

    def sample_batch(self, batch_size: int, positive_share: float = 0.75, centered_share: float = 0.8):
        crops = [self.sample_crop(positive_share, centered_share) for _ in range(batch_size)]
        inputs = torch.from_numpy(np.stack([crop[0] for crop in crops]))
        target = torch.from_numpy(np.stack([crop[1] for crop in crops]))[:, None]
        weight = torch.from_numpy(np.stack([crop[2] for crop in crops]))[:, None]
        return inputs, target, weight


def pad_to_size(array: np.ndarray, size: int) -> np.ndarray:
    # Completa com zeros (à direita e embaixo) pedaços menores que o tamanho pedido, como nas bordas de recortes pequenos
    height, width = array.shape[-2:]
    if height == size and width == size:
        return array
    pad = [(0, 0)] * (array.ndim - 2) + [(0, size - height), (0, size - width)]
    return np.pad(array, pad)


@torch.no_grad()
def predict_probability_map(model: SmallUNet, inputs: np.ndarray, device: torch.device) -> np.ndarray:
    # O recorte inteiro de uma vez: completa até um tamanho múltiplo de 8, roda a rede e devolve só a parte real
    model.eval()
    height, width = inputs.shape[-2:]
    pad_h = (-height) % DOWNSAMPLE_FACTOR
    pad_w = (-width) % DOWNSAMPLE_FACTOR
    tensor = torch.from_numpy(inputs)[None].to(device)
    tensor = functional.pad(tensor, (0, pad_w, 0, pad_h))
    with torch.autocast(device_type=device.type, enabled=device.type == "cuda"):
        logits = model(tensor)
    probability = torch.sigmoid(logits.float())[0, 0, :height, :width]
    return probability.cpu().numpy().astype(np.float32)


def probabilities_for_network(model: SmallUNet, work_dir: Path, refs: list, normalization: dict, device: torch.device):
    # Para cada recorte: a versão leve dele (para medir) e o mapa de probabilidade da rede
    chips, probabilities = [], []
    for chip_id, kind in refs:
        folder = tensor_dir(work_dir, chip_id)
        bands = np.load(folder / BANDS_FILE)
        masks = np.load(folder / MASKS_FILE)
        probabilities.append(predict_probability_map(model, build_network_input(bands, masks[0] == 1, normalization), device))
        chips.append(light_chip(chip_id, kind, masks))
    return chips, probabilities


def light_chip(chip_id: str, kind: str, masks: np.ndarray) -> Chip:
    height, width = masks.shape[-2:]
    return Chip(chip_id, kind, height, width, {}, {}, masks[0] == 1, masks[1], masks[2])


def train_network(
    model: SmallUNet,
    sampler: CropSampler,
    device: torch.device,
    steps: int,
    batch_size: int,
    evaluate=None,
    evaluate_every: int = 500,
    patience: int = 5,
    learning_rate: float = 2e-3,
    log=print,
) -> dict:
    # Treina por `steps` passos, cada um com `batch_size` pedaços sorteados. A cada `evaluate_every` passos chama
    # evaluate(model), que devolve um número (quanto maior, melhor), e guarda a melhor versão da rede.
    # Para antes do fim se passarem `patience` avaliações seguidas sem melhora (a rede começou a decorar o treino).
    model.to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.OneCycleLR(optimizer, max_lr=learning_rate, total_steps=steps)
    scaler = torch.amp.GradScaler(device.type, enabled=device.type == "cuda")

    best_score, best_state, best_step, evaluations_without_gain = -1.0, copy.deepcopy(model.state_dict()), 0, 0
    started = time.time()
    running_loss = 0.0
    for step in range(1, steps + 1):
        model.train()
        inputs, target, weight = (tensor.to(device) for tensor in sampler.sample_batch(batch_size))
        optimizer.zero_grad(set_to_none=True)
        with torch.autocast(device_type=device.type, enabled=device.type == "cuda"):
            logits = model(inputs)
        loss = masked_loss(logits.float(), target, weight)
        scaler.scale(loss).backward()
        scaler.step(optimizer)
        scaler.update()
        scheduler.step()
        running_loss += loss.item()

        if step % 100 == 0:
            log(f"passo {step}/{steps}  perda {running_loss / 100:.4f}  ({time.time() - started:.0f} s)")
            running_loss = 0.0
        if evaluate is not None and step % evaluate_every == 0:
            score = evaluate(model)
            log(f"passo {step}: avaliação na validação = {score:.4f} (melhor até agora {max(best_score, 0.0):.4f})")
            if score > best_score + 0.002:
                best_score, best_state, best_step, evaluations_without_gain = score, copy.deepcopy(model.state_dict()), step, 0
            else:
                evaluations_without_gain += 1
                if evaluations_without_gain >= patience:
                    log(f"parando no passo {step}: {patience} avaliações sem melhora")
                    break

    if evaluate is None:
        best_state, best_step = copy.deepcopy(model.state_dict()), step
    return {"state_dict": best_state, "best_score": best_score, "best_step": best_step}


def save_network(folder: Path, state_dict: dict, threshold: float, normalization: dict, details: dict, base: int = NETWORK_BASE) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    torch.save(state_dict, folder / "modelo_rede.pt")
    with open(folder / "limiar.json", "w", encoding="utf-8") as file:
        json.dump({"threshold": threshold, "normalization": normalization, "channels": NETWORK_CHANNELS, "base": base, **details}, file, indent=2)


def load_network(folder: Path, device: torch.device):
    # Devolve (rede pronta para usar, limiar, normalização)
    with open(folder / "limiar.json", encoding="utf-8") as file:
        settings = json.load(file)
    model = SmallUNet(base=settings["base"])
    model.load_state_dict(torch.load(folder / "modelo_rede.pt", map_location=device))
    return model.to(device).eval(), settings["threshold"], settings["normalization"]
