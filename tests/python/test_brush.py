"""Other writers: the BRUSH cache (hw/brush.py, scripts/brush_prepare.py),
explicit held-out lines (--held-out-ids), test panels (hw/panel.py, --panel
--pool) and the evaluation of other writers (scripts/evaluate.py).

    python -m pytest tests/python/test_brush.py -q

No BRUSH data is in the repository (its licence forbids it): every test builds
a tiny BRUSH-like cache with numpy.  The last test trains one tiny round on a
BRUSH-format cache made from the main writer's own recordings (data_cache)
and is skipped when they or the base model are missing.
"""
import functools
import http.server
import json
import os
import pickle
import sys
import threading
import zipfile

import numpy as np
import pytest

from hw import brush, dataset, panel, sources

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))


# ------------------------------------------------------------ a tiny BRUSH
def line_pickle(text, n=12, seed=0):
    """One line as BRUSH stores it: pickle (protocol 4) of [text, points (n,3), labels (n,len(text))]."""
    rng = np.random.default_rng(seed)
    pts = np.column_stack([np.cumsum(rng.random(n)), rng.random(n), (np.arange(n) % 5 == 4).astype(float)])
    lab = np.zeros((n, max(len(text), 1)))
    lab[np.arange(n), np.arange(n) % max(len(text), 1)] = 1.0
    return pickle.dumps([text, pts, lab[:, :len(text)]], protocol=4)


TEXTS = {3: ["the cat sat", "on a mat", "price $5", "&&& +++ ===", "a & b"],
         7: ["hello world", "ddd eee fff ggg", "second line"]}


def make_zip(path, texts=TEXTS, extra=()):
    """A zip laid out like refined_BRUSH.zip: BRUSH/<writer>/<sentence id> plus
    the variants and clutter the conversion has to skip."""
    with zipfile.ZipFile(path, "w") as z:
        for w, lines in texts.items():
            for sid, text in enumerate(lines):
                z.writestr(f"BRUSH/{w}/{sid}", line_pickle(text, seed=sid))
                z.writestr(f"BRUSH/{w}/{sid}_resample20", line_pickle(text, n=5))
        z.writestr("BRUSH/.DS_Store", b"junk")
        for name, data in extra:
            z.writestr(name, data)
    return path


@pytest.fixture
def cache(tmp_path):
    out = tmp_path / "cache"
    brush.prepare(make_zip(str(tmp_path / "b.zip")), str(out))
    return str(out)


# ------------------------------------------------------------ safe unpickling
class Touch:
    """Unpickling this calls Path.touch: code that runs while the file is read."""

    def __init__(self, path):
        self.path = path

    def __reduce__(self):
        import pathlib
        return (pathlib.Path.touch, (pathlib.Path(self.path),))


def test_loads_reads_a_brush_line():
    text, pts, lab = brush.loads(line_pickle("ab c"))
    assert text == "ab c" and pts.shape == (12, 3) and lab.shape == (12, 4)


@pytest.mark.parametrize("protocol", [0, 2, 4])
def test_a_pickle_that_would_run_code_is_refused(tmp_path, protocol):
    marker = tmp_path / "ran"
    data = pickle.dumps(["x", Touch(str(marker))], protocol=protocol)
    pickle.loads(pickle.dumps(Touch(str(tmp_path / "proof")), protocol=protocol))   # it really does run code
    assert (tmp_path / "proof").exists()
    with pytest.raises(pickle.UnpicklingError):
        brush.loads(data)
    assert not marker.exists()


def test_only_numpy_array_names_are_allowed():
    for bad in (pickle.dumps(np.load, protocol=4), pickle.dumps(["x", {"a": 1}, np.zeros(2)], protocol=4),
                pickle.dumps(["x", np.zeros(2)], protocol=4)):
        with pytest.raises((pickle.UnpicklingError, ValueError)):
            brush.loads(bad)
    with pytest.raises(ValueError, match="structure"):                    # right names, wrong shape of the data
        brush.loads(pickle.dumps(["x", np.zeros(2, dtype=np.int64), np.zeros(2)], protocol=4))


def test_a_bad_entry_stops_the_conversion(tmp_path):
    bad = pickle.dumps(["x", Touch(str(tmp_path / "ran")), np.zeros(2)], protocol=4)
    path = make_zip(str(tmp_path / "b.zip"), extra=[("BRUSH/9/0", bad)])
    with pytest.raises(pickle.UnpicklingError):
        brush.prepare(path, str(tmp_path / "out"))
    assert not (tmp_path / "ran").exists()


# ------------------------------------------------------------ the cache
def test_cache_layout_and_decisions(cache):
    with open(os.path.join(cache, "b3.json"), encoding="utf-8") as f:
        info = json.load(f)
    lines = info["lines"]
    assert [e["id"] for e in lines] == [f"brush-b3-{k:03d}" for k in range(5)]
    assert [e["decision"] for e in lines] == ["keep", "keep", "drop", "keep-new", "keep-new"]
    assert lines[2]["reason"] == "changes:$"                               # "$" would be written as "S"
    with np.load(os.path.join(cache, "b3.npz"), allow_pickle=False) as z:  # no pickle needed to read it back
        assert z["points"].dtype == np.float32 and z["offsets"].tolist() == [0, 12, 24, 36, 48, 60]
        assert z["char"].dtype == np.int16
    with open(os.path.join(cache, "index.json"), encoding="utf-8") as f:
        index = json.load(f)
    assert index["writers"] == 2 and index["per_writer"]["b3"] == {"lines": 5, "usable": 4}
    assert brush.writers(cache) == ["b3", "b7"]


def test_the_same_zip_gives_the_same_bytes(tmp_path, cache):
    again = tmp_path / "again"
    brush.prepare(make_zip(str(tmp_path / "c.zip")), str(again))
    for name in sorted(os.listdir(cache)):
        assert (again / name).read_bytes() == open(os.path.join(cache, name), "rb").read(), name


def test_load_writer_leaves_out_dropped_lines_and_drills(cache):
    inks = brush.load_writer(cache, "b3")
    assert [i.id for i in inks] == ["brush-b3-000", "brush-b3-001", "brush-b3-004"]
    assert all(i.source == "brush" and i.kind == "line" and "t" not in i.meta for i in inks)
    times = [i.meta["created_at"] for i in inks]
    assert times == sorted(times) and all(i.meta["created_at_synthetic"] for i in inks)
    assert [i.id for i in brush.load_writer(cache, 3, drills=True)][-2:] == ["brush-b3-003", "brush-b3-004"]
    assert len(brush.load_writer(cache, "b3", usable_only=False, drills=True)) == 5
    assert brush.is_drill("&&& +++ ===") and brush.is_drill("ddd eee fff ggg") and not brush.is_drill("all good")
    assert brush.is_writer("b12") and not brush.is_writer("finn") and not brush.is_writer("b12x")


def test_sources_reads_a_brush_writer_only_with_the_cache(cache, tmp_path):
    inks = sources.load_all(str(tmp_path / "empty"), fetch=True, writer="b7", brush_cache=cache)
    assert [i.id for i in inks] == ["brush-b7-000", "brush-b7-002"]         # nothing fetched, no older datasets
    assert sources.load_all(str(tmp_path / "empty"), fetch=False, writer="b7") == []


# ------------------------------------------------------------ download
@pytest.fixture
def server(tmp_path, monkeypatch):
    """A local http server for a folder (no proxy in between)."""
    for k in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("no_proxy", "*")
    root = tmp_path / "www"
    root.mkdir()
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(root))
    handler.log_message = lambda *a: None
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield root, f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()


def test_download_checks_size_and_hash(server, tmp_path):
    root, url = server
    data = b"not really brush " * 1000
    (root / "f.zip").write_bytes(data)
    good = dict(size=len(data), sha256=brush.hashlib.sha256(data).hexdigest(), wait=0)
    dest = str(tmp_path / "dl" / "f.zip")
    assert brush.download(dest, url=f"{url}/f.zip", **good) == dest
    assert open(dest, "rb").read() == data
    (root / "f.zip").unlink()                                              # a checked copy is kept, not fetched again
    assert brush.download(dest, url=f"{url}/f.zip", **good) == dest
    os.remove(dest)
    (root / "f.zip").write_bytes(data)
    with pytest.raises(ValueError, match="refusing"):                      # right size, wrong content
        brush.download(dest, url=f"{url}/f.zip", size=len(data), sha256="0" * 64, wait=0)
    with pytest.raises(OSError, match="3 attempts"):                       # wrong size (e.g. an HTML page): retried
        brush.download(dest, url=f"{url}/f.zip", size=len(data) + 1, sha256=good["sha256"], tries=3, wait=0)
    with pytest.raises(OSError):
        brush.download(dest, url=f"{url}/missing.zip", tries=2, wait=0, **{k: good[k] for k in ("size", "sha256")})
    assert not os.path.exists(dest) and not os.path.exists(dest + ".part")


def test_prepare_script(server, tmp_path, monkeypatch, capsys):
    import brush_prepare

    root, url = server
    zip_path = make_zip(str(root / "refined_BRUSH.zip"))
    data = open(zip_path, "rb").read()
    with pytest.raises(SystemExit):                                         # a local zip is checked too
        brush_prepare.main(["--zip", zip_path, "--dir", str(tmp_path / "a")])
    brush_prepare.main(["--zip", zip_path, "--dir", str(tmp_path / "a"), "--unchecked"])
    assert brush.writers(str(tmp_path / "a" / "cache")) == ["b3", "b7"]
    monkeypatch.setattr(brush, "ZIP_SIZE", len(data))
    monkeypatch.setattr(brush, "ZIP_SHA256", brush.hashlib.sha256(data).hexdigest())
    brush_prepare.main(["--download", "--url", f"{url}/refined_BRUSH.zip", "--dir", str(tmp_path / "b")])
    assert (tmp_path / "b" / "refined_BRUSH.zip").read_bytes() == data
    assert brush.writers(str(tmp_path / "b" / "cache")) == ["b3", "b7"]
    for argv, message in ((["--download", "--zip", zip_path], "not both"),
                          (["--download", "--unchecked"], "always checked"),
                          (["--dir", str(tmp_path / "nothing")], "does not exist"),
                          (["--zip", zip_path, "--out", os.path.join(ROOT, "hw", "brushdata")], "git-ignored")):
        with pytest.raises(SystemExit):
            brush_prepare.main(argv)
        assert message in capsys.readouterr().err
    assert not os.path.exists(os.path.join(ROOT, "hw", "brushdata"))


# ------------------------------------------------------------ panels
def test_panel_in_the_repo_holds_ids_only():
    path = os.path.join(ROOT, "data", "panels", "brush12.json")
    with open(path, encoding="utf-8") as f:
        p = json.load(f)
    assert len(p["writers"]) == 12
    styles = [w["style"] for w in p["writers"]]
    assert styles.count("cursive") == 5 and styles.count("mixed") == 3 and styles.count("print") == 4
    for w in p["writers"]:
        assert set(w) == {"writer", "style", "note", "pool", "held_out"}  # no texts, no ink, no measurements
        assert len(w["pool"]) == 100 and len(w["held_out"]) == 30
        n = w["writer"][1:]
        assert all(i.startswith(f"brush-b{n}-") and len(i) == len(f"brush-b{n}-000") for i in w["pool"] + w["held_out"])
        assert w["pool"] == sorted(w["pool"]) and max(w["pool"]) < min(w["held_out"])   # drawing order
    train, held = panel.lines(path, "b12", 20)
    assert train == p["writers"][6]["pool"][:20] and held == p["writers"][6]["held_out"]
    assert panel.lines(path, "b12", 50)[0][:20] == train                  # N = 20 is part of N = 50
    assert "b12" in panel.writers(path)
    for writer, n in (("b12", 0), ("b12", 101), ("b13", 5)):
        with pytest.raises(ValueError):
            panel.lines(path, writer, n)


def test_panel_file_is_checked(tmp_path):
    bad = tmp_path / "p.json"
    bad.write_text(json.dumps({"writers": [{"writer": "b1", "pool": ["a", "b"], "held_out": ["b"]}]}))
    with pytest.raises(ValueError, match="pool and held out"):
        panel.load(str(bad))
    bad.write_text(json.dumps({"writers": [{"writer": "b1", "pool": ["a"], "held_out": ["b"]}] * 2}))
    with pytest.raises(ValueError, match="twice"):
        panel.load(str(bad))


# ------------------------------------------------------------ held-out lines
def capture_line(k, kind="line"):
    from hw.ink import Ink
    return Ink(np.array([[0.0, 0.0, 0.0], [1.0, -1.0, 1.0]]), text=f"Haus Baum {k}", id=f"id-{k:02d}",
               source="brush", kind=kind, meta={"created_at": f"2026-11-01T10:{k:02d}:00Z", "session": "b1"})


def fake_raw(monkeypatch, n=40, drop=(), words=0):
    """load_corpus_inks on n synthetic lines (and some words); every call of the
    preparation is recorded as (ids it was given, fit)."""
    from hw import train
    inks = [capture_line(k) for k in range(n)] + [capture_line(n + k, kind="word") for k in range(words)]
    calls = []
    monkeypatch.setattr(train.sources, "load_all", lambda *a, **k: list(inks))
    monkeypatch.setattr(dataset, "load_exclusions", lambda: {})
    monkeypatch.setattr(dataset, "apply_exclusions", lambda raw, ex: (raw, []))

    def prepare(raw, *a, fit=None, **k):
        calls.append(({r.id for r in raw}, None if fit is None else set(fit)))
        return [r for r in raw if r.id not in drop], {"counts": {}}
    monkeypatch.setattr(dataset, "calibrate_cached", prepare)
    return train, inks, calls


def test_held_out_ids_without_limit_fit_on_the_rest(monkeypatch):
    train, inks, calls = fake_raw(monkeypatch, words=3)
    held = ["id-05", "id-30", "id-07"]
    out, report = train.load_corpus_inks("x", {}, None, False, held_out_ids=held)
    assert report["held_out_ids"] == sorted(held) and "few_shot" not in report
    assert len(calls) == 1                                                 # no preparation on the full set
    given, fit = calls[0]
    assert given == {i.id for i in inks} and fit == given - set(held)     # words train too, the held lines never fit
    assert report["data_snapshot"]["recordings"] == 43


def test_held_out_ids_with_limit_ids_depend_on_nothing_else(monkeypatch):
    train, inks, calls = fake_raw(monkeypatch)
    held, chosen = ["id-30", "id-31"], ["id-09", "id-02", "id-11"]
    _, report = train.load_corpus_inks("x", {}, None, False, held_out_ids=held, limit_ids=chosen)
    assert calls == [(set(held) | set(chosen), set(chosen))]
    fs = report["few_shot"]
    assert fs["train_line_ids"] == chosen and fs["held_out_ids"] == held and fs["limit_order"] == "ids"
    train, _, calls2 = fake_raw(monkeypatch, n=60)                         # more recordings: the same preparation
    _, report2 = train.load_corpus_inks("x", {}, None, False, held_out_ids=held, limit_ids=chosen)
    assert calls2 == calls and report2["few_shot"] == fs
    with pytest.raises(ValueError, match="held out"):                      # a held-out line is never trained on
        train.load_corpus_inks("x", {}, None, False, held_out_ids=held, limit_ids=["id-01", "id-30"])
    with pytest.raises(ValueError, match="not among"):
        train.load_corpus_inks("x", {}, None, False, held_out_ids=["id-99"])


def test_held_out_ids_with_limit_lines_take_the_first_of_the_rest(monkeypatch):
    train, inks, calls = fake_raw(monkeypatch)
    held = ["id-00", "id-02"]
    _, report = train.load_corpus_inks("x", {}, None, False, held_out_ids=held, limit_lines=3)
    assert report["few_shot"]["train_line_ids"] == ["id-01", "id-03", "id-04"]
    rest = {i.id for i in inks} - set(held)
    assert calls[0] == ({i.id for i in inks}, rest)                        # candidates: fitted on all but the held
    assert calls[1] == ({"id-01", "id-03", "id-04"} | set(held), {"id-01", "id-03", "id-04"})


def test_a_dropped_held_out_line_stops_the_run(monkeypatch):
    train, _, _ = fake_raw(monkeypatch, drop={"id-30"})
    with pytest.raises(ValueError, match="held-out"):
        train.load_corpus_inks("x", {}, None, False, held_out_ids=["id-30"], limit_ids=["id-01"])
    train, _, _ = fake_raw(monkeypatch, drop={"id-01"})
    _, report = train.load_corpus_inks("x", {}, None, False, held_out_ids=["id-30"], limit_ids=["id-01", "id-02"])
    assert report["few_shot"]["train_line_ids"] == ["id-02"] and report["dropped_ids"] == ["id-01"]


def test_read_ids_and_check_held_out(tmp_path):
    f = tmp_path / "ids"
    f.write_text("# held out\nid-01\n\n  id-02  # second\n")
    assert dataset.read_ids(str(f)) == ["id-01", "id-02"]
    inks = [capture_line(1), capture_line(2), capture_line(3, kind="word")]
    assert dataset.check_held_out(inks, ["id-01"]) == {"id-01"}
    for bad in ([], ["id-03"], ["nope"]):                                  # a word is not a held-out line
        with pytest.raises(ValueError):
            dataset.check_held_out(inks, bad)


@pytest.mark.parametrize("argv, message", [
    (["--brush-cache", "CACHE"], "give --writer b<number>"),
    (["--writer", "b3"], "give --brush-cache"),
    (["--writer", "b4", "--brush-cache", "CACHE"], "has no writer b4"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--panel", "PANEL"], "go together"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--panel", "PANEL", "--pool", "2", "--limit-lines", "2"],
     "names both sides"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--panel", "PANEL", "--pool", "5"], "pool of b3 has 2"),
    (["--writer", "b7", "--brush-cache", "CACHE", "--panel", "PANEL", "--pool", "1"], "no writer 'b7'"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--held-out-ids", "EMPTY"], "lists no ids"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--held-out-ids", "MISSING"], "--held-out-ids"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--held-out-ids", "HELD", "--train-all"], "holds out nothing"),
    (["--writer", "b3", "--brush-cache", "CACHE", "--held-out-ids", "HELD", "--limit-ids", "HELD"], "never be trained"),
    (["--held-out-ids", "HELD", "--limit-lines", "3"], "--lines-only"),
])
def test_bad_options_stop_before_the_data(argv, message, cache, tmp_path, monkeypatch, capsys):
    from hw import train
    (tmp_path / "EMPTY").write_text("# nothing\n")
    (tmp_path / "HELD").write_text("brush-b3-004\n")
    (tmp_path / "PANEL").write_text(json.dumps({"writers": [
        {"writer": "b3", "pool": ["brush-b3-000", "brush-b3-001"], "held_out": ["brush-b3-004"]}]}))
    names = {"CACHE": cache, "EMPTY": str(tmp_path / "EMPTY"), "HELD": str(tmp_path / "HELD"),
             "PANEL": str(tmp_path / "PANEL"), "MISSING": str(tmp_path / "MISSING")}
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch"] + [names.get(a, a) for a in argv])
    assert message in capsys.readouterr().err


def test_panel_and_brush_options_reach_the_data(cache, tmp_path, monkeypatch):
    import torch
    from hw import train

    class Stop(Exception):
        pass
    seen = {}

    def stop(*a, **k):
        seen.update(k)
        raise Stop
    (tmp_path / "PANEL").write_text(json.dumps({"writers": [
        {"writer": "b3", "pool": ["brush-b3-000", "brush-b3-001"], "held_out": ["brush-b3-004"]}]}))
    base = tmp_path / "base"
    base.mkdir()
    (base / "stats.json").write_text("{}")
    monkeypatch.setattr(train, "load_corpus_inks", stop)
    monkeypatch.setattr(train, "ensure_base", lambda d: None)
    monkeypatch.setattr(train, "build_model", lambda d, c: (torch.nn.Linear(1, 1), {"mu": [0, 0, 0], "std": [1, 1, 1]}))
    with pytest.raises(Stop):
        train.main(["--out", str(tmp_path / "run"), "--base", str(base), "--no-fetch", "--writer", "b3",
                    "--brush-cache", cache, "--panel", str(tmp_path / "PANEL"), "--pool", "1"])
    assert seen["limit_ids"] == ["brush-b3-000"] and seen["held_out_ids"] == ["brush-b3-004"]
    assert seen["brush_cache"] == cache and seen["lines_only"] is True and seen["legacy"] is False


def test_evaluate_options_stop_before_loading(cache, tmp_path, monkeypatch, capsys):
    import evaluate
    monkeypatch.setattr(evaluate.Synthesizer, "load", lambda d: pytest.fail("the model was loaded"))
    for argv, message in ((["--writer", "b3"], "give --brush-cache"),
                          (["--writer", "finn", "--brush-cache", cache], "b<number>"),
                          (["--writer", "b4", "--brush-cache", cache], "no writer b4"),
                          (["--writer", "b3", "--brush-cache", cache, "--panel", "x"], "go together")):
        with pytest.raises(SystemExit):
            evaluate.main([str(tmp_path)] + argv)
        assert message in capsys.readouterr().err


# ------------------------------------------------------------ end to end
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
def test_train_and_evaluate_another_writer(tmp_path, monkeypatch):
    """The main writer's first 40 lines, stored as BRUSH writer b7 (no
    timestamps, BRUSH's file format), go through training and the evaluation's
    choice of real lines exactly as a BRUSH writer would."""
    import argparse

    import evaluate
    from hw import train
    from hw.sampling import Synthesizer

    monkeypatch.chdir(ROOT)
    cache = scratch_cache(tmp_path)
    own = sources.load_all(cache, fetch=False, writer="finn", legacy=False, lines_only=True)
    own = sorted(own, key=lambda i: (i.meta["created_at"], i.id))[:40]
    lines = []
    for sid, ink in enumerate(own):
        pts = ink.points.astype(np.float64)
        lines.append((7, sid, ink.text, pts, np.eye(len(ink.text))[np.arange(len(pts)) % len(ink.text)]))
    bcache = str(tmp_path / "brush")
    brush.prepare(None, bcache, lines=lines)
    ids = [f"brush-b7-{k:03d}" for k in range(40)]
    usable = [i.id for i in brush.load_writer(bcache, "b7")]
    pool, held = [i for i in ids[:20] if i in usable], [i for i in ids[30:] if i in usable]
    (tmp_path / "panel.json").write_text(json.dumps({"writers": [{"writer": "b7", "pool": pool, "held_out": held}]}))
    out = str(tmp_path / "run")
    train.main(["--out", out, "--cache", cache, "--no-fetch", "--brush-cache", bcache, "--writer", "b7",
                "--panel", str(tmp_path / "panel.json"), "--pool", "12", "--epochs", "1", "--epoch-items", "4",
                "--batch", "2", "--sample-every", "0", "--threads", "2", "--adapter", "lora", "--lora-rank", "2",
                "--lora-targets", "lstm", "--adapter-extra", "newchars"])
    with open(os.path.join(out, "best", "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)
    assert meta["writer"] == "b7" and meta["held_out_from"] == "panel" and meta["lines_only"] is True
    assert meta["held_out_line_ids"] == sorted(held) and meta["few_shot"]["train_line_ids"] == pool[:12]
    assert meta["args"]["brush_cache"] == bcache and meta["args"]["pool"] == 12

    # the evaluation compares with exactly those held-out lines, prepared with the training's own fit
    syn = Synthesizer.load(os.path.join(out, "best"))
    with open(os.path.join(ROOT, "artifacts", "base", "stats.json")) as f:
        stats = json.load(f)
    opts = dict(cache=cache, no_fetch=True, brush_cache=bcache, writer="b7", model_dir=out)
    real, info, report = evaluate.named_real_lines(syn, argparse.Namespace(panel=None, pool=None, **opts), stats, None)
    assert sorted(i.id for i in real) == sorted(held) and info == {"real_lines_from": "model", "fit_lines": 12}
    assert report["xh_model"] == meta["xh_model"] and report["step_xh"] == meta["step_xh"]
    # the same lines named by the panel give the same preparation
    real2, info2, report2 = evaluate.named_real_lines(
        syn, argparse.Namespace(panel=str(tmp_path / "panel.json"), pool=12, **opts), stats, None)
    assert info2["real_lines_from"] == "panel" and report2["xh_model"] == meta["xh_model"]
    assert all(np.array_equal(a.points, b.points) for a, b in zip(real, real2))
    # a model that never saw b7 (the base) needs the panel; with it, the fit comes from the pool's first n lines
    base = Synthesizer.load(os.path.join(ROOT, "artifacts", "base"))
    with pytest.raises(SystemExit):
        evaluate.named_real_lines(base, argparse.Namespace(panel=None, pool=None, **opts), stats, None)
    _, info3, report3 = evaluate.named_real_lines(
        base, argparse.Namespace(panel=str(tmp_path / "panel.json"), pool=12, **opts), stats, None)
    assert info3 == {"real_lines_from": "panel", "fit_lines": 12} and report3["xh_model"] == meta["xh_model"]
    # a panel whose held-out lines this model trained on is refused
    (tmp_path / "leak.json").write_text(json.dumps({"writers": [
        {"writer": "b7", "pool": pool[12:], "held_out": pool[:2]}]}))
    with pytest.raises(SystemExit):
        evaluate.named_real_lines(syn, argparse.Namespace(panel=str(tmp_path / "leak.json"), pool=1, **opts),
                                  stats, None)
