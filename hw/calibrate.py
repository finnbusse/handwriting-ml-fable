"""Per-person sampling calibration: after training, without any more training.

The legibility setting (bias) acts in one of two ways when a model writes
(hw/model.py: BIAS_MODES).  Which one writes cleaner depends on the hand: a
fast cursive gains a lot from "spread", a calm print hand nothing.  `calibrate`
writes a fixed set of texts under a few candidate settings, counts the first
attempts that pass the quality gate with all their dots, and returns the
choice; hw/train.py (--calibrate-sampling) stores it in the model's meta as
"sampling" and measures the letter-size table (hw/page.py: measure_size) under
the chosen mode, so the page layout scales words by the right table.

The browser engine reads the mode from model.json ("bias_mode", written by
hw/export.py) and applies it in Run.step (web/js/engine/engine.js).
"""
from __future__ import annotations

import numpy as np

from .model import BIAS_MODES

DEFAULT = {"bias": 0.4, "bias_mode": "both"}                    # what every model is written with today
CANDIDATES = ((0.4, "both"), (0.4, "spread"), (0.8, "spread"))
# A candidate replaces the default only if it writes this share of the pieces
# more cleanly at the first attempt.  The share of clean first attempts of one
# model moves by 0.01 to 0.03 between two sampling seeds on 133 pieces
# (scripts/evaluate.py), so anything smaller is noise.
MARGIN = 0.04
SEEDS = (7, 8, 9, 10)


def measure(syn, texts: list[str], bias: float, bias_mode: str, seeds=SEEDS) -> dict:
    """First attempts of `texts` under one setting: the share that passed the
    gate (ok), that also set every dot (clean), and the median points per
    letter (a hand written too slowly has too many)."""
    if bias_mode not in BIAS_MODES:
        raise ValueError(f"bias_mode: one of {', '.join(BIAS_MODES)}, not {bias_mode!r}")
    ok, clean, ppl = [], [], []
    for seed in seeds:
        for ink in syn.write(texts, bias=float(bias), seed=int(seed), tries=1, bias_mode=bias_mode):
            ok.append(bool(ink.meta["ok"]))
            clean.append(bool(ink.meta["ok"]) and ink.meta["missing_dots"] == 0)
            ppl.append(len(ink.points) / max(len(ink.text.replace(" ", "")), 1))
    return {"bias": float(bias), "bias_mode": bias_mode, "pieces": len(ok), "ok": round(float(np.mean(ok)), 4),
            "clean": round(float(np.mean(clean)), 4), "points_per_letter": round(float(np.median(ppl)), 2)}


def choose(rows: list[dict], margin: float = MARGIN, default: dict = DEFAULT) -> dict:
    """The setting to write with: the default unless another candidate is
    cleaner by more than `margin`; among those the cleanest, at a tie the one
    listed first.  Without a row for the default the cleanest row wins."""
    same = lambda r: r["bias"] == default["bias"] and r["bias_mode"] == default["bias_mode"]
    base = next((r for r in rows if same(r)), None)
    if not rows:
        return dict(default)
    best = max(rows, key=lambda r: r["clean"])                  # max keeps the first of equals
    if base is not None and best["clean"] - base["clean"] <= margin:
        best = base
    return {"bias": best["bias"], "bias_mode": best["bias_mode"]}


def calibrate(syn, texts: list[str] | None = None, candidates=CANDIDATES, seeds=SEEDS, margin: float = MARGIN) -> dict:
    """{"bias", "bias_mode", "margin", "measured": [one row per candidate]}."""
    if texts is None:
        from .page import SIZE_TEXTS as texts
    rows = [measure(syn, list(texts), b, m, seeds) for b, m in candidates]
    return dict(choose(rows, margin), margin=margin, measured=rows)


def settings_of(meta: dict) -> dict:
    """Keyword arguments for Synthesizer.write of a model with this meta: its
    calibrated setting, or nothing (the defaults) for a model without one."""
    s = meta.get("sampling") or {}
    out = {}
    if s.get("bias_mode") in BIAS_MODES:
        out["bias_mode"] = s["bias_mode"]
    if isinstance(s.get("bias"), (int, float)):
        out["bias"] = float(s["bias"])
    return out
