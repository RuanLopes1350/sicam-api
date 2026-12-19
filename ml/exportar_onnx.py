# Exporta a rede neural já treinada para ONNX, confere que o resultado é o mesmo do PyTorch e grava, junto do arquivo,
# tudo que o worker precisa para usá-lo: limiar, normalização, ordem dos canais e o SHA-256 do modelo.
# Também grava uma amostra de paridade (entrada e saída esperada) para o teste em Node conferir o onnxruntime-node.
# Uso: ~/ml-sicam/.venv/bin/python ml/exportar_onnx.py [--pasta=~/treino-fase5]
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import torch

from sicam_ml.dados import BAND_NAMES, list_partition
from sicam_ml.exportacao import export_onnx, max_difference, pad_to_multiple, run_torch, sha256_of_file
from sicam_ml.rede import load_network
from sicam_ml.tensores import BANDS_FILE, MASKS_FILE, NETWORK_CHANNELS, build_network_input, tensor_dir

# Quantos recortes de validação entram na conferência PyTorch contra ONNX
CHECKED_CHIPS = 12
# Tamanho (em pixels) do pedaço guardado como amostra de paridade para o Node
SAMPLE_SIZE = 96


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    args = parser.parse_args()
    work_dir = Path(args.pasta)
    model_dir = work_dir / "modelo_rede"

    network, threshold, normalization = load_network(model_dir, torch.device("cpu"))
    onnx_path = model_dir / "modelo_rede.onnx"
    export_onnx(network, onnx_path, NETWORK_CHANNELS)
    print(f"modelo exportado: {onnx_path} ({onnx_path.stat().st_size / 1024:.0f} KB)")

    # Conferência em recortes reais da VALIDAÇÃO (o teste não é usado aqui)
    refs = list_partition(work_dir, "val")[:CHECKED_CHIPS]
    worst = 0.0
    sample_inputs = None
    for chip_id, _ in refs:
        folder = tensor_dir(work_dir, chip_id)
        bands = np.load(folder / BANDS_FILE)
        valid = np.load(folder / MASKS_FILE)[0] == 1
        inputs = build_network_input(bands, valid, normalization)
        worst = max(worst, max_difference(network, onnx_path, inputs))
        if sample_inputs is None:
            sample_inputs = inputs
    print(f"maior diferença de probabilidade entre PyTorch e ONNX em {len(refs)} recortes: {worst:.2e}")
    if worst > 1e-4:
        raise SystemExit("A diferença entre PyTorch e ONNX passou de 1e-4: o modelo exportado não é confiável.")

    # Amostra de paridade para o teste do onnxruntime-node: um pedaço do primeiro recorte
    parity_dir = model_dir / "paridade"
    parity_dir.mkdir(exist_ok=True)
    piece = pad_to_multiple(sample_inputs[:, :SAMPLE_SIZE, :SAMPLE_SIZE])
    expected = run_torch(network, piece)
    piece.astype(np.float32).tofile(parity_dir / "entrada.f32")
    expected.astype(np.float32).tofile(parity_dir / "saida_esperada.f32")
    with open(parity_dir / "forma.json", "w", encoding="utf-8") as file:
        json.dump({"channels": int(piece.shape[0]), "height": int(piece.shape[1]), "width": int(piece.shape[2])}, file)

    meta = {
        "sha256": sha256_of_file(onnx_path),
        "exportado_em": datetime.now(timezone.utc).isoformat(),
        "limiar": threshold,
        "canais_de_entrada": NETWORK_CHANNELS,
        "bandas": BAND_NAMES,
        "ordem_dos_canais": "6 bandas de T0, 6 de T1, 6 diferenças (T1 menos T0), todas normalizadas, e a máscara de pixel válido",
        "normalizacao": normalization,
        "multiplo_de_tamanho": 8,
        "diferenca_maxima_pytorch_onnx": worst,
    }
    with open(model_dir / "modelo_rede_meta.json", "w", encoding="utf-8") as file:
        json.dump(meta, file, indent=2)
    print(f"SHA-256: {meta['sha256']}")


if __name__ == "__main__":
    main()
