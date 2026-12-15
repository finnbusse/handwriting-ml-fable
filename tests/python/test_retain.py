"""Keeping what the base can write while adapting to one writer: rehearsal of
the base's writers (hw.train --replay) and the pull of an adapter towards the
base (--adapter-decay).  Both are off by default."""
import json
import os

import numpy as np
import pytest
import torch

from hw import brush, lora, train

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PANEL = os.path.join(ROOT, "data", "panels", "brush12.json")


def tiny_cache(tmp_path, writers=(1, 2, 3, 4, 5, 12), n=3):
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


def mix_file(tmp_path, writers="brush-all-but-panel"):
    g = {"name": "brush", "writers": writers, "share": 1}
    if isinstance(writers, str):
        g["panel"] = PANEL
    return write(tmp_path, "replay.json", {"groups": [g]})


# ------------------------------------------------------------------ who is rehearsed
def test_replay_leaves_out_panel_writers_and_the_writer_itself(tmp_path):
    cache = tiny_cache(tmp_path)
    groups, panels = train.resolve_replay(mix_file(tmp_path), cache, "someone")
    assert groups[0]["writers"] == ["b2", "b3", "b4", "b5"]          # b1 and b12 are on the test panel
    assert PANEL in panels
    # a mix that names panel writers outright: they are dropped, not trained on
    named = mix_file(tmp_path, ["b2", "b12", "b1", "b3"])
    assert train.resolve_replay(named, cache, "someone")[0][0]["writers"] == ["b2", "b3"]
    # the writer of the run is never rehearsed next to itself
    assert train.resolve_replay(mix_file(tmp_path), cache, "b3")[0][0]["writers"] == ["b2", "b4", "b5"]
    with pytest.raises(ValueError, match="no writers left"):
        train.resolve_replay(mix_file(tmp_path, ["b12"]), cache, "someone")


def test_replay_writers_draws_a_fixed_subset(tmp_path):
    cache = tiny_cache(tmp_path)
    path = mix_file(tmp_path)
    a = train.resolve_replay(path, cache, "someone", n_writers=2, seed=0)[0][0]["writers"]
    b = train.resolve_replay(path, cache, "someone", n_writers=2, seed=0)[0][0]["writers"]
    assert a == b and len(a) == 2 and set(a) <= {"b2", "b3", "b4", "b5"}
    assert len(train.resolve_replay(path, cache, "someone", n_writers=9, seed=0)[0][0]["writers"]) == 4
    seen = {tuple(train.resolve_replay(path, cache, "someone", n_writers=2, seed=s)[0][0]["writers"]) for s in range(8)}
    assert len(seen) > 1                                             # the seed chooses


def test_replay_items_leave_room_for_both_sides():
    assert train.replay_items(300, 0.15) == 45
    assert train.replay_items(120, 0.15) == 18
    assert train.replay_items(10, 0.01) == 1                         # at least one rehearsed item
    assert train.replay_items(10, 0.99) == 9                         # at least one item of the writer


# ------------------------------------------------------------------ the pull towards the base
def small_adapter():
    torch.manual_seed(0)
    state = {"lstm1.W_xh": torch.randn(3 + 8 + 5, 32), "lstm2.W_xh": torch.randn(3 + 8 + 5 + 8, 32),
             "lstm3.W_xh": torch.randn(3 + 8 + 5 + 8, 32), "lstm1.b": torch.randn(32)}
    ad = lora.create(state, "lora", rank=2, targets=("lstm",), extras=("bias",), hidden=8, seed=0)
    for t in ad["tensors"].values():                                 # as after some training: nothing is zero
        t.add_(torch.randn_like(t) * 0.1)
    return state, ad


def test_adapter_decay_scales_every_tensor_and_pulls_towards_the_base():
    state, ad = small_adapter()
    before = {n: t.clone() for n, t in ad["tensors"].items()}
    far = {n: float((w - state[n]).norm()) for n, w in lora.merged(state, ad).items()}
    train.decay_adapter(ad, 5.0, 2e-3)
    for n, t in ad["tensors"].items():
        assert torch.allclose(t, before[n] * (1 - 5.0 * 2e-3))
    near = {n: float((w - state[n]).norm()) for n, w in lora.merged(state, ad).items()}
    assert all(near[n] < far[n] for n in far)                        # the merged weights moved towards the base
    # the low-rank product shrinks with both factors, a bias delta with its one tensor
    assert near["lstm1.b"] == pytest.approx(far["lstm1.b"] * 0.99, rel=1e-5)
    assert near["lstm2.W_xh"] == pytest.approx(far["lstm2.W_xh"] * 0.99 ** 2, rel=1e-4)


def test_adapter_decay_of_zero_changes_nothing():
    _, ad = small_adapter()
    before = {n: t.clone() for n, t in ad["tensors"].items()}
    train.decay_adapter(ad, 0.0, 2e-3)
    assert all(torch.equal(t, before[n]) for n, t in ad["tensors"].items())


# ------------------------------------------------------------------ hw.train options
@pytest.mark.parametrize("argv, message", [
    (["--replay", "REPLAY", "--brush-cache", "CACHE", "--mix", "REPLAY"], "not with --mix"),
    (["--replay", "REPLAY", "--brush-cache", "CACHE", "--replay-share", "1.5"], "between 0 and 1"),
    (["--replay", "REPLAY", "--brush-cache", "CACHE", "--replay-share", "0"], "between 0 and 1"),
    (["--replay", "REPLAY", "--brush-cache", "CACHE", "--replay-writers", "-1"], "must not be negative"),
    (["--replay", "REPLAY"], "needs --brush-cache"),
    (["--replay", "MISSING", "--brush-cache", "CACHE"], "--replay"),
    (["--replay", "ONLYPANEL", "--brush-cache", "CACHE"], "no writers left"),
    (["--adapter-decay", "5"], "give --adapter"),
    (["--adapter-decay", "-1", "--adapter", "lora"], "must not be negative"),
])
def test_bad_options_stop_before_the_data(argv, message, tmp_path, monkeypatch, capsys):
    cache = tiny_cache(tmp_path)
    names = {"CACHE": cache, "MISSING": str(tmp_path / "nope.json"), "REPLAY": mix_file(tmp_path),
             "ONLYPANEL": write(tmp_path, "p.json", {"groups": [{"name": "a", "writers": ["b12"], "share": 1}]})}
    monkeypatch.setattr(train, "load_mix", lambda *a, **k: pytest.fail("the data was prepared"))
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch"] + [names.get(a, a) for a in argv])
    assert message in capsys.readouterr().err


@pytest.mark.parametrize("writer, own_cache, rehearsed", [
    ("someone", False, ["b2", "b3", "b4", "b5"]),      # a writer of the capture app: the cache is for the rehearsal only
    ("b3", True, ["b2", "b4", "b5"]),                  # a BRUSH writer: read from the cache, never rehearsed
])
def test_replay_reads_the_writer_from_its_own_source(writer, own_cache, rehearsed, tmp_path, monkeypatch):
    class Stop(Exception):
        pass
    seen = {}

    def stop(*a, **k):
        seen.update(k)
        raise Stop
    cache = tiny_cache(tmp_path)
    base = tmp_path / "base"
    base.mkdir()
    (base / "stats.json").write_text("{}")
    monkeypatch.setattr(train, "load_corpus_inks", stop)
    monkeypatch.setattr(train, "ensure_base", lambda d: None)
    monkeypatch.setattr(train, "build_model", lambda d, c: (torch.nn.Linear(1, 1), {"mu": [0, 0, 0], "std": [1, 1, 1]}))
    groups = {}
    real = train.resolve_replay
    monkeypatch.setattr(train, "resolve_replay", lambda *a, **k: groups.setdefault("g", real(*a, **k)))
    with pytest.raises(Stop):
        train.main(["--out", str(tmp_path / "run"), "--base", str(base), "--no-fetch", "--writer", writer,
                    "--brush-cache", cache, "--replay", mix_file(tmp_path)])
    assert seen["brush_cache"] == (cache if own_cache else None)
    assert groups["g"][0][0]["writers"] == rehearsed


def test_without_the_switches_the_brush_cache_rule_is_unchanged(tmp_path, monkeypatch, capsys):
    cache = tiny_cache(tmp_path)
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch", "--writer", "someone", "--brush-cache", cache])
    assert "--brush-cache reads BRUSH writers" in capsys.readouterr().err
