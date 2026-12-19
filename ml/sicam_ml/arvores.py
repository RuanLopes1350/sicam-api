# Classificador de árvores (LightGBM) para o desmatamento, pixel a pixel, e a comparação com o NDVI.
import json
from pathlib import Path

import lightgbm as lgb
import numpy as np

from sicam_ml.atributos import build_features, feature_names
from sicam_ml.dados import LABEL_CLEARED, LABEL_IGNORE, Chip, load_chip, without_bands

# Pixels sorteados de cada recorte para o treino: até este tanto de cada classe (desmatado e sem mudança).
# Treinar com todos os pixels seria lento e quase só veria "sem mudança"; o limiar de decisão é ajustado depois, na validação.
PIXELS_PER_CLASS = 4000


def usable_mask(chip: Chip) -> np.ndarray:
    # Pixels com imagem limpa nas duas datas e rótulo que não manda ignorar
    return chip.valid.reshape(-1) & (chip.label.reshape(-1) != LABEL_IGNORE)


def sample_training_rows(chip: Chip, features: np.ndarray, rng: np.random.Generator):
    # Escolhe pixels do recorte: todos os desmatados (até o limite) e o mesmo limite de pixels sem mudança
    usable = usable_mask(chip)
    labels = chip.label.reshape(-1)
    cleared = np.flatnonzero(usable & (labels == LABEL_CLEARED))
    unchanged = np.flatnonzero(usable & (labels != LABEL_CLEARED))
    picked = []
    for indices in (cleared, unchanged):
        if len(indices) > PIXELS_PER_CLASS:
            indices = rng.choice(indices, size=PIXELS_PER_CLASS, replace=False)
        picked.append(indices)
    rows = np.concatenate(picked)
    return features[rows], (labels[rows] == LABEL_CLEARED).astype(np.float32)


def sample_rows_per_chip(work_dir: Path, refs: list, rng: np.random.Generator) -> list:
    # Lê um recorte por vez, sorteia os pixels e descarta o recorte (memória). refs é a lista de (id, tipo).
    # Devolve uma lista com um par (atributos, rótulos) por recorte, na ordem de refs.
    parts = []
    for chip_id, kind in refs:
        chip = load_chip(work_dir, chip_id, kind)
        parts.append(sample_training_rows(chip, build_features(chip), rng))
    return parts


def join_parts(parts: list):
    # Junta os pares (atributos, rótulos) de vários recortes em uma tabela só
    return np.concatenate([part[0] for part in parts]), np.concatenate([part[1] for part in parts])


def build_training_table(work_dir: Path, refs: list, rng: np.random.Generator):
    return join_parts(sample_rows_per_chip(work_dir, refs, rng))


def train_model(work_dir: Path, train_refs: list, val_refs: list, seed: int) -> lgb.Booster:
    rng = np.random.default_rng(seed)
    train_x, train_y = build_training_table(work_dir, train_refs, rng)
    val_x, val_y = build_training_table(work_dir, val_refs, rng)
    return fit_booster(train_x, train_y, val_x, val_y, seed)


def fit_booster(train_x: np.ndarray, train_y: np.ndarray, val_x: np.ndarray, val_y: np.ndarray, seed: int) -> lgb.Booster:
    # Treina a partir de tabelas já prontas (assim a curva de aprendizado monta a tabela uma vez só)
    names = feature_names()
    train_set = lgb.Dataset(train_x, label=train_y, feature_name=names)
    val_set = lgb.Dataset(val_x, label=val_y, reference=train_set)
    params = {
        "objective": "binary",
        "learning_rate": 0.05,
        "num_leaves": 63,
        # Folhas com poucos pixels decorariam o ruído dos rótulos
        "min_data_in_leaf": 200,
        "feature_fraction": 0.8,
        "bagging_fraction": 0.8,
        "bagging_freq": 1,
        "seed": seed,
        "verbosity": -1,
    }
    return lgb.train(
        params,
        train_set,
        num_boost_round=1000,
        valid_sets=[val_set],
        # Para quando a validação para de melhorar (evita decorar o treino)
        callbacks=[lgb.early_stopping(50, verbose=False)],
    )


def predict_probability(model: lgb.Booster, chip: Chip) -> np.ndarray:
    probability = model.predict(build_features(chip), num_iteration=model.best_iteration)
    return np.asarray(probability, dtype=np.float32).reshape(chip.height, chip.width)


def probabilities_for(model: lgb.Booster, work_dir: Path, refs: list):
    # Para cada recorte, a versão leve dele (sem as bandas) e o mapa de probabilidade do modelo.
    # Só isso fica na memória: é o que a escolha do limiar e a medição precisam.
    chips, probabilities = [], []
    for chip_id, kind in refs:
        full = load_chip(work_dir, chip_id, kind)
        probabilities.append(predict_probability(model, full))
        chips.append(without_bands(full))
    return chips, probabilities


def save_model(folder: Path, model: lgb.Booster, threshold: float) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    model.save_model(str(folder / "modelo_arvores.txt"), num_iteration=model.best_iteration)
    with open(folder / "limiar.json", "w", encoding="utf-8") as file:
        json.dump({"threshold": threshold, "features": feature_names(), "best_iteration": model.best_iteration}, file, indent=2)


def load_model(folder: Path):
    model = lgb.Booster(model_file=str(folder / "modelo_arvores.txt"))
    with open(folder / "limiar.json", encoding="utf-8") as file:
        return model, json.load(file)["threshold"]
