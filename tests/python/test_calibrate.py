"""hw/calibrate.py: the choice of the sampling setting and what reaches the browser."""
import json

import torch

from hw import calibrate, export
from hw.charset import BASE_CHARSET, Charset
from hw.model import SynthesisNetwork
from hw.sampling import Synthesizer


def row(bias, mode, clean):
    return {"bias": bias, "bias_mode": mode, "clean": clean}


def test_the_default_stays_unless_a_candidate_is_clearly_cleaner():
    rows = [row(0.4, "both", 0.80), row(0.4, "spread", 0.83), row(0.8, "spread", 0.84)]
    assert calibrate.choose(rows) == calibrate.DEFAULT                      # within the margin: noise
    rows[1]["clean"] = 0.90
    assert calibrate.choose(rows) == {"bias": 0.4, "bias_mode": "spread"}
    rows[2]["clean"] = 0.90                                                 # a tie: the one listed first
    assert calibrate.choose(rows) == {"bias": 0.4, "bias_mode": "spread"}
    assert calibrate.choose([]) == calibrate.DEFAULT
    assert calibrate.choose(rows[1:]) == {"bias": 0.4, "bias_mode": "spread"}   # no default row: the cleanest


def test_settings_of_a_model_without_calibration_are_the_defaults():
    assert calibrate.settings_of({}) == {}
    assert calibrate.settings_of({"sampling": {"bias": 0.8, "bias_mode": "spread"}}) == {"bias": 0.8, "bias_mode": "spread"}
    assert calibrate.settings_of({"sampling": {"bias_mode": "weights"}}) == {}


def tiny():
    torch.manual_seed(0)
    cs = Charset(BASE_CHARSET)
    return Synthesizer(SynthesisNetwork(cs.size), cs, [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], {"xh_model": 100.0})


def test_measure_counts_first_attempts_and_refuses_unknown_modes():
    syn = tiny()
    m = calibrate.measure(syn, ["ab", "cd"], 0.4, "spread", seeds=(1,))
    assert m["pieces"] == 2 and 0.0 <= m["clean"] <= m["ok"] <= 1.0 and m["bias_mode"] == "spread"
    try:
        calibrate.measure(syn, ["ab"], 0.4, "weights", seeds=(1,))
    except ValueError:
        pass
    else:
        raise AssertionError("an unknown bias mode was accepted")


def test_export_names_the_bias_mode_only_for_a_calibrated_model(tmp_path):
    syn = tiny()
    plain, cal = tmp_path / "plain", tmp_path / "cal"
    syn.save(str(plain))
    syn.save(str(cal), {"sampling": {"bias": 0.4, "bias_mode": "spread"}})
    export.export(str(plain), str(tmp_path / "plain_web"))
    export.export(str(cal), str(tmp_path / "cal_web"))
    a = json.load(open(tmp_path / "plain_web" / "model.json"))
    b = json.load(open(tmp_path / "cal_web" / "model.json"))
    assert "bias_mode" not in a and "sampling" not in a
    assert b["bias_mode"] == "spread" and b["sampling"]["bias"] == 0.4
