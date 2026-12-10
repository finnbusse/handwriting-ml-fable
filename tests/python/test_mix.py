"""A shared base of many writers (hw/mix.py, hw/train.py --mix) and the panel
study (scripts/panel_study.py).

    python -m pytest tests/python/test_mix.py -q

Everything runs on synthetic recordings or on a BRUSH-format cache made from
the main writer's own lines; no BRUSH data is in the repository.  The end-to-
end test needs data_cache and the base model and is skipped without them.
"""
import argparse
import collections
import json
import os
import subprocess
import sys

import numpy as np
import pytest

from hw import brush, dataset, mix, panel, sources
from hw.ink import Ink

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
PANEL = os.path.join(ROOT, "data", "panels", "brush12.json")


def tiny_cache(tmp_path, writers=(2, 3, 4, 12), n=3):
    """A BRUSH-format cache with a few lines per writer (only the list of
    writers and their files matter here)."""
    lines = []
    for w in writers:
        for sid in range(n):
            pts = np.column_stack([np.arange(8.0), np.zeros(8), (np.arange(8) % 4 == 3).astype(float)])
            lines.append((w, sid, "a line", pts, np.eye(6)[np.arange(8) % 6]))
    out = str(tmp_path / "bcache")
    brush.prepare(None, out, lines=lines)
    return out


def write(tmp_path, name, obj):
    p = tmp_path / name
    p.write_text(json.dumps(obj))
    return str(p)


# ------------------------------------------------------------------ the mix file
@pytest.mark.parametrize("bad, message", [
    ({}, "groups"),
    ({"groups": [{"name": "a", "writers": ["b2"]}]}, "share > 0"),
    ({"groups": [{"name": "a", "writers": ["b2"], "share": 1}, {"name": "a", "writers": ["b3"], "share": 1}]},
     "used twice"),
    ({"groups": [{"name": "a", "writers": "brush-all-but-panel", "share": 1}]}, "needs \"panel\""),
    ({"groups": [{"name": "a", "writers": "everyone", "share": 1}]}, "list of names"),
    ({"groups": [{"name": "a", "writers": ["b2"], "share": 1, "shares": 2}]}, "unknown keys"),
    ({"groups": [{"name": "a", "writers": ["b2"], "share": 1, "special_share": 1.5}]}, "between 0 and 1"),
])
def test_a_bad_mix_file_is_refused(tmp_path, bad, message):
    with pytest.raises(ValueError, match=message):
        mix.load(write(tmp_path, "mix.json", bad))


def test_resolve_spells_out_the_writers(tmp_path):
    cache = tiny_cache(tmp_path, writers=(1, 2, 3, 4, 12))
    m = mix.load(write(tmp_path, "mix.json", {"groups": [
        {"name": "brush", "writers": "brush-all-but-panel", "panel": PANEL, "exclude": ["b3"], "share": 3},
        {"name": "finn", "writers": ["finn"], "share": 1, "special_share": 0.2}]}))
    g = mix.resolve(m, cache)
    # b1 and b12 are on the panel, b3 is excluded; the shares are scaled to add up to 1
    assert g[0]["writers"] == ["b2", "b4"] and g[0]["share"] == 0.75 and g[1]["share"] == 0.25
    assert g[0]["special_share"] is None and g[1]["special_share"] == 0.2
    assert g[0]["val_real_items"] == mix.VAL_REAL_ITEMS
    with pytest.raises(ValueError, match="needs --brush-cache"):
        mix.resolve(m, None)
    two = mix.load(write(tmp_path, "two.json", {"groups": [{"name": "a", "writers": ["b2"], "share": 1},
                                                           {"name": "b", "writers": ["b2", "b4"], "share": 1}]}))
    with pytest.raises(ValueError, match="in group a and in group b"):
        mix.resolve(two, cache)
    gone = mix.load(write(tmp_path, "gone.json", {"groups": [{"name": "a", "writers": ["b9"], "share": 1}]}))
    with pytest.raises(ValueError, match="no writer b9"):
        mix.resolve(gone, cache)
    assert set(panel.writers(PANEL)) <= set(mix.panel_writers())


def test_allocate_adds_up():
    for n, shares in ((48, [0.7, 0.3]), (960, [0.7, 0.3]), (7, [1 / 3] * 3), (5, [0.5, 0.25, 0.25])):
        out = mix.allocate(n, shares)
        assert sum(out) == n and all(abs(o - n * s) < 1 for o, s in zip(out, shares))


# ------------------------------------------------------------------ hw.train --mix options
@pytest.mark.parametrize("argv, message", [
    (["--mix", "PANELMIX", "--brush-cache", "CACHE"], "b1, b12 are writers of a test panel"),
    (["--mix", "MIX", "--brush-cache", "CACHE", "--writer", "b2"], "leave out --writer"),
    (["--mix", "MIX", "--brush-cache", "CACHE", "--limit-lines", "3"], "leave out --limit-lines"),
    (["--mix", "MIX", "--brush-cache", "CACHE", "--train-all"], "leave out --train-all"),
    (["--mix", "MIX"], "needs --brush-cache"),
    (["--mix", "MISSING", "--brush-cache", "CACHE"], "--mix"),
])
def test_bad_mix_options_stop_before_the_data(argv, message, tmp_path, monkeypatch, capsys):
    from hw import train
    cache = tiny_cache(tmp_path, writers=(1, 2, 4, 12))
    names = {"CACHE": cache, "MISSING": str(tmp_path / "nope.json"),
             "MIX": write(tmp_path, "mix.json", {"groups": [
                 {"name": "brush", "writers": "brush-all-but-panel", "panel": PANEL, "share": 1}]}),
             "PANELMIX": write(tmp_path, "pmix.json", {"groups": [
                 {"name": "brush", "writers": ["b2", "b12", "b1"], "share": 1}]})}
    monkeypatch.setattr(train, "load_mix", lambda *a, **k: pytest.fail("the data was prepared"))
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch"] + [names.get(a, a) for a in argv])
    assert message in capsys.readouterr().err


def test_panel_writers_only_with_allow_panel_writers(tmp_path, monkeypatch):
    import torch
    from hw import train

    class Stop(Exception):
        pass
    seen = {}

    def stop(groups, args, *a, **k):
        seen.update(groups=groups, args=args)
        raise Stop
    cache = tiny_cache(tmp_path)
    base = tmp_path / "base"
    base.mkdir()
    (base / "stats.json").write_text("{}")
    monkeypatch.setattr(train, "load_mix", stop)
    monkeypatch.setattr(train, "ensure_base", lambda d: None)
    monkeypatch.setattr(train, "build_model", lambda d, c: (torch.nn.Linear(1, 1), {"mu": [0, 0, 0], "std": [1, 1, 1]}))
    m = write(tmp_path, "mix.json", {"groups": [{"name": "a", "writers": ["b2", "b12"], "share": 1}]})
    with pytest.raises(Stop):
        train.main(["--out", str(tmp_path / "run"), "--base", str(base), "--no-fetch", "--brush-cache", cache,
                    "--mix", m, "--allow-panel-writers"])
    assert seen["groups"][0]["writers"] == ["b2", "b12"]
    assert seen["args"].lines_only is True and seen["args"].no_legacy is True


# ------------------------------------------------------------------ preparing and drawing
def synthetic_line(writer, k):
    return Ink(np.array([[0.0, 0.0, 0.0], [1.0, -1.0, 1.0]]), text=f"Haus Baum {k}", id=f"{writer}-{k:02d}",
               source="brush" if brush.is_writer(writer) else "handwriting-fable", kind="line",
               meta={"created_at": f"2026-11-01T10:{k:02d}:00Z", "session": writer})


def test_prepare_writer_fits_on_the_writers_own_training_lines(monkeypatch):
    from hw import train
    raw = [synthetic_line("b2", k) for k in range(60)]
    calls = []
    monkeypatch.setattr(train.sources, "load_all", lambda *a, writer=None, **k: [r for r in raw] if writer == "b2" else [])
    monkeypatch.setattr(dataset, "apply_exclusions", lambda r, ex: (r, {}))

    def prepare(rs, *a, fit=None, **k):
        calls.append(({r.id for r in rs}, None if fit is None else set(fit)))
        return [r for r in rs if r.id != "b2-59"], {"counts": {}, "xh_model": 90.0}
    monkeypatch.setattr(dataset, "calibrate_cached", prepare)
    inks, report, held, got = train.prepare_writer("b2", "cache", {}, None, False, "letters", "blend", "bc")
    _, val = dataset.split([r for r in raw if r.id != "b2-59"])
    want = {i.id for i in val}
    assert held == want and len(held) == 5                           # what a single-writer run holds out
    assert calls[0][1] is None and calls[1][1] == {r.id for r in raw} - want   # fitted on the rest only
    assert report["data_snapshot"]["recordings"] == 60 and got == raw
    assert report["dropped_ids"] == ["b2-59"] and report["dropped_held_out"] == []


class FakeCorpus:
    def __init__(self, writer, n_val=7):
        self.writer = writer
        self.val_lines = [f"{writer}-v{k}" for k in range(n_val)]
        self.val_real = [f"{writer}-r{k}" for k in range(n_val)]
        self.val_composed = [f"{writer}-c{k}" for k in range(3)]
        self.train_real = [f"{writer}-t"]
        self.counts = {"train_lines": 10, "val_lines": n_val}
        self.gap = (1.5, 0.3)
        self.calls = []

    def epoch(self, n, real_share, max_repeat=6, n_real=None):
        self.calls.append(n)
        self.last_real = round(n * real_share) if n_real is None else n_real
        return [(self.writer, k) for k in range(n)]

    def encode(self, ink, augment):
        return (ink, augment)


def test_mix_corpus_draws_by_share_and_lets_writers_take_turns():
    from hw.train import MixCorpus
    groups = [{"name": "brush", "share": 0.7, "writers": ["b2", "b3", "b4"], "val_real_items": 5,
               "val_composed_items": 4},
              {"name": "finn", "share": 0.3, "writers": ["finn"], "val_real_items": 100, "val_composed_items": 2}]
    cs = {w: FakeCorpus(w) for w in ("b2", "b3", "b4", "finn")}
    m = MixCorpus(groups, cs, seed=1)
    got = collections.Counter()
    for _ in range(10):
        items = m.epoch(48, 0.7)
        assert len(items) == 48
        assert m.last_by_group["brush"]["items"] == 34 and m.last_by_group["finn"]["items"] == 14
        got.update(w for w, _ in items)
    assert got["finn"] == 140 and sorted(got[w] for w in ("b2", "b3", "b4")) == [113, 113, 114]
    v = m.validation_groups()
    real, comp = v["brush"]
    # taken from the writers in turn, at most the group's numbers; encoded by each writer's own corpus
    assert [r for r, _ in real] == ["b2-r0", "b3-r0", "b4-r0", "b2-r1", "b3-r1"] and len(comp) == 4
    assert len(v["finn"][0]) == 7 and len(v["finn"][1]) == 2
    # the pictures of a run never show BRUSH ink: only the capture-app writer's pieces
    assert m.val_real == cs["finn"].val_real and m.train_real == cs["finn"].train_real
    assert m.counts["writers"] == 4 and len(m.val_lines) == 28


def test_load_mix_keeps_each_writers_recipe(monkeypatch):
    from hw import train
    made = {}

    class Recorder:
        def __init__(self, inks, report, *a, special_share=None, held_out=None, val_composed_n=None, **k):
            w = inks[0].id.split("-")[0]
            made[w] = dict(special_share=special_share, held_out=held_out, val_composed_n=val_composed_n,
                           xh_model=report["xh_model"])
            self.val_lines, self.val_real, self.val_composed, self.train_real = [], [], [], []
            self.counts = {"train_lines": 1, "val_lines": 0}
            self.gap = (1.0, 0.2)

    def prepare(w, *a, **k):
        inks = [synthetic_line(w, k) for k in range(3)]
        rep = {"xh_model": {"b2": 80.0, "b3": 100.0, "finn": 93.0}[w], "step_xh": 0.15, "tall_ratio": 2.4,
               "counts": {"x": 3}, "excluded": {}, "data_snapshot": {}, "dropped_held_out": [], "dropped_ids": [],
               "panel_texts_left_out": 0}
        return inks, rep, {inks[0].id}, inks
    monkeypatch.setattr(train, "prepare_writer", prepare)
    monkeypatch.setattr(train, "Corpus", Recorder)
    args = argparse.Namespace(cache="c", no_fetch=True, calibration="letters", line_size="blend", brush_cache="bc",
                              level_words=False, special_share=0.3, seed=0, window_chars=[20, 44], max_points=700,
                              augment=[1, 1], dot_weight=4.0, mix="m.json")
    groups = [{"name": "brush", "share": 0.7, "writers": ["b2", "b3"], "special_share": None,
               "val_real_items": 240, "val_composed_items": 80},
              {"name": "finn", "share": 0.3, "writers": ["finn"], "special_share": None,
               "val_real_items": 240, "val_composed_items": 80}]
    corpus, report, meta = train.load_mix(groups, args, {}, None, None, [0, 0, 0], [1, 1, 1])
    # BRUSH writers draw no extra symbol words; the capture-app writer keeps --special-share
    assert made["b2"]["special_share"] == 0.0 and made["finn"]["special_share"] == 0.3
    assert made["b2"]["held_out"] == {"b2-00"} and made["b2"]["xh_model"] == 80.0     # the writer's own preparation
    assert made["b2"]["val_composed_n"] == 40 and made["finn"]["val_composed_n"] == 80
    assert report["xh_model"] == 93.0                                                 # median over the writers
    assert [g["n_writers"] for g in meta["groups"]] == [2, 1] and meta["writers"]["b3"]["xh_model"] == 100.0


# ------------------------------------------------------------------ panel_study
def test_plan_writes_cells_and_balanced_shards(tmp_path):
    import panel_study
    out = tmp_path / "plan.json"
    panel_study.plan(["--study", "s1", "--bases", "base=artifacts/base", "mix=hf:experiments/mix1/best",
                      "--methods", "none", "full", "lora8", "--pool", "20", "50", "100", "--seeds", "0", "1",
                      "--train-args", "--epochs 20", "--method-args", "lora=--lr 2e-3", "--shards", "4",
                      "--out", str(out)])
    p = json.loads(out.read_text())
    cells = {c["name"]: c for c in p["cells"]}
    # 12 writers x 2 bases x (none once + 2 trained methods x 2 seeds) x 3 N
    assert len(cells) == 12 * 2 * 5 * 3
    c = cells["b12-mix-lora8-n20-s1"]
    assert c["base"] == "hf:experiments/mix1/best" and c["rank"] == 8 and c["train_args"] == [
        "--epochs", "20", "--lr", "2e-3"]
    assert cells["b12-base-none-n50-s0"]["train_args"] == [] and "b12-base-none-n50-s1" not in cells
    assert sorted(n for s in p["shards"] for n in s) == sorted(cells)
    assert max(p["shard_minutes"]) - min(p["shard_minutes"]) <= 90       # about equal cost
    with pytest.raises(SystemExit):
        panel_study.plan(["--study", "s", "--bases", "artifacts/base", "--out", str(out)])


def test_cells_are_checked():
    import panel_study
    c = panel_study.check_cell({"writer": "b12", "base": "artifacts/base", "method": "lora", "pool": 20,
                                "train_args": "--lr 2e-3"}, PANEL)
    assert c["name"] == "b12-base-lora8-n20-s0" and c["train_args"] == ["--lr", "2e-3"]
    for bad in ({"writer": "b2", "base": "x", "method": "full", "pool": 20},          # not on the panel
                {"writer": "b12", "base": "x", "method": "half", "pool": 20},
                {"writer": "b12", "base": "x", "method": "full", "pool": 101},
                {"writer": "b12", "method": "full", "pool": 20}):
        with pytest.raises(ValueError):
            panel_study.check_cell(bad, PANEL)
    assert panel_study.base_tag("hf:experiments/mix1/best") == "mix1"


def test_a_cell_folder_holds_only_numbers_the_adapter_and_generated_ink(tmp_path, monkeypatch, capsys):
    """run with the training, the evaluation and the held-out score faked: the
    cell folder gets exactly the allowed files (no real_vs_model sheet, no
    model), rows.jsonl gets the row, and a second run skips the cell."""
    import panel_study
    for name in ("HF_TOKEN", "HUGGINGFACE_ACCESS_TOKEN"):      # never part of a failure report
        monkeypatch.delenv(name, raising=False)
    cache = tiny_cache(tmp_path, writers=(12,))
    base = tmp_path / "base"
    base.mkdir()
    (base / "model.pt").write_bytes(b"x")
    (base / "stats.json").write_text("{}")
    (base / "meta.json").write_text("{}")                                  # a base that never saw b12

    def fake_run(argv, check=False, env=None, cwd=None, stdout=None, stderr=None, **k):
        if argv[0] == "git":
            return subprocess.CompletedProcess(argv, 0, stdout="abc123\n")
        if "hw.train" in argv:
            out = argv[argv.index("--out") + 1]
            os.makedirs(os.path.join(out, "best"))
            json.dump([{"epoch": 0}, {"epoch": 1, "val_real": -2.0, "grad_norm": 1.5, "clipped": 0.0,
                                      "real_items": 30}], open(os.path.join(out, "history.json"), "w"))
            json.dump({"epoch": 1, "adapter": {"params": 10, "bytes_float32": 40}},
                      open(os.path.join(out, "best", "meta.json"), "w"))
            open(os.path.join(out, "best", "adapter.pt"), "wb").write(b"a" * 40)
            open(os.path.join(out, "best", "model.pt"), "wb").write(b"m" * 100)
            assert "--init" in argv and argv[argv.index("--pool") + 1] == "20" and "--adapter" in argv
        else:
            assert "--no-real-sheet" in argv and argv[argv.index("--panel") + 1].endswith("brush12.json")
            out = argv[argv.index("--out") + 1]
            os.makedirs(out)
            json.dump({"model": "/x", "first_try": 0.7, "drift": 0.1, "dots": 0.9, "delivered_faulty": 0.05,
                       "style": {"slant_deg": -1.0}}, open(os.path.join(out, "metrics.json"), "w"))
            for s in ("common", "rare", "umlauts", "prose", "real_vs_model"):
                open(os.path.join(out, f"{s}.png"), "wb").write(b"png")
        return subprocess.CompletedProcess(argv, 0)
    monkeypatch.setattr(panel_study.subprocess, "run", fake_run)
    monkeypatch.setattr(panel_study, "held_out_score",
                        lambda m, c, a, s: {"nll": -2.1, "nll_spread": -2.2, "spread": 0.1, "pieces": 30,
                                            "points": 9000, "lines": 30})
    monkeypatch.setattr("hw.base.ensure_base", lambda d: d)
    cells = write(tmp_path, "cells.json", [{"writer": "b12", "base": str(base), "base_tag": "b0", "method": "lora",
                                            "rank": 4, "pool": 20, "train_args": ["--epochs", "1"]}])
    argv = ["run", "--cells", cells, "--study", "t", "--root", str(tmp_path / "out"), "--brush-cache", cache,
            "--base", str(base), "--no-fetch"]
    assert panel_study.main(argv) == 0
    folder = tmp_path / "out" / "t" / "b12-b0-lora4-n20-s0"
    files = sorted(str(p.relative_to(folder)) for p in folder.rglob("*") if p.is_file())
    assert files == ["adapter.pt", "history.json", "metrics.json", "sheets/common.png", "sheets/prose.png",
                     "sheets/rare.png", "sheets/umlauts.png"]
    row = json.loads((folder / "metrics.json").read_text())
    assert row["heldout_nll"] == -2.1 and row["adapter_file_bytes"] == 40 and row["grad_norm_last"] == 1.5
    assert row["evaluate"]["first_try"] == 0.7 and "model" not in row["evaluate"] and row["style"] == "mixed"
    assert row["code"] == "abc123" and row["minutes"]["total"] >= 0
    assert not (tmp_path / "out" / "t" / "_work" / "b12-b0-lora4-n20-s0").exists()
    assert len((tmp_path / "out" / "t" / "rows.jsonl").read_text().splitlines()) == 1
    capsys.readouterr()
    assert panel_study.main(argv) == 0                                     # a second run continues: nothing to do
    assert "already done here, skipped" in capsys.readouterr().out
    (folder / "sheets" / "real_vs_model.png").write_bytes(b"png")          # never uploaded
    with pytest.raises(RuntimeError, match="real_vs_model"):
        panel_study.check_upload(str(folder))


# ------------------------------------------------------------------ end to end
def have_data():
    return (os.path.isdir(os.path.join(ROOT, "data_cache", "finnbusse__handwriting-fable"))
            and os.path.exists(os.path.join(ROOT, "artifacts", "base", "model.pt")))


def scratch_cache(tmp_path):
    cache = tmp_path / "cache"
    cache.mkdir()
    for d in os.listdir(os.path.join(ROOT, "data_cache")):
        if d.startswith("finnbusse__"):
            os.symlink(os.path.join(ROOT, "data_cache", d), cache / d)
    return str(cache)


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_mix_base_then_an_adapter_on_it(tmp_path, monkeypatch):
    """The main writer's lines, stored as three BRUSH-format writers: b7 and b8
    train a tiny shared base, b9 (on a panel) gets a LoRA adapter on it with
    --init, and both models are scored on the same held-out points."""
    from hw import train
    from hw.charset import DEFAULT_CHARSET, Charset

    monkeypatch.chdir(ROOT)
    cache = scratch_cache(tmp_path)
    own = sources.load_all(cache, fetch=False, writer="finn", legacy=False, lines_only=True)
    own = sorted(own, key=lambda i: (i.meta["created_at"], i.id))[:150]
    lines = []
    for k, ink in enumerate(own):
        w, sid = 7 + k // 50, k % 50
        pts = ink.points.astype(np.float64)
        lines.append((w, sid, ink.text, pts, np.eye(len(ink.text))[np.arange(len(pts)) % len(ink.text)]))
    bcache = str(tmp_path / "brush")
    brush.prepare(None, bcache, lines=lines)
    usable = [i.id for i in brush.load_writer(bcache, "b9")]
    pnl = write(tmp_path, "panel.json", {"writers": [{"writer": "b9", "pool": usable[:20], "held_out": usable[-8:]}]})
    m = write(tmp_path, "mix.json", {"groups": [{"name": "one", "writers": ["b7"], "share": 0.6},
                                                {"name": "two", "writers": ["b8"], "share": 0.4,
                                                 "val_real_items": 3}]})
    base = str(tmp_path / "mixbase")
    small = ["--epochs", "1", "--epoch-items", "6", "--batch", "3", "--sample-every", "0", "--threads", "2"]
    train.main(["--out", base, "--cache", cache, "--no-fetch", "--brush-cache", bcache, "--mix", m] + small)
    meta = json.load(open(os.path.join(base, "best", "meta.json"), encoding="utf-8"))
    assert meta["writer"] == "mix" and [g["writers"] for g in meta["mix"]["groups"]] == [["b7"], ["b8"]]
    assert meta["xh_model"] == float(np.median([meta["mix"]["writers"][w]["xh_model"] for w in ("b7", "b8")]))
    counts = {g["name"]: g["counts"] for g in meta["mix"]["groups"]}
    for w, name in (("b7", "one"), ("b8", "two")):
        assert len([i for i in meta["held_out_line_ids"] if i.startswith(f"brush-{w}-")]) == counts[name]["val_lines"]
    hist = json.load(open(os.path.join(base, "history.json")))
    last = hist[-1]["groups"]
    assert set(last) == {"one", "two"} and last["one"]["items"] == 4 and last["two"]["items"] == 2
    assert last["two"]["val_items"][0] == min(3, counts["two"]["val_real_pieces"])
    # 50 German lines of one writer leave few lines without a rare character to hold out (dataset.split): a group
    # without held-out lines scores NaN and is left out of the mix's value
    have = [n for n in ("one", "two") if counts[n]["val_real_pieces"]]
    assert have and all(np.isnan(last[n]["val_real"]) for n in last if n not in have)
    if have == ["two"]:
        assert hist[-1]["val_real"] == last["two"]["val_real"]

    run = str(tmp_path / "adapter")
    train.main(["--out", run, "--cache", cache, "--no-fetch", "--brush-cache", bcache, "--writer", "b9",
                "--panel", pnl, "--pool", "20", "--init", os.path.join(base, "best"), "--adapter", "lora",
                "--lora-rank", "2", "--adapter-extra", "bias", "--new-char-boost", "1", "--lr", "2e-3"] + small)
    am = json.load(open(os.path.join(run, "best", "meta.json"), encoding="utf-8"))
    assert am["adapter"]["extras"] == ["bias"] and am["adapter"]["base"]["dir"] == os.path.normpath(
        os.path.join(base, "best"))
    # the base's writers go on with the adapter: it can never be tested on one of them (scripts/evaluate.py)
    assert am["base_writers"] == ["b7", "b8"] and meta["mix"]["panel_texts_left_out"] == 0

    stats = json.load(open(os.path.join(ROOT, "artifacts", "base", "stats.json")))
    pool, held = panel.lines(pnl, "b9", 20)
    inks, report = train.load_corpus_inks(cache, stats, None, False, writer="b9", legacy=False, lines_only=True,
                                          calibration="letters", line_size="blend", limit_ids=pool,
                                          held_out_ids=held, brush_cache=bcache)
    assert report["xh_model"] == am["xh_model"]                    # the cell's preparation is the training's
    cs = Charset(DEFAULT_CHARSET)
    scores = []
    for d in (os.path.join(ROOT, "artifacts", "base"), os.path.join(base, "best"), os.path.join(run, "best")):
        model, mm = train.build_model(d, cs)
        scores.append(train.score_held_out(model, inks, report, set(held), cs, mm["mu"], mm["std"]))
    assert len({(s["pieces"], s["points"], s["lines"]) for s in scores}) == 1 and scores[0]["lines"] == 8
    assert all(np.isfinite(s["nll"]) and s["nll_spread"] <= s["nll"] for s in scores)


def test_panel_workflow_is_manual_and_keeps_brush_private():
    yaml = pytest.importorskip("yaml")
    path = os.path.join(ROOT, ".github", "workflows", "panel.yml")
    text = open(path, encoding="utf-8").read()
    wf = yaml.safe_load(text)
    on = wf.get("on", wf.get(True))
    assert list(on) == ["workflow_dispatch"]                               # no schedule, no push
    assert set(on["workflow_dispatch"]["inputs"]) == {"mode", "study", "spec", "code_ref"}
    for name in ("cells", "base"):
        job = wf["jobs"][name]
        assert job["timeout-minutes"] == 330
        assert [s["env"]["HF_TOKEN"] for s in job["steps"] if "HF_TOKEN" in (s.get("env") or {})] == [
            "${{ secrets.HF_TOKEN }}"]
        steps = " ".join(json.dumps(s) for s in job["steps"])
        assert "brush_prepare.py --download --dir \\\"$RUNNER_TEMP/brush\\\"" in steps
        assert "--cache \\\"$RUNNER_TEMP/data_cache\\\"" in steps
    # nothing of BRUSH may leave the runner through GitHub: no artifacts, no Actions cache
    uses = [s.get("uses", "") for job in wf["jobs"].values() for s in job["steps"]]
    assert not [u for u in uses if "upload-artifact" in u or u.startswith("actions/cache")]
    assert "KEIN actions/cache" in text                                    # and the header says why
    # inputs reach the shell only through environment variables
    for job in wf["jobs"].values():
        for step in job["steps"]:
            assert "inputs." not in step.get("run", "")
