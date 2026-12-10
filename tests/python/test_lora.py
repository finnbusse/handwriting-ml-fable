"""Adapters (hw/lora.py) and few-shot training (hw/train.py --limit-lines).

    python -m pytest tests/python/test_lora.py -q

The first tests use a small random network and run in seconds.  The last two
train for one tiny round on the writer's recordings (data_cache, no network)
and are skipped when the cache or the base model is missing; they take about
a minute together.
"""
import copy
import json
import os

import numpy as np
import pytest
import torch

from hw import dataset, lora
from hw.ink import Ink
from hw.model import SynthesisNetwork

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
V, N_BASE, H = 12, 9, 16                    # alphabet with padding; the last 3 characters count as appended


def tiny(seed=0):
    torch.manual_seed(seed)
    return SynthesisNetwork(V, hidden_size=H, window_components=3, mixtures=2)


def batch(seed=1, b=2, t=14, u=5):
    g = torch.Generator().manual_seed(seed)
    x = torch.randn(b, t, 3, generator=g) * 0.5
    x[..., 2] = (torch.rand(b, t, generator=g) < 0.2).float()
    tokens = torch.randint(1, V, (b, u), generator=g)
    tokens[0, -1] = V - 1                    # an appended character, so its rows get a gradient
    return x, tokens, torch.full((b,), u)


def make(model, kind="lora", rank=2, alpha=None, targets=("lstm", "window", "head"), extras=lora.EXTRAS,
         scaling="sqrt"):
    base = {n: p.detach().clone() for n, p in model.named_parameters()}
    for p in model.parameters():
        p.requires_grad_(False)
    ad = lora.create(base, kind, rank, alpha, targets, extras, n_base_chars=N_BASE, hidden=H, seed=3, scaling=scaling)
    return base, ad


def loss_of(model, weights, x, tokens, lengths):
    out = torch.func.functional_call(model, weights, (x, tokens, lengths))
    return -out.log_prob(x).mean()


def train_steps(model, base, ad, n=3, lr=1e-2):
    """A few steps as hw.train takes them (Adam, clipping, running average)."""
    params = lora.parameters(ad)
    opt = torch.optim.Adam(params, lr=lr)
    ema = {k: t.detach().clone() for k, t in ad["tensors"].items()}
    for s in range(n):
        x, tokens, lengths = batch(seed=10 + s)
        loss = loss_of(model, lora.merged(base, ad), x, tokens, lengths)
        opt.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(params, 5.0)
        opt.step()
        with torch.no_grad():
            for k, t in ad["tensors"].items():
                ema[k].mul_(0.5).add_(t.detach(), alpha=0.5)
    return ema


def numeric_rank(delta, rel=1e-4):
    sv = torch.linalg.svdvals(delta.double())
    return int((sv > rel * sv[0]).sum()) if sv[0] > 0 else 0


# ------------------------------------------------------------------ merging
def test_starts_exactly_at_the_base():
    model = tiny()
    base, ad = make(model)
    merged = lora.apply_adapter(base, ad)
    assert all(torch.equal(merged[k], base[k]) for k in base)


def test_merged_equals_apply_and_has_low_rank():
    model = tiny()
    base, ad = make(model, rank=2)
    ema = train_steps(model, base, ad)
    for tensors in (ad["tensors"], ema):                       # the raw weights and the running average alike
        a = lora.with_tensors(ad, tensors)
        merged = lora.apply_adapter(base, a)
        with torch.no_grad():
            live = lora.merged(base, a)
        for k, w in live.items():
            assert torch.allclose(merged[k], w, atol=0, rtol=0)
        for k, spec in ad["header"]["matrices"].items():
            delta = merged[k] - base[k]
            rows = ad["header"]["rows"].get(k, [])
            if rows:                                           # the newchars rows are a full-rank extra
                keep = [i for i in range(delta.shape[0]) if i not in set(rows)]
                delta = delta[keep]
            assert numeric_rank(delta) <= spec["rank"], k
            assert numeric_rank(delta) >= 1, k                 # and it did move


def test_rank_is_capped_by_the_matrix():
    model = tiny()
    _, ad = make(model, rank=8)
    assert ad["header"]["matrices"]["mixture.eos.weight"]["rank"] == 1
    assert ad["header"]["matrices"]["window.alpha.weight"]["rank"] == 3


def test_scale_is_per_matrix_and_recorded():
    """alpha / sqrt(r) (default) or alpha / r with the rank of the matrix itself, written into the header."""
    for scaling, f in (("sqrt", lambda a, r: a / r ** 0.5), ("rank", lambda a, r: a / r)):
        _, ad = make(tiny(), rank=8, alpha=4.0, scaling=scaling)
        h = ad["header"]
        assert h["scaling"] == scaling and h["alpha"] == 4.0
        for name, m in h["matrices"].items():
            assert m["scale"] == f(4.0, m["rank"]), name
        assert h["matrices"]["mixture.eos.weight"]["scale"] == 4.0          # capped at rank 1
    _, ad = make(tiny())
    assert ad["header"]["alpha"] == lora.DEFAULT_ALPHA and ad["header"]["scaling"] == "sqrt"
    with pytest.raises(ValueError):
        make(tiny(), scaling="nope")


def test_old_headers_without_scale_merge_as_before():
    """Adapters saved before the scale was stored per matrix used alpha / rank
    (with the global rank; matrices whose rank is capped now use their own)."""
    model = tiny()
    base, ad = make(model, rank=2, alpha=3.0, targets=("lstm",), scaling="rank")
    train_steps(model, base, ad)
    old = copy.deepcopy(ad["header"])
    del old["scaling"]
    for m in old["matrices"].values():
        del m["scale"]
    old_ad = {"header": old, "tensors": ad["tensors"]}
    new, was = lora.apply_adapter(base, ad), lora.apply_adapter(base, old_ad)
    assert all(torch.equal(new[k], was[k]) for k in new)


def test_sqrt_scaling_keeps_the_step_size_across_ranks():
    """The confound the scale is there to remove: with alpha = rank the update
    after a few Adam steps grows with the rank, with alpha / sqrt(rank) it
    stays about the same (hw/lora.py)."""
    def step_size(rank, alpha, scaling):
        model = tiny()
        base, ad = make(model, rank=rank, alpha=alpha, targets=("lstm",), extras=(), scaling=scaling)
        train_steps(model, base, ad, n=3, lr=1e-3)
        with torch.no_grad():
            return float((lora.merged(base, ad)["lstm2.W_xh"] - base["lstm2.W_xh"]).norm())
    grows = step_size(16, 16.0, "rank") / step_size(1, 1.0, "rank")
    flat = step_size(16, 8.0, "sqrt") / step_size(1, 8.0, "sqrt")
    assert grows > 2.5, grows
    assert 0.6 < flat < 1.6, flat


def test_matrices_without_saving_are_named():
    _, ad = make(tiny(), rank=2)
    info = lora.adapter_info(ad)
    # eos (1 x 3H): any rank-1 pair holds 1 + 3H numbers > 3H; window (3 x H) at rank 2: 2 * 19 < 48
    assert "mixture.eos.weight" in info["no_saving"]
    assert "window.alpha.weight" not in info["no_saving"]
    assert "lstm1.W_xh" not in info["no_saving"]
    _, ad = make(tiny(), rank=8)                                           # window capped at 3: 3 * 19 >= 48
    assert "window.alpha.weight" in lora.adapter_info(ad)["no_saving"]


def test_bias_kind_has_no_low_rank_part():
    model = tiny()
    base, ad = make(model, kind="bias")
    assert ad["header"]["matrices"] == {}
    names = set(lora.changed_names(ad))
    assert {n for n, p in base.items() if p.dim() == 1} <= names
    assert {"lstm1.W_xh", "lstm2.W_xh", "lstm3.W_xh"} <= names           # the newchars rows
    with pytest.raises(ValueError):
        make(tiny(), kind="bias", extras=())


# ---------------------------------------------------------------- gradients
def brute_force(base, ad, leaves):
    """W0 + scale * A @ B written out by hand for every weight, from the leaves."""
    h = ad["header"]
    out = {}
    for name, w0 in base.items():
        w = w0.clone()
        if name in h["matrices"]:
            r = h["matrices"][name]["rank"]                    # the matrix's own (possibly capped) rank
            s = h["alpha"] / (r ** 0.5 if h["scaling"] == "sqrt" else r)
            a, b = leaves[name + ".lora_a"], leaves[name + ".lora_b"]
            if name.endswith("W_xh"):                          # used as x @ W: (in, r) @ (r, out)
                w = w + s * a @ b
            else:                                              # nn.Linear: x @ W.T, down (in, r) = a.T, up (r, out) = b.T
                w = w + s * (a.T @ b.T).T
        if name in h["rows"]:
            add = torch.zeros_like(w0)
            for k, r in enumerate(h["rows"][name]):
                add = add + torch.nn.functional.one_hot(torch.tensor(r), w0.shape[0]).float()[:, None] \
                    * leaves[name + ".rows"][k][None, :]
            w = w + add
        if name in h["vectors"]:
            w = w + leaves[name + ".delta"]
        out[name] = w
    return out


@pytest.mark.parametrize("scaling", lora.SCALINGS)
def test_gradients_match_brute_force(scaling):
    model = tiny()
    base, ad = make(model, rank=3, alpha=6.0, scaling=scaling)
    g = torch.Generator().manual_seed(5)
    with torch.no_grad():                                      # no zero factor, so every gradient is informative
        for t in ad["tensors"].values():
            t.copy_(torch.randn(t.shape, generator=g) * 0.1)
    x, tokens, lengths = batch()

    params = lora.parameters(ad)
    loss_of(model, lora.merged(base, ad), x, tokens, lengths).backward()
    ours = {k: t.grad.clone() for k, t in ad["tensors"].items()}

    ref_model = copy.deepcopy(model)
    leaves = {k: t.detach().clone().requires_grad_(True) for k, t in ad["tensors"].items()}
    weights = brute_force(base, ad, leaves)
    for name, w in weights.items():                            # plain attributes instead of parameters
        owner, attr = name.rsplit(".", 1)
        mod = ref_model.get_submodule(owner)
        delattr(mod, attr)
        setattr(mod, attr, w)
    (-ref_model.forward(x, tokens, lengths).log_prob(x).mean()).backward()
    assert len(params) == len(ours)
    for k, gr in ours.items():
        assert torch.allclose(gr, leaves[k].grad, rtol=1e-4, atol=1e-6), k
        assert gr.abs().sum() > 0, k


# --------------------------------------------------------- frozen and saved
def test_frozen_weights_stay_bitwise_and_trained_ones_move(tmp_path):
    model = tiny()
    before = {n: p.detach().clone() for n, p in model.named_parameters()}
    base, ad = make(model, targets=("lstm",), extras=("newchars",))
    start = {k: t.detach().clone() for k, t in ad["tensors"].items()}
    ema = train_steps(model, base, ad, n=3)
    for n, p in model.named_parameters():                      # the network itself is never written to
        assert torch.equal(p, before[n]), n
    for k, t in ad["tensors"].items():
        assert not torch.equal(t, start[k]), k
    merged = lora.apply_adapter(base, lora.with_tensors(ad, ema))
    changed = set(lora.changed_names(ad))
    assert changed == {"lstm1.W_xh", "lstm2.W_xh", "lstm3.W_xh"}
    for n in base:
        if n not in changed:
            assert torch.equal(merged[n], base[n]), n
    # the newchars rows of W_xh move by the row delta, the other rows by the low-rank part only
    rows = ad["header"]["rows"]["lstm1.W_xh"]
    assert rows == [3 + k for k in range(N_BASE, V)] == lora.new_char_rows("lstm1.W_xh", V, N_BASE, H)
    assert lora.new_char_rows("lstm2.W_xh", V, N_BASE, H) == [3 + H + k for k in range(N_BASE, V)]

    path = str(tmp_path / "adapter.pt")
    lora.save(lora.with_tensors(ad, ema), path)
    back = lora.load(path)                                     # torch.load(weights_only=True) inside
    assert back["header"] == json.loads(json.dumps(ad["header"]))
    again = lora.apply_adapter(base, back)
    assert all(torch.equal(again[n], merged[n]) for n in merged)
    info = lora.adapter_info(back)
    assert info["params"] == sum(t.numel() for t in ema.values())
    assert info["bytes_float32"] == 4 * info["params"] and info["bytes_float16"] == 2 * info["params"]


# ------------------------------------------------------------------ few-shot
def capture_line(text, created, session="s1"):
    ink = Ink(np.array([[0.0, 0.0, 0.0], [1.0, -1.0, 1.0]]), text=text, id=f"id-{text}", source="handwriting-fable",
              kind="line", meta={"created_at": created, "session": session})
    return ink


def test_few_shot_takes_the_earliest_training_lines():
    rng = np.random.default_rng(0)
    words = ["Haus", "Baum", "Tisch", "Stuhl", "Lampe", "Fenster", "Garten", "Wolke"]
    inks = []
    for k in range(80):                                        # created_at deliberately not in list order
        text = " ".join(rng.choice(words, 3)) + f" {k}"
        inks.append(capture_line(text, f"2026-11-{1 + (k * 37) % 28:02d}T10:{k % 60:02d}:00Z"))
    train, val = dataset.split(inks)
    train_ids, held_out = dataset.few_shot_lines(inks, 20)
    assert held_out == {i.id for i in val} and held_out
    assert not set(train_ids) & held_out
    by_time = sorted(train, key=lambda i: (i.meta["created_at"], i.id))
    assert train_ids == [i.id for i in by_time[:20]]
    r1, h1 = dataset.few_shot_lines(inks, 20, "random", seed=4)
    r2, _ = dataset.few_shot_lines(inks, 20, "random", seed=4)
    assert r1 == r2 and h1 == held_out and not set(r1) & held_out
    with pytest.raises(ValueError):
        dataset.few_shot_lines(inks, len(train) + 1)


def test_few_shot_takes_exactly_the_listed_lines(monkeypatch):
    train, inks = fake_corpus(monkeypatch)
    tr, val = dataset.split(inks)
    want = [tr[7].id, tr[2].id, tr[30].id, tr[2].id]                      # in this order, one given twice
    ids, held_out = dataset.few_shot_lines(inks, None, ids=want)
    assert ids == [tr[7].id, tr[2].id, tr[30].id] and held_out == {i.id for i in val}
    with pytest.raises(ValueError, match="held out"):                      # a held-out line may not be trained on
        dataset.few_shot_lines(inks, None, ids=[tr[0].id, val[0].id])
    with pytest.raises(ValueError, match="not among"):
        dataset.few_shot_lines(inks, None, ids=[tr[0].id, "no-such-line"])
    with pytest.raises(ValueError):
        dataset.few_shot_lines(inks, None, ids=[])
    _, report = train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_ids=want)
    fs = report["few_shot"]
    assert fs["train_line_ids"] == ids and fs["limit_lines"] == 3 and fs["limit_order"] == "ids"
    _, by_n = train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_lines=3)
    assert fs["held_out_ids"] == by_n["few_shot"]["held_out_ids"]          # scored on the same lines as any n


def test_cache_never_serves_another_fit(tmp_path, monkeypatch):
    calls = []

    def fake(raw, base_stats, verbose=True, calibration="letters", line_size="session", fit=None):
        calls.append(fit)
        return [], {"fit": sorted(fit) if fit else None}

    raw = [capture_line("ab cd", "1"), capture_line("ef gh", "2")]
    monkeypatch.setattr(dataset, "calibrate", fake)
    for fit in (None, {"id-ab cd"}, {"id-ef gh"}, {"id-ab cd"}, None):
        _, report = dataset.calibrate_cached(raw, {"points_per_char": 26.0}, str(tmp_path), fit=fit)
        assert report["fit"] == (sorted(fit) if fit else None)
    assert len(calls) == 3


def fake_corpus(monkeypatch, drop=()):
    """load_corpus_inks on 60 synthetic lines; the preparation fitted on a
    subset drops the recordings in `drop`."""
    from hw import train
    inks = [capture_line(f"Haus Baum {k}", f"2026-11-01T10:{k:02d}:00Z") for k in range(60)]
    monkeypatch.setattr(train.sources, "load_all", lambda *a, **k: list(inks))
    monkeypatch.setattr(dataset, "load_exclusions", lambda: {})
    monkeypatch.setattr(dataset, "apply_exclusions", lambda raw, ex: (raw, []))
    monkeypatch.setattr(dataset, "calibrate_cached", lambda raw, *a, fit=None, **k: (
        [r for r in raw if fit is None or r.id not in drop], {"counts": {}}))
    return train, inks


def test_few_shot_fails_when_a_held_out_line_is_dropped(monkeypatch):
    train, inks = fake_corpus(monkeypatch)
    _, report = train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_lines=5)
    held = report["few_shot"]["held_out_ids"]
    assert held and report["few_shot"]["dropped_ids"] == []
    train, _ = fake_corpus(monkeypatch, drop={held[0]})
    with pytest.raises(ValueError, match="held-out"):
        train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_lines=5)
    train, _ = fake_corpus(monkeypatch, drop={report["few_shot"]["train_line_ids"][0]})
    _, rep = train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_lines=5)
    assert len(rep["few_shot"]["train_line_ids"]) == 4                     # a dropped training line is recorded only
    # (on the real recordings, first/random n = 5 or 6 drop a held-out line and stop; n >= 8 do not)


def test_data_snapshot_names_the_recordings(monkeypatch):
    train, inks = fake_corpus(monkeypatch)
    a = train.data_snapshot(inks)
    assert a == train.data_snapshot(list(reversed(inks))) and a["recordings"] == 60
    assert a != train.data_snapshot(inks[1:])
    _, report = train.load_corpus_inks("x", {}, None, False, lines_only=True, legacy=False, limit_lines=5)
    assert report["data_snapshot"] == a                                    # the full set, not just the n lines


@pytest.mark.parametrize("argv, message", [
    (["--adapter", "bias", "--adapter-extra"], "trains nothing"),
    (["--adapter", "lora", "--lora-rank", "0"], "at least 1"),
    (["--limit-lines", "5"], "--lines-only"),
    (["--limit-ids", "LIST"], "--lines-only"),
    (["--lines-only", "--no-legacy", "--limit-ids", "LIST", "--limit-lines", "5"], "not both"),
    (["--lines-only", "--no-legacy", "--limit-ids", "EMPTY"], "lists no ids"),
    (["--lines-only", "--no-legacy", "--limit-ids", "MISSING"], "--limit-ids"),
])
def test_bad_adapter_options_stop_before_the_data(argv, message, tmp_path, monkeypatch, capsys):
    from hw import train
    (tmp_path / "LIST").write_text("id-a\n")
    (tmp_path / "EMPTY").write_text("# nothing chosen\n\n")
    argv = [str(tmp_path / a) if a in ("LIST", "EMPTY", "MISSING") else a for a in argv]
    monkeypatch.setattr(train, "load_corpus_inks", lambda *a, **k: pytest.fail("the data was prepared"))
    with pytest.raises(SystemExit):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch"] + argv)
    assert message in capsys.readouterr().err


# -------------------------------------------- on the writer's recordings
def have_data():
    return (os.path.isdir(os.path.join(ROOT, "data_cache", "finnbusse__handwriting-fable"))
            and os.path.exists(os.path.join(ROOT, "artifacts", "base", "model.pt")))


def scratch_cache(tmp_path):
    """The recordings of the real cache, with prepared sets written elsewhere."""
    cache = tmp_path / "cache"
    cache.mkdir()
    for d in os.listdir(os.path.join(ROOT, "data_cache")):
        if d.startswith("finnbusse__"):
            os.symlink(os.path.join(ROOT, "data_cache", d), cache / d)
    return str(cache)


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_few_shot_preparation_sees_only_its_lines(tmp_path, monkeypatch):
    from hw.train import Corpus, load_corpus_inks
    from hw.charset import DEFAULT_CHARSET, Charset

    monkeypatch.chdir(ROOT)
    cache = scratch_cache(tmp_path)
    with open(os.path.join(ROOT, "artifacts", "base", "stats.json")) as f:
        stats = json.load(f)
    opts = dict(writer="finn", legacy=False, lines_only=True, calibration="letters", line_size="blend")
    full, full_report = load_corpus_inks(cache, stats, None, False, **opts)
    _, val_full = dataset.split(full)
    inks, report = load_corpus_inks(cache, stats, None, False, limit_lines=20, **opts)
    fs = report["few_shot"]
    # the held-out lines are those of the run without the limit, the training lines the 20 earliest of the rest
    assert set(fs["held_out_ids"]) == {i.id for i in val_full}
    assert not set(fs["train_line_ids"]) & set(fs["held_out_ids"])
    rest = sorted((i for i in full if i.id not in set(fs["held_out_ids"])), key=lambda i: (i.meta["created_at"], i.id))
    assert fs["train_line_ids"] == [i.id for i in rest[:20]]
    assert {i.id for i in inks} == set(fs["train_line_ids"]) | set(fs["held_out_ids"])

    # every writer-wide number comes from the 20 lines: preparing them alone gives the same numbers and ink
    from hw import sources
    raw = [r for r in sources.load_all(cache, fetch=False, writer="finn", legacy=False, lines_only=True)
           if r.id in set(fs["train_line_ids"])]
    alone, alone_report = dataset.calibrate(raw, stats, verbose=False, calibration="letters", line_size="blend")
    for k in ("xh_model", "step_xh", "tall_ratio", "points_per_char"):
        assert report[k] == alone_report[k], k
    assert full_report["xh_model"] != report["xh_model"]                  # it did change
    by_id = {i.id: i for i in inks}
    for i in alone:
        assert np.array_equal(by_id[i.id].points, i.points)

    # the corpus holds out exactly those lines and measures the word gaps on the 20 alone
    corpus = Corpus(inks, report, Charset(DEFAULT_CHARSET), [0, 0, 0], [1, 1, 1],
                    held_out=set(fs["held_out_ids"]))
    assert {i.id for i in corpus.val_lines} == {i.id for i in val_full}
    assert len(corpus.train_lines) == 20
    assert corpus.gap == dataset.measure_gaps(corpus.train_lines)


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_lora_options_under_bias_are_reported(tmp_path, monkeypatch, capsys):
    from hw import train

    class Stop(Exception):
        pass

    def stop(*a, **k):
        raise Stop
    monkeypatch.chdir(ROOT)
    monkeypatch.setattr(train, "load_corpus_inks", stop)
    with pytest.raises(Stop):
        train.main(["--out", str(tmp_path / "run"), "--no-fetch", "--adapter", "bias", "--lora-rank", "4",
                    "--lora-targets", "lstm"])
    out = capsys.readouterr().out
    assert "--lora-rank --lora-targets has no effect" in out


@pytest.mark.skipif(not have_data(), reason="needs data_cache and artifacts/base")
def test_adapter_run_saves_merged_weights_and_adapter(tmp_path, monkeypatch):
    from hw import train
    from hw.model import load_state
    from hw.sampling import Synthesizer

    monkeypatch.chdir(ROOT)
    out = str(tmp_path / "run")
    train.main(["--out", out, "--cache", scratch_cache(tmp_path), "--no-fetch", "--lines-only", "--no-legacy",
                "--limit-lines", "8", "--epochs", "1", "--epoch-items", "4", "--batch", "2", "--sample-every", "0",
                "--threads", "2", "--adapter", "lora", "--lora-rank", "2", "--lora-targets", "lstm",
                "--adapter-extra", "newchars"])
    best = os.path.join(out, "best")
    syn = Synthesizer.load(best)                                           # an ordinary model directory
    saved = load_state(os.path.join(best, "model.pt"))
    assert all(torch.equal(syn.model.state_dict()[k], saved[k]) for k in saved)
    merged = lora.merge_files(os.path.join(ROOT, "artifacts", "base"), os.path.join(best, "adapter.pt"))
    assert all(torch.equal(merged[k], saved[k]) for k in saved)          # base + adapter.pt = model.pt, bit for bit
    ad = lora.load(os.path.join(best, "adapter.pt"))
    base = lora.base_state(os.path.join(ROOT, "artifacts", "base"), ad["header"]["charset"])
    changed = set(lora.changed_names(ad))
    assert changed == {"lstm1.W_xh", "lstm2.W_xh", "lstm3.W_xh"}
    for k in saved:
        assert torch.equal(saved[k], base[k]) == (k not in changed), k
    with open(os.path.join(best, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)
    assert meta["adapter"]["kind"] == "lora" and meta["adapter"]["rank"] == 2
    assert meta["adapter"]["scaling"] == "sqrt" and meta["adapter"]["alpha"] == lora.DEFAULT_ALPHA
    assert meta["adapter"]["scales"]["lstm1.W_xh"] == lora.DEFAULT_ALPHA / 2 ** 0.5
    assert meta["adapter"]["base"]["sha256"] == lora.file_sha256(os.path.join(ROOT, "artifacts", "base", "model.pt"))
    assert meta["adapter"]["base"]["dir"] == os.path.normpath("artifacts/base")    # as given, not only its name
    assert meta["few_shot"]["limit_lines"] == 8 and len(meta["few_shot"]["train_line_ids"]) == 8
    # traceable from the model directory alone: every option, the data snapshot, the held-out lines
    assert meta["args"]["limit_lines"] == 8 and meta["args"]["lr"] == 2e-4 and meta["args"]["no_legacy"] is True
    assert meta["data_snapshot"]["recordings"] > 8 and len(meta["data_snapshot"]["ids_sha256"]) == 64
    assert meta["held_out_line_ids"] and not set(meta["held_out_line_ids"]) & set(meta["few_shot"]["train_line_ids"])
    with open(os.path.join(out, "history.json"), encoding="utf-8") as f:
        h = json.load(f)[-1]
    # the mix of the epoch and the gradient norm before clipping are logged
    assert h["real_items"] <= 4 and h["grad_norm"] > 0 and 0 <= h["clipped"] <= 1
    raw = lora.load(os.path.join(out, "last", "raw.pt"))                   # the raw adapter, for completeness
    assert set(raw["tensors"]) == set(ad["tensors"])
    with pytest.raises(SystemExit):                                        # adapters are not resumed
        train.main(["--out", str(tmp_path / "again"), "--resume-from", out, "--no-fetch"])
