# Converte os recortes exportados em tensores (.npy) para a rede neural e calcula a normalização das bandas com o treino.
# Uso: ~/ml-sicam/.venv/bin/python ml/preparar_tensores.py [--pasta=~/treino-fase5] [--semente=2026]
import argparse
from pathlib import Path

from sicam_ml.dados import list_partition
from sicam_ml.tensores import compute_normalization, prepare_chip


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--pasta", default=str(Path.home() / "treino-fase5"))
    parser.add_argument("--semente", type=int, default=2026)
    args = parser.parse_args()
    work_dir = Path(args.pasta)

    total = 0
    for partition in ("train", "val", "test"):
        for chip_id, kind in list_partition(work_dir, partition):
            prepare_chip(work_dir, chip_id, kind)
            total += 1
    print(f"tensores gravados para {total} recortes")

    stats = compute_normalization(work_dir, list_partition(work_dir, "train"), args.semente)
    print(f"normalização calculada com o treino: {len(stats['mean'])} canais")


if __name__ == "__main__":
    main()
