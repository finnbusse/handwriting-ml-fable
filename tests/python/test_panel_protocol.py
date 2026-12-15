"""The study protocol of docs/SPEC.md 3.2-3.4 after its review: what keeps a
BRUSH writer's lines on the machine, what keeps the panel's test lines out of
every training and every choice, and what makes the numbers comparable.

All on synthetic data and fakes; nothing of BRUSH is in the repository."""
from __future__ import annotations

import argparse
import collections
import json
import os
import pickle
import subprocess
import sys

import numpy as np
import pytest

from hw import brush, dataset, mix, panel
from hw.ink import Ink

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))


@pytest.fixture(autouse=True)
def no_token(monkeypatch):
    for name in ("HF_TOKEN", "HUGGINGFACE_ACCESS_TOKEN"):      # never part of a failure report
        monkeypatch.delenv(name, raising=False)


def a_panel(tmp_path, writer="b12", n_pool=100, n_held=30):
    pool = [f"brush-{writer}-{k:03d}" for k in range(n_pool)]
    held = [f"brush-{writer}-{k:03d}" for k in range(n_pool, n_pool + n_held)]
    path = tmp_path / "panel.json"
    path.write_text(json.dumps({"writers": [{"writer": writer, "style": "print", "pool": pool, "held_out": held}]}))
    return str(path), pool, held


# ------------------------------------------------------------ licence: no BRUSH pictures
def test_no_real_sheet_for_a_brush_writer():
    import evaluate
    ns = lambda w, flag=False: argparse.Namespace(writer=w, no_real_sheet=flag)
    assert evaluate.real_sheet_allowed(ns("finn")) and not evaluate.real_sheet_allowed(ns("finn", True))
    assert not evaluate.real_sheet_allowed(ns("b12"))                # whatever the caller forgot to pass


def test_sample_pictures_never_show_brush_pieces():
    from hw import train
    a = Ink(np.zeros((2, 3)), text="x", source="brush", kind="line")
    b = Ink(np.zeros((2, 3)), text="y", source="handwriting-fable", kind="line")
    assert train.shown([a, b, a]) == [b]


def test_experiment_refuses_to_upload_brush_pictures(tmp_path):
    import experiment
    run = tmp_path / "run"
    (run / "best").mkdir(parents=True)
    (run / "eval").mkdir()
    (run / "eval" / "real_vs_model.png").write_bytes(b"png")
    (run / "best" / "meta.json").write_text(json.dumps({"writer": "b12"}))
    assert experiment.brush_pictures(str(run)) == [os.path.join("eval", "real_vs_model.png")]
    (run / "best" / "meta.json").write_text(json.dumps({"writer": "finn"}))   # the main writer's own lines
    assert experiment.brush_pictures(str(run)) == []


# ------------------------------------------------------------ safe unpickling: the opcode layer on its own
def test_the_opcode_check_alone_refuses_what_brush_never_uses():
    """brush.check_ops is the first of two layers (the class lookup is the
    second, tested in test_brush); here it must refuse on its own."""
    for data in (pickle.dumps(os.getcwd, protocol=2),                # GLOBAL
                 pickle.dumps(("a", ()), protocol=4),                # EMPTY_TUPLE
                 pickle.dumps(argparse.Namespace(a=1), protocol=2),  # NEWOBJ
                 pickle.dumps(bytearray(b"ab"), protocol=5)):        # BYTEARRAY8
        with pytest.raises(pickle.UnpicklingError, match="opcode"):
            brush.check_ops(data)
    brush.check_ops(pickle.dumps(["x", np.zeros((2, 3)), np.zeros((2, 1))], protocol=4))   # a BRUSH line passes


# ------------------------------------------------------------ the evaluation's real lines
def fake_meta(**k):
    meta = {"writer": "b12", "held_out_line_ids": [], "calibration": "letters", "line_size": "blend",
            "args": {"lines_only": True, "no_legacy": True}}
    meta.update(k)
    return argparse.Namespace(meta=meta)


def record_loads(monkeypatch):
    import evaluate
    calls = []

    def load(cache, stats, token, **k):
        calls.append(k)
        held = k.get("held_out_ids") or []
        return [Ink(np.zeros((2, 3)), id=i, kind="line", source="brush") for i in held], {"xh_model": 80.0}
    monkeypatch.setattr(evaluate, "load_corpus_inks", load)
    return evaluate, calls


def test_a_base_that_saw_the_writer_is_refused_with_the_panel(tmp_path, monkeypatch):
    evaluate, calls = record_loads(monkeypatch)
    pnl, pool, held = a_panel(tmp_path)
    args = argparse.Namespace(panel=pnl, pool=20, writer="b12", brush_cache="bc", cache="c", no_fetch=True,
                              model_dir="m")
    for meta in ({"writer": "mix", "mix": {"writers": {"b12": {"xh_model": 70.0}}}},   # a mix with --allow-panel-writers
                 {"writer": "b5", "base_writers": ["b2", "b12"]}):                    # an adapter on such a mix
        with pytest.raises(SystemExit, match="trained on b12"):
            evaluate.named_real_lines(fake_meta(**meta, held_out_line_ids=["x"]), args, {}, None)
    assert calls == []
    real, info, _ = evaluate.named_real_lines(fake_meta(writer="mix", mix={"writers": {"b2": {}}}), args, {}, None)
    assert info == {"real_lines_from": "panel", "fit_lines": 20} and calls[0]["limit_ids"] == pool[:20]


def test_an_own_model_needs_its_own_pool(tmp_path, monkeypatch):
    evaluate, calls = record_loads(monkeypatch)
    pnl, pool, held = a_panel(tmp_path)
    meta = dict(held_out_line_ids=held, held_out_from="panel", few_shot={"train_line_ids": pool[:50]},
                args={"pool": 50, "lines_only": True, "no_legacy": True})
    args = lambda n: argparse.Namespace(panel=pnl, pool=n, writer="b12", brush_cache="bc", cache="c", no_fetch=True,
                                        model_dir="m")
    with pytest.raises(SystemExit, match="other lines"):            # a fit on 100 lines is not the training's
        evaluate.named_real_lines(fake_meta(**meta), args(100), {}, None)
    with pytest.raises(SystemExit, match="other lines"):            # trained with --tune: other held-out lines
        evaluate.named_real_lines(fake_meta(**dict(meta, held_out_from="panel-tune")), args(50), {}, None)
    evaluate.named_real_lines(fake_meta(**meta), args(50), {}, None)
    assert calls[-1]["limit_ids"] == pool[:50] and calls[-1]["held_out_ids"] == held


def test_a_main_writer_model_with_named_lines_is_evaluated_on_them(tmp_path, monkeypatch):
    """--held-out-ids on the main writer: the evaluation must use those lines,
    prepared as the training was, not dataset.split's."""
    evaluate, calls = record_loads(monkeypatch)
    meta = fake_meta(writer="finn", held_out_line_ids=["a", "b"], held_out_from="file",
                     args={"lines_only": False, "no_legacy": False})
    args = argparse.Namespace(panel=None, pool=None, writer="finn", brush_cache=None, cache="c", no_fetch=True,
                              model_dir="m")
    real, info, _ = evaluate.named_real_lines(meta, args, {}, None)
    assert [r.id for r in real] == ["a", "b"] and info["real_lines_from"] == "model"
    # fitted on every other recording the training read (it read the older datasets too)
    assert calls[0]["held_out_ids"] == ["a", "b"] and calls[0]["legacy"] is True and calls[0]["lines_only"] is False

    class Routed(Exception):
        pass
    monkeypatch.setattr(evaluate.Synthesizer, "load", lambda d: meta)
    monkeypatch.setattr(evaluate, "named_real_lines", lambda *a: (_ for _ in ()).throw(Routed()))
    base = tmp_path / "base"
    base.mkdir()
    (base / "stats.json").write_text("{}")
    with pytest.raises(Routed):
        evaluate.main([str(tmp_path / "m"), "--base", str(base), "--out", str(tmp_path / "e"), "--no-fetch"])


def test_dots_are_counted_on_the_texts_as_written(monkeypatch):
    import evaluate
    monkeypatch.setattr(evaluate, "count_dots", lambda ink, s: 99)           # every dot there is, and more
    # the base writes 'Apfel' for 'Äpfel' (its alphabet has no umlauts): its dots are only those of i and j
    written = [Ink(np.zeros((2, 3)), text="Apfel mit Kiwi")]
    assert evaluate.dot_rate(written, ["Äpfel mit Kiwi"]) == pytest.approx(3 / 5)
    full = [Ink(np.zeros((2, 3)), text="Äpfel mit Kiwi")]
    assert evaluate.dot_rate(full, ["Äpfel mit Kiwi"]) == 1.0


def test_style_is_reported_with_its_spread_between_seeds():
    import evaluate
    mean, sd = evaluate.style_summary([{"style": {"slant": 1.0, "gap": None}}, {"style": {"slant": 3.0, "gap": 0.5}}])
    assert mean == {"slant": 2.0, "gap": None} and sd == {"slant": 1.0, "gap": None}


# ------------------------------------------------------------ hw.train
def test_tune_holds_out_the_end_of_the_pool(tmp_path):
    pnl, pool, held = a_panel(tmp_path)
    assert panel.lines(pnl, "b12", 20, tune=10) == (pool[:20], pool[90:])
    assert panel.lines(pnl, "b12", 90, tune=10)[0] == pool[:90]
    with pytest.raises(ValueError, match="1 to 90"):                  # the tuning lines are never trained on
        panel.lines(pnl, "b12", 91, tune=10)
    assert panel.scoring_fit(pnl, "b12") == pool
    assert panel.writers_seen({"writer": "mix", "mix": {"writers": {"b2": {}}}, "base_writers": ["finn"]}) == {
        "b2", "finn"}
    assert panel.writers_seen({"mu": [0, 0, 0]}) == set()                # the pretrained base


def test_tune_needs_a_panel(tmp_path, monkeypatch, capsys):
    from hw import train
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch", "--tune", "10"])
    assert "--tune goes with --panel" in capsys.readouterr().err


def line(writer, k, text=None):
    return Ink(np.array([[0.0, 0.0, 0.0], [1.0, -1.0, 1.0]]), text=text or f"Haus Baum {k}", id=f"{writer}-{k:02d}",
               source="brush", kind="line", meta={"created_at": f"2026-11-01T10:{k:02d}:00Z", "session": writer})


def test_a_mix_leaves_out_the_panels_test_sentences(tmp_path, monkeypatch):
    from hw import train
    # a BRUSH cache in which b12 (the panel) and b2 (the mix) wrote the same prompts
    texts = ["the cat sat", "on a mat", "Hello  World", "far away"]
    lines = []
    for w in (2, 12):
        for sid, t in enumerate(texts):
            pts = np.column_stack([np.arange(6.0), np.zeros(6), (np.arange(6) == 5).astype(float)])
            lines.append((w, sid, t, pts, np.eye(len(t))[np.arange(6) % len(t)]))
    cache = str(tmp_path / "brush")
    brush.prepare(None, cache, lines=lines)
    pnl = tmp_path / "p.json"
    pnl.write_text(json.dumps({"writers": [{"writer": "b12", "pool": ["brush-b12-000", "brush-b12-001"],
                                            "held_out": ["brush-b12-002", "brush-b12-003"]}]}))
    held = mix.panel_texts([str(pnl)], cache)
    assert held == {"hello world", "far away"}                         # compared in lower case, single spaces
    assert mix.panel_texts([str(pnl)], None) == set()

    raw = [line("b2", 0, "the cat sat"), line("b2", 1, "hello world"), line("b2", 2, "Far away"),
           line("b2", 3, "on a mat")] + [line("b2", k) for k in range(4, 40)]
    calls = []
    monkeypatch.setattr(train.sources, "load_all", lambda *a, **k: list(raw))
    monkeypatch.setattr(dataset, "apply_exclusions", lambda r, ex: (r, {}))

    def prepare(rs, *a, fit=None, **k):
        calls.append({r.id for r in rs})
        return list(rs), {"counts": {}, "xh_model": 90.0}
    monkeypatch.setattr(dataset, "calibrate_cached", prepare)
    inks, report, _, got = train.prepare_writer("b2", "c", {}, None, False, "letters", "blend", cache, held)
    assert report["panel_texts_left_out"] == 2 and {"b2-01", "b2-02"}.isdisjoint(calls[0] | calls[1])
    assert len(got) == 38 and report["data_snapshot"]["recordings"] == 38


class FakeCorpus:
    def __init__(self, writer):
        self.writer = writer
        self.val_lines, self.val_real, self.val_composed, self.train_real = [], [], [], []
        self.counts = {"train_lines": 10, "val_lines": 0}
        self.gap = (1.5, 0.3)

    def epoch(self, n, real_share, max_repeat=6, n_real=None):
        self.last_real = round(n * real_share) if n_real is None else n_real
        return [(self.writer, k) for k in range(n)]


def test_a_mix_group_gets_its_real_share_as_a_whole():
    """158 writers with 4 or 5 items each: rounding each writer's real items
    (4 -> 3, 5 -> 4) gave the group 76.5 % real items instead of 70 %."""
    from hw.train import MixCorpus
    ws = [f"b{k}" for k in range(2, 160)]
    groups = [{"name": "brush", "share": 0.7, "writers": ws, "val_real_items": 0, "val_composed_items": 0},
              {"name": "finn", "share": 0.3, "writers": ["finn"], "val_real_items": 0, "val_composed_items": 0}]
    m = MixCorpus(groups, {w: FakeCorpus(w) for w in ws + ["finn"]}, seed=0)
    real, items = collections.Counter(), collections.Counter()
    for _ in range(40):
        items.update(w for w, _ in m.epoch(960, 0.7))
        assert m.last_by_group["brush"] == {"items": 672, "real_items": round(672 * 0.7)}
        assert m.last_by_group["finn"] == {"items": 288, "real_items": round(288 * 0.7)}
        real.update({w: m.corpora[w].last_real for w in ws})
    # the odd real item goes round (a shuffled order): every writer gets about 70 % real items of their own
    assert all(0.64 <= real[w] / items[w] <= 0.76 for w in ws)


# ------------------------------------------------------------ panel_study
def test_held_out_score_fits_per_n_and_once_for_every_n(tmp_path, monkeypatch):
    import panel_study
    from hw import train
    pnl, pool, held = a_panel(tmp_path)
    calls = []

    def load(cache, stats, token, **k):
        calls.append((list(k["limit_ids"]), list(k["held_out_ids"])))
        return [], {"xh_model": float(len(k["limit_ids"])), "step_xh": 0.2}
    monkeypatch.setattr(train, "load_corpus_inks", load)
    monkeypatch.setattr(train, "build_model", lambda d, cs: (d, {"mu": 0, "std": 1}))
    monkeypatch.setattr(train, "score_held_out", lambda model, inks, report, h, *a: {
        "nll": -report["xh_model"], "nll_spread": -1.0, "spread": 0.0, "pieces": 3, "points": 9, "lines": len(h)})
    a = argparse.Namespace(panel=pnl, cache="c", brush_cache="bc")
    scores = {}
    for d in ("base", "mix"):
        for n in (20, 100):
            calls.clear()
            s = panel_study.held_out_score(d, {"writer": "b12", "pool": n}, a, {})
            # the per-N preparation is the training's own; the fixed one is the whole pool, the same for every N
            assert calls == [(pool[:n], held), (pool, held)]
            assert s["fit_lines"] == n and s["fixed"]["fit_lines"] == 100 and s["lines"] == 30
            scores[d, n] = s
    assert scores["base", 20]["fixed"] == scores["base", 100]["fixed"] == scores["mix", 20]["fixed"]
    calls.clear()
    s = panel_study.held_out_score("x", {"writer": "b12", "pool": 20, "tune": 10}, a, {})
    assert calls == [(pool[:20], pool[90:])] and "fixed" not in s       # a tuning cell never sees the test lines


def test_cells_cannot_choose_the_kept_epoch_on_the_test_lines():
    import panel_study
    pnl = os.path.join(ROOT, "data", "panels", "brush12.json")
    ok = {"writer": "b12", "base": "x", "method": "lora", "pool": 20}
    for args in (["--patience", "3"], ["--max-minutes=30"], ["--pool", "50"], ["--init", "y"]):
        with pytest.raises(ValueError):
            panel_study.check_cell(dict(ok, train_args=args), pnl)
    with pytest.raises(ValueError, match="either"):
        panel_study.check_cell(dict(ok, lr=2e-3, train_args=["--lr", "1e-3"]), pnl)
    with pytest.raises(ValueError, match="trains"):
        panel_study.check_cell(dict(ok, method="none", tune=10), pnl)
    c = panel_study.check_cell(dict(ok, lr=4e-3, tune=10), pnl)
    assert c["name"] == "b12-x-lora8-lr0.004-n20-s0-t10"
    assert panel_study.method_args(c)[-4:] == ["--lr", "0.004", "--lr-final", "0.0004"]


def test_plan_with_a_budget_per_line_and_tuning_cells(tmp_path):
    import panel_study
    out = tmp_path / "plan.json"
    panel_study.plan(["--study", "lr", "--writers", "b119", "b113", "--bases", "base=artifacts/base",
                      "--methods", "none", "full@1e-4", "full@2e-4", "lora8@2e-3", "--pool", "20", "90",
                      "--lines-budget", "36", "--tune", "10", "--out", str(out)])
    p = json.loads(out.read_text())
    cells = {c["name"]: c for c in p["cells"]}
    assert len(cells) == 2 * 3 * 2 and not [c for c in cells.values() if c["method"] == "none"]
    c = cells["b119-base-full-lr0.0002-n20-s0-t10"]
    assert c["train_args"] == ["--epochs", "6", "--epoch-items", "120"] and c["tune"] == 10
    assert cells["b113-base-lora8-lr0.002-n90-s0-t10"]["train_args"][-1] == "540"
    with pytest.raises(SystemExit):
        panel_study.plan(["--study", "x", "--bases", "b=artifacts/base", "--lines-budget", "36",
                          "--train-args", "--epochs 3", "--out", str(out)])


def fake_cell_run(tmp_path, monkeypatch, epoch_kept=1):
    """panel_study with training, evaluation and score faked (as in test_mix)."""
    import panel_study
    cache = tmp_path / "bc"
    cache.mkdir()
    for f in ("b12.json", "b12.npz"):
        (cache / f).write_text("{}")
    base = tmp_path / "base"
    base.mkdir()
    for f, data in (("model.pt", "x"), ("stats.json", "{}"), ("meta.json", "{}")):
        (base / f).write_text(data)

    def fake_run(argv, check=False, env=None, cwd=None, stdout=None, stderr=None, **k):
        if argv[0] == "git":
            return subprocess.CompletedProcess(argv, 0, stdout="abc\n")
        out = argv[argv.index("--out") + 1]
        if "hw.train" in argv:
            os.makedirs(os.path.join(out, "best"))
            json.dump([{"epoch": 0}, {"epoch": 1, "val_real": -2.0}], open(os.path.join(out, "history.json"), "w"))
            json.dump({"epoch": epoch_kept}, open(os.path.join(out, "best", "meta.json"), "w"))
        else:
            os.makedirs(out)
            json.dump({"first_try": 0.7}, open(os.path.join(out, "metrics.json"), "w"))
        return subprocess.CompletedProcess(argv, 0)
    monkeypatch.setattr(panel_study.subprocess, "run", fake_run)
    monkeypatch.setattr(panel_study, "held_out_score", lambda m, c, a, s: {
        "nll": -2.1, "nll_spread": -2.2, "spread": 0.1, "pieces": 30, "points": 900, "lines": 30,
        "fixed": {"nll": -2.0, "nll_spread": -2.1}})
    monkeypatch.setattr("hw.base.ensure_base", lambda d: d)
    cells = tmp_path / "cells.json"
    cells.write_text(json.dumps([{"writer": "b12", "base": str(base), "base_tag": "b0", "method": "full", "pool": 20},
                                 {"writer": "b12", "base": str(base), "base_tag": "b0", "method": "none", "pool": 20}]))
    argv = ["run", "--cells", str(cells), "--study", "t", "--root", str(tmp_path / "out"), "--brush-cache", str(cache),
            "--base", str(base), "--no-fetch"]
    return panel_study, argv, base


class FakeApi:
    def __init__(self, fail=0):
        self.fail, self.uploaded, self.token = fail, [], "dummy"

    def list_repo_files(self, repo, repo_type=None):
        return [f"experiments/t/{n}/metrics.json" for n in self.uploaded]

    def upload_folder(self, folder_path, path_in_repo, **k):
        if self.fail:
            self.fail -= 1
            raise OSError("503 from the hub")
        self.uploaded.append(path_in_repo.split("/")[-1])


def test_a_failed_upload_is_retried_on_the_next_run(tmp_path, monkeypatch, capsys):
    panel_study, argv, _ = fake_cell_run(tmp_path, monkeypatch)
    monkeypatch.setenv("HF_TOKEN", "dummy-not-a-token")
    api = FakeApi(fail=1)
    monkeypatch.setattr(panel_study, "hf_api", lambda: api)
    argv = argv + ["--upload", "--repo", "me/model"]
    assert panel_study.main(argv) == 1                    # the first cell's upload fails, the shard goes on
    out = capsys.readouterr().out
    assert "FAILED (OSError: 503 from the hub)" in out and "dummy-not-a-token" not in out
    assert api.uploaded == ["b12-b0-none-n20-s0"]
    assert panel_study.main(argv) == 0                    # finished here, not in the repo: uploaded now
    assert sorted(api.uploaded) == ["b12-b0-full-n20-s0", "b12-b0-none-n20-s0"]
    rows = (tmp_path / "out" / "t" / "rows.jsonl").read_text().splitlines()
    assert len(rows) == 2                                 # nothing was run twice
    assert panel_study.main(argv) == 0 and "already in the model repo" in capsys.readouterr().out
    rows = [json.loads(r) for r in rows]
    assert {r["heldout_fixed_nll"] for r in rows} == {-2.0}
    d = {r["method"]: r for r in panel_study.with_deltas(rows)}
    assert d["full"]["delta_nll"] == 0.0 and d["none"]["delta_fixed"] == 0.0


def test_a_cell_keeps_its_last_epoch_and_never_a_base_that_saw_the_writer(tmp_path, monkeypatch, capsys):
    panel_study, argv, base = fake_cell_run(tmp_path, monkeypatch, epoch_kept=0)
    assert panel_study.main(argv + ["--only", "b12-b0-full-n20-s0"]) == 1
    assert "not the last" in capsys.readouterr().out
    (base / "meta.json").write_text(json.dumps({"writer": "mix", "mix": {"writers": {"b12": {}}}}))
    assert panel_study.main(argv + ["--only", "b12-b0-none-n20-s0"]) == 1
    assert "has trained on b12" in capsys.readouterr().out


# ------------------------------------------------------------ workflows
def test_the_pretrained_base_is_fetched_before_the_cells_are_checked(tmp_path, monkeypatch):
    """A fresh checkout (a GitHub runner) has no artifacts/base yet: `run` has to fetch it before it checks that
    every cell's base holds a model.pt, or no cell on the pretrained base can start there."""
    import shutil
    panel_study, argv, base = fake_cell_run(tmp_path, monkeypatch)
    files = {f: (base / f).read_text() for f in os.listdir(base)}
    shutil.rmtree(base)

    def fetch(directory):
        os.makedirs(directory, exist_ok=True)
        for f, data in files.items():
            with open(os.path.join(directory, f), "w") as fh:
                fh.write(data)
        return directory
    monkeypatch.setattr("hw.base.ensure_base", fetch)
    assert panel_study.main(argv + ["--only", "b12-b0-none-n20-s0"]) == 0
    assert (base / "model.pt").exists()


def test_workflow_token_only_where_it_is_needed_and_spec_fields_checked():
    yaml = pytest.importorskip("yaml")
    wf = yaml.safe_load(open(os.path.join(ROOT, ".github", "workflows", "panel.yml"), encoding="utf-8"))
    for name in ("cells", "base"):
        job = wf["jobs"][name]
        assert "HF_TOKEN" not in job.get("env", {})
        with_token = [s for s in job["steps"] if "HF_TOKEN" in (s.get("env") or {})]
        assert len(with_token) == 1 and ("panel_study.py" if name == "cells" else "experiment.py") in \
            with_token[0]["run"]
        assert all(s.get("with", {}).get("persist-credentials") is False
                   for s in job["steps"] if s.get("uses", "").startswith("actions/checkout"))
    step = [s for s in wf["jobs"]["base"]["steps"] if "experiment.py" in s.get("run", "")][0]
    head = step["run"].split("ARGS=")[0] + '\necho "$MIX|$MAXMIN|$RESUME"'
    run = lambda spec: subprocess.run(["bash", "-e", "-c", head], env=dict(os.environ, SPEC=spec),
                                      capture_output=True, text=True)
    r = run('{"mix": "data/mixes/brush-finn.json", "max_minutes": 200, "resume": true}')
    assert r.returncode == 0 and r.stdout.strip() == "data/mixes/brush-finn.json|200|--resume"
    for bad in ('{"mix": "data/mixes/a b.json"}', '{"mix": "data/mixes/x.json; true"}', '{"mix": "../x.json"}'):
        assert run(bad).returncode != 0


def test_experiments_workflow_takes_its_inputs_through_the_environment():
    yaml = pytest.importorskip("yaml")
    wf = yaml.safe_load(open(os.path.join(ROOT, ".github", "workflows", "experiments.yml"), encoding="utf-8"))
    assert wf["permissions"] == {"contents": "read"}
    step = wf["jobs"]["variant"]["steps"][-1]
    assert "${{" not in step["run"] and set(step["env"]) == {"HF_TOKEN", "RUN_NAME", "RUN_OPTS", "RUN_ARGS"}
    # the token is this step's alone: the job and the steps that install software do not see it
    assert "HF_TOKEN" not in wf["jobs"]["variant"].get("env", {})
    assert all("HF_TOKEN" not in s.get("env", {}) for s in wf["jobs"]["variant"]["steps"][:-1])
    script = step["run"].replace("python scripts/experiment.py", "printf '[%s]' python")
    r = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True,
                       env=dict(os.environ, RUN_NAME="e1", RUN_OPTS="--code-ref 5c53252",
                                RUN_ARGS="--epochs 12 --x 'a b'; echo PWNED"))
    assert r.stdout == "[python][e1][--upload][--code-ref][5c53252][--][--epochs][12][--x][a b;][echo][PWNED]"


# ------------------------------------------------------------ an experiment that starts from a stored model
def fake_model_repo(monkeypatch, panel_study, folder):
    asked = []

    def resolve(base, store, repo_of):
        asked.append((base, store, repo_of()[1]))
        return folder
    monkeypatch.setattr(panel_study, "resolve_base", resolve)
    monkeypatch.setattr(panel_study, "hf_api", lambda: FakeApi())
    monkeypatch.setattr(panel_study, "model_repo", lambda api, given: "me/models")
    return asked


def test_experiment_fetches_an_init_from_the_model_repo(tmp_path, monkeypatch):
    import experiment
    import panel_study
    got, store = str(tmp_path / "got"), str(tmp_path / "store")
    asked = fake_model_repo(monkeypatch, panel_study, got)
    assert experiment.fetch_init(["--lr", "1e-3", "--init", "hf:experiments/mixb/best", "--seed", "1"], store) == \
        ["--lr", "1e-3", "--init", got, "--seed", "1"]
    assert asked == [("hf:experiments/mixb/best", store, "me/models")]
    # a local folder, no --init, or an --init without a value: as given, and the hub is not asked
    for extra in (["--init", "runs/x/best", "--seed", "1"], ["--epochs", "3"], ["--epochs", "3", "--init"]):
        assert experiment.fetch_init(extra, store) == extra
    assert len(asked) == 1


def test_experiment_trains_from_the_fetched_init_and_records_the_given_name(tmp_path, monkeypatch, capsys):
    import experiment
    import panel_study
    got = str(tmp_path / "got")
    fake_model_repo(monkeypatch, panel_study, got)
    calls = []

    def fake_run(argv, **k):
        calls.append(argv)
        out = argv[argv.index("--out") + 1]
        if "hw.train" in argv:
            for which in ("best", "last"):
                os.makedirs(os.path.join(out, which))
                json.dump({"epoch": 1}, open(os.path.join(out, which, "meta.json"), "w"))
        else:
            os.makedirs(out)
            json.dump({"epoch": 1, "first_try": 0.9, "drift": 0.01, "dots": 0.9, "dots_capital_umlauts": 0.8,
                       "delivered_faulty": 0.0, "delivered_missing_dots": 0.0},
                      open(os.path.join(out, "metrics.json"), "w"))
        return subprocess.CompletedProcess(argv, 0)
    monkeypatch.setattr(experiment.subprocess, "run", fake_run)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    given = ["--init", "hf:experiments/mixb/best", "--epochs", "1"]
    monkeypatch.setattr(sys, "argv", ["experiment.py", "t1", "--root", str(tmp_path / "runs"), "--"] + given)
    experiment.main()
    train = [c for c in calls if "hw.train" in c][0]
    assert train[train.index("--init") + 1] == got and train[-2:] == ["--epochs", "1"]
    # the record names the stored model, not a folder of this machine
    assert json.load(open(tmp_path / "runs" / "t1" / "args.json"))["train_args"] == given


# ------------------------------------------------------------ variants of a cell (g3)
def test_a_tag_and_eval_variants_are_checked():
    import panel_study
    pnl = os.path.join(ROOT, "data", "panels", "brush12.json")
    ok = {"writer": "b12", "base": "x", "method": "lora", "rank": 16, "pool": 50}
    c = panel_study.check_cell(dict(ok, tag="space", train_args=["--resample", "space"],
                                    eval_variants={"spread": "--bias-mode spread"}), pnl)
    assert c["name"] == "b12-x-lora16-n50-s0-space"
    assert c["eval_variants"] == {"spread": ["--bias-mode", "spread"]}
    assert panel_study.check_cell(ok, pnl)["name"] == "b12-x-lora16-n50-s0" and "eval_variants" not in \
        panel_study.check_cell(ok, pnl)
    for bad in ({"tag": "a b"}, {"tag": ""}, {"eval_variants": {"x": ["--pool", "20"]}},
                {"eval_variants": {"x": ["--panel", "p", "--bias", "0"]}}, {"eval_variants": {"a b": ["--bias", "0"]}},
                {"eval_variants": {"x": []}}, {"eval_variants": ["--bias", "0"]},
                {"tune": 10, "eval_variants": {"x": ["--bias", "0"]}}):
        with pytest.raises(ValueError):
            panel_study.check_cell(dict(ok, **bad), pnl)
    # an evaluation variant costs one more evaluation per seed
    assert panel_study.cell_cost(c, 2) - panel_study.cell_cost(dict(c, eval_variants={}), 2) == \
        pytest.approx(2 * panel_study.EVAL_SEED_MIN)


def test_plan_variants_leave_a_plan_without_them_as_it_was(tmp_path):
    import panel_study
    common = ["--study", "v", "--writers", "b102", "b1", "--bases", "pre=artifacts/base", "--methods", "none",
              "lora16@2e-3", "--pool", "50", "--lines-budget", "36", "--shards", "2"]
    plain, same, both = tmp_path / "a.json", tmp_path / "b.json", tmp_path / "c.json"
    panel_study.plan(common + ["--out", str(plain)])
    panel_study.plan(common + ["--variant", "=", "--out", str(same)])
    assert plain.read_text() == same.read_text()
    panel_study.plan(common + ["--variant", "=", "space=--resample space", "--eval-variant",
                               "spread=--bias-mode spread", "--out", str(both)])
    cells = {c["name"]: c for c in json.loads(both.read_text())["cells"]}
    assert sorted(cells) == sorted(["b102-pre-none-n50-s0", "b102-pre-lora16-lr0.002-n50-s0",
                                    "b102-pre-lora16-lr0.002-n50-s0-space", "b1-pre-none-n50-s0",
                                    "b1-pre-lora16-lr0.002-n50-s0", "b1-pre-lora16-lr0.002-n50-s0-space"])
    sp = cells["b102-pre-lora16-lr0.002-n50-s0-space"]
    assert sp["train_args"] == ["--epochs", "6", "--epoch-items", "300", "--resample", "space"] and sp["tag"] == "space"
    assert cells["b102-pre-lora16-lr0.002-n50-s0"]["train_args"] == ["--epochs", "6", "--epoch-items", "300"]
    assert all(c["eval_variants"] == {"spread": ["--bias-mode", "spread"]} for c in cells.values())
    with pytest.raises(SystemExit):           # none has no tagged variant: it needs the untagged one
        panel_study.plan(common + ["--variant", "space=--resample space", "--out", str(both)])
    with pytest.raises(SystemExit):
        panel_study.plan(common + ["--eval-variant", "x=--pool 20", "--out", str(both)])


def test_a_cell_runs_its_eval_variants_and_reports_them(tmp_path, monkeypatch):
    panel_study, argv, base = fake_cell_run(tmp_path, monkeypatch)
    calls = []
    inner = panel_study.subprocess.run

    def run(argv, **k):
        if argv[0] != "git":
            calls.append(list(argv))
        out = inner(argv, **k)
        if "scripts/evaluate.py" in argv and "--bias-mode" in argv:
            json.dump({"first_try": 0.9, "bias_mode": "spread", "clean_stop": 0.8},
                      open(os.path.join(argv[argv.index("--out") + 1], "metrics.json"), "w"))
        return out
    monkeypatch.setattr(panel_study.subprocess, "run", run)
    cells = tmp_path / "cells.json"
    cells.write_text(json.dumps([{"writer": "b12", "base": str(base), "base_tag": "b0", "method": "full", "pool": 20,
                                  "tag": "sp", "train_args": ["--resample", "space"],
                                  "eval_variants": {"spread": ["--bias-mode", "spread"]}}]))
    argv[argv.index("--cells") + 1] = str(cells)
    assert panel_study.main(argv) == 0
    train = [c for c in calls if "hw.train" in c]
    evals = [c for c in calls if "scripts/evaluate.py" in c]
    assert len(train) == 1 and train[0][-2:] == ["--resample", "space"]
    assert len(evals) == 2 and "--bias-mode" not in evals[0] and evals[1][-2:] == ["--bias-mode", "spread"]
    row = json.loads((tmp_path / "out" / "t" / "b12-b0-full-n20-s0-sp" / "metrics.json").read_text())
    assert row["first_try"] == 0.7 and row["tag"] == "sp"
    assert row["variants"]["spread"]["first_try"] == 0.9 and row["variants"]["spread"]["clean_stop"] == 0.8
    assert row["variants"]["spread"]["args"] == ["--bias-mode", "spread"]
    # the variant's sheets stay in the working folder, which is deleted: the cell folder holds only ALLOWED files
    panel_study.check_upload(str(tmp_path / "out" / "t" / "b12-b0-full-n20-s0-sp"))


def test_stop_and_size_numbers_of_the_evaluation():
    import evaluate
    def piece(finished, tail, problems=(), n=40, text="abcd"):
        return Ink(np.zeros((n, 3), np.float32), text=text, meta={"finished": finished, "tail_points": tail,
                                                                 "problems": list(problems), "ok": not problems})
    inks = [piece(True, 5), piece(True, evaluate.CLEAN_TAIL + 1), piece(False, None, ["unfinished"]),
            piece(True, None, ["skipped 2", "points/char 90"])]
    s = evaluate.stop_stats(inks)
    assert s["clean_stop"] == 0.25 and s["unfinished"] == 0.25 and s["skipped"] == 0.25 and s["points_fault"] == 0.25
    assert s["tail_points"] == pytest.approx((5 + evaluate.CLEAN_TAIL + 1) / 2)
    assert evaluate.points_per_letter(piece(True, 0, n=40, text="ab cd")) == 10.0
    tall = Ink(np.column_stack([np.zeros(101), np.linspace(0, 2, 101), np.zeros(101)]).astype(np.float32), text="a")
    assert evaluate.line_height(tall) == pytest.approx(1.8)
