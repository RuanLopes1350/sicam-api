# Testes das ferramentas de diagnóstico, com recortes de mentira: 60 x 60 pixels, bloco de 20 x 20 desmatado.
import numpy as np
import pytest

from sicam_ml.dados import LABEL_IGNORE
from sicam_ml.diagnostico import (
    CATEGORY_NEIGHBOR_YEAR,
    CATEGORY_NO_CHANGE,
    CATEGORY_NOT_FOREST,
    CATEGORY_REAL_CHANGE,
    CATEGORY_TOUCHING,
    band_changes,
    bootstrap_pooled_iou,
    detectable_change,
    false_alarm_category,
    format_ratio,
    missed_pixel_counts,
    predicted_records,
    reference_records,
    size_class,
    stable_forest_limits,
    subset_refs,
    summarize_false_alarms,
    summarize_objects,
)
from tests.recortes_falsos import BLOCK, SIZE, make_chip, write_work_dir


def changed_mask(chip):
    # Só o bloco desmatado mudou de verdade
    changed = np.zeros((SIZE, SIZE), dtype=bool)
    changed[BLOCK] = True
    return changed


def test_subset_refs_keeps_both_kinds_and_is_repeatable():
    refs = [(f"pos-{index}", "positive") for index in range(10)] + [(f"neg-{index}", "negative") for index in range(4)]
    first = subset_refs(refs, 0.5, seed=1)
    assert sum(1 for _, kind in first if kind == "positive") == 5
    assert sum(1 for _, kind in first if kind == "negative") == 2
    assert first == subset_refs(refs, 0.5, seed=1)
    assert first != subset_refs(refs, 0.5, seed=2)


def test_subset_refs_always_keeps_at_least_one_of_each_kind_and_accepts_one_kind_only():
    assert len(subset_refs([("pos-1", "positive"), ("neg-1", "negative")], 0.01, seed=1)) == 2
    assert subset_refs([("pos-1", "positive")], 1.0, seed=1) == [("pos-1", "positive")]


def test_bootstrap_interval_contains_the_pooled_value():
    counts = [{"tp": 80, "fp": 10, "fn": 20}, {"tp": 60, "fp": 20, "fn": 20}, {"tp": 90, "fp": 5, "fn": 15}]
    low, high = bootstrap_pooled_iou(counts, 200, seed=1)
    assert low <= 230 / 330 <= high
    assert low < high


def test_size_class_uses_the_prodes_limit():
    assert size_class(50) == "menos de 1 ha"
    assert size_class(300) == "1 a 6,25 ha"
    assert size_class(700) == "6,25 ha ou mais"


def test_reference_records_report_coverage_and_change():
    chip = make_chip()
    covered = chip.ndvi_mask.astype(bool)
    record = reference_records(chip, covered, changed_mask(chip))[0]
    assert record["pixels"] == 400
    assert record["covered_fraction"] == 1.0
    assert record["changed_fraction"] == 1.0
    nothing = np.zeros((SIZE, SIZE), dtype=bool)
    assert reference_records(chip, nothing, nothing)[0]["covered_fraction"] == 0.0


def test_reference_records_skip_tiny_blobs_and_empty_labels():
    chip = make_chip()
    nothing = np.zeros((SIZE, SIZE), dtype=bool)
    chip.label[:] = 0
    chip.label[0:3, 0:3] = 1
    assert reference_records(chip, nothing, nothing) == []
    chip.label[:] = 0
    assert reference_records(chip, nothing, nothing) == []


def test_missed_pixel_counts_split_changed_and_unchanged():
    chip = make_chip()
    changed = changed_mask(chip)
    # Metade do bloco não mudou nada
    changed[20:30, 20:40] = False
    counts = missed_pixel_counts(chip, np.zeros((SIZE, SIZE), dtype=bool), changed)
    assert counts == {"reference": 400, "changed": 200, "missed": 400, "missed_changed": 200}


def test_predicted_records_and_summary_for_a_correct_blob():
    chip = make_chip()
    shown = chip.ndvi_mask.astype(bool)
    before = np.full((SIZE, SIZE), 0.8, dtype=np.float32)
    records = predicted_records(chip, shown, before, changed_mask(chip))
    assert len(records) == 1
    assert records[0]["inside_fraction"] == 1.0
    assert records[0]["false_pixels"] == 0
    assert false_alarm_category(records[0]) is None
    objects = summarize_objects(reference_records(chip, shown, changed_mask(chip)), records)
    assert objects["found"] == 1 and objects["touched"] == 1 and objects["predicted_right"] == 1
    assert objects["by_size"]["1 a 6,25 ha"] == {"total": 1, "found": 1}


def test_predicted_records_without_any_blob():
    chip = make_chip()
    before = np.full((SIZE, SIZE), 0.8, dtype=np.float32)
    assert predicted_records(chip, np.zeros((SIZE, SIZE), dtype=bool), before, changed_mask(chip)) == []


def blob_record(**changes) -> dict:
    record = {
        "kind": "positive", "pixels": 100, "inside_fraction": 0.0, "ignored_fraction": 0.0, "near_fraction": 0.0,
        "mean_before": 0.8, "changed_fraction": 1.0, "false_pixels": 100,
    }
    record.update(changes)
    return record


def test_false_alarm_categories_follow_the_rule_order():
    assert false_alarm_category(blob_record(ignored_fraction=0.6)) == CATEGORY_NEIGHBOR_YEAR
    assert false_alarm_category(blob_record(near_fraction=0.7)) == CATEGORY_TOUCHING
    assert false_alarm_category(blob_record(mean_before=0.4)) == CATEGORY_NOT_FOREST
    assert false_alarm_category(blob_record(changed_fraction=0.1)) == CATEGORY_NO_CHANGE
    assert false_alarm_category(blob_record()) == CATEGORY_REAL_CHANGE


def test_summarize_false_alarms_adds_hectares_and_sizes():
    summary = summarize_false_alarms([blob_record(), blob_record(pixels=800, false_pixels=800), blob_record(inside_fraction=0.9)])
    entry = summary[CATEGORY_REAL_CHANGE]
    assert entry["objects"] == 2
    assert abs(entry["hectares"] - 9.0) < 1e-9
    assert entry["by_size"] == {"menos de 1 ha": 0, "1 a 6,25 ha": 1, "6,25 ha ou mais": 1}


def test_ignored_pixels_are_not_counted_as_false_alarm():
    chip = make_chip(with_clearing=False)
    before = np.full((SIZE, SIZE), 0.8, dtype=np.float32)
    chip.label[BLOCK] = LABEL_IGNORE
    shown = np.zeros((SIZE, SIZE), dtype=bool)
    shown[BLOCK] = True
    record = predicted_records(chip, shown, before, changed_mask(chip))[0]
    assert record["ignored_fraction"] == 1.0
    assert record["false_pixels"] == 0


def test_format_ratio():
    assert format_ratio(1, 4) == "1 de 4 (25%)"
    assert format_ratio(0, 0) == "-"


def test_band_changes_stable_limits_and_detectable_change(tmp_path):
    # Recorte positivo (o bloco muda) e negativo (nada muda): os limites vêm só do negativo
    positive = make_chip("pos-1", "positive")
    negative = make_chip("neg-1", "negative", with_clearing=False)
    write_work_dir(tmp_path, {"train": [positive, negative], "val": []})
    from sicam_ml.tensores import prepare_chip

    prepare_chip(tmp_path, "pos-1", "positive")
    prepare_chip(tmp_path, "neg-1", "negative")

    changes = band_changes(tmp_path, "pos-1")
    assert changes["nbr_change"][BLOCK].mean() < -0.3
    assert changes["swir1_change"][BLOCK].mean() > 0.1
    assert changes["ndvi_before"][0, 0] > 0.8

    limits = stable_forest_limits(tmp_path, [("pos-1", "positive"), ("neg-1", "negative")], seed=1)
    assert abs(limits["nbr"]) < 0.05 and abs(limits["swir1"]) < 0.05
    changed = detectable_change(changes, limits)
    assert changed[BLOCK].all()
    assert changed.sum() < 0.2 * SIZE * SIZE


def test_stable_limits_fail_clearly_without_any_stable_pixel(tmp_path):
    negative = make_chip("neg-1", "negative", with_clearing=False)
    write_work_dir(tmp_path, {"train": [negative], "val": []})
    from sicam_ml.tensores import prepare_chip

    prepare_chip(tmp_path, "neg-1", "negative")
    # Rótulo 255 em todo o recorte: nenhum pixel serve para medir a mata estável
    negative_label = np.full((SIZE, SIZE), LABEL_IGNORE, dtype=np.uint8)
    negative_label.tofile(tmp_path / "cache" / "neg-1" / "rotulo.u8")
    with pytest.raises(ValueError, match="mata estável"):
        stable_forest_limits(tmp_path, [("neg-1", "negative")], seed=1)
