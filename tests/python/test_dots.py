"""hw/dots.py: a writer's own dot length, and its way into the dot weight and the check of written pieces."""
import numpy as np
import torch

from hw import dots, prep
from hw.charset import DEFAULT_CHARSET, Charset
from hw.ink import Ink
from hw.sampling import Synthesizer, expected_dots


def line(text: str, dot_length: float, k: int = 0) -> Ink:
    """A synthetic line in xh units (y down, baseline 0): every letter a zigzag one x-height tall, every i
    followed by its dot, a stroke `dot_length` long at 1.6 x-heights."""
    strokes, x = [], 0.0
    for ch in text:
        if ch == " ":
            x += 2.0
            continue
        n = 9
        xs = x + np.linspace(0.0, 0.7, n)
        ys = -np.abs(np.sin(np.linspace(0.0, 2 * np.pi, n)))
        ys[0] = ys[-1] = 0.0
        strokes.append(np.column_stack([xs, ys]))
        if ch == "i":
            strokes.append(np.column_stack([x + 0.3 + np.linspace(0.0, dot_length, 4), np.full(4, -1.6)]))
        x += 0.9
    pts = []
    for s in strokes:
        e = np.zeros(len(s))
        e[-1] = 1.0
        pts.append(np.column_stack([s, e]))
    return Ink(np.vstack(pts).astype(np.float32), text=text, id=f"l{k}", kind="line", source="test")


TEXTS = ["mit mir", "nie wie", "die drei", "sie leise", "wir eilen", "ein lied", "viel zeit", "mein teil", "dein ziel", "kein bier"]


def lines(dot_length: float, n: int = len(TEXTS)):
    return [line(t, dot_length, k) for k, t in enumerate(TEXTS[:n])]


def test_expected_agrees_with_the_sampler():
    for t in TEXTS + ["Fünf Äpfel und zwölf Nüsse", "jung", ""]:
        assert dots.expected(t) == expected_dots(t)


def test_default_rule_is_the_fixed_length():
    for ink in lines(0.3) + lines(0.7):
        assert prep.dot_strokes(ink) == prep.dot_strokes(ink, prep.DOT_MAX_LENGTH)
        assert [(s.start, s.stop) for s in prep.dot_slices(ink)] == \
               [(s.start, s.stop) for s in prep.dot_slices(ink, prep.DOT_MAX_LENGTH)]


def test_tally_short_dots_and_dashes():
    short, dashes = lines(0.3), lines(0.7)
    t = dots.tally(short, 0.5)
    assert t["equal"] == t["lines"] == len(TEXTS) and t["found"] == t["expected"]
    t = dots.tally(dashes, 0.5)
    assert t["equal"] == 0 and t["found"] == 0 and t["fewer"] == len(TEXTS)
    t = dots.tally(dashes, 1.0)
    assert t["equal"] == len(TEXTS) and t["found"] == t["expected"]


def test_fit_keeps_the_fixed_length_when_it_is_right():
    length, report = dots.fit(lines(0.3))
    assert length == prep.DOT_MAX_LENGTH and report["fixed"]["equal"] == len(TEXTS)


def test_fit_finds_a_hand_of_dashes():
    length, report = dots.fit(lines(0.7))
    assert length == 0.8                                  # the shortest candidate that sets every line right
    assert report["fitted"]["equal"] == len(TEXTS) and report["fixed"]["equal"] == 0


def test_fit_needs_enough_lines_and_a_real_gain():
    assert dots.fit(lines(0.7, n=dots.MIN_LINES - 1))[0] == prep.DOT_MAX_LENGTH
    mixed = lines(0.3)[:9] + [line(TEXTS[9], 0.7, 9)]     # one line of ten would gain: below MIN_GAIN
    assert dots.fit(mixed)[0] == prep.DOT_MAX_LENGTH


def test_corpus_dot_weight_follows_the_rule():
    from hw import train
    charset = Charset(DEFAULT_CHARSET)
    kw = dict(charset=charset, mu=[0.0, 0.0, 0.0], std=[1.0, 1.0, 1.0], train_all=True, dot_weight=4.0)
    dashes = lines(0.7)
    fixed = train.Corpus(dashes, {"xh_model": 100.0}, **kw)
    own = train.Corpus(dashes, {"xh_model": 100.0}, dot_rule="writer", **kw)
    assert fixed.dot_length == prep.DOT_MAX_LENGTH and fixed.dot_fit is None
    assert own.dot_length == 0.8 and own.dot_fit["fitted"]["equal"] == len(TEXTS)
    assert float(fixed.point_weights(dashes[0]).max()) == 1.0          # the fixed rule sees no dot
    w = own.point_weights(dashes[0])
    assert float(w.max()) == 4.0 and int((w == 4.0).sum()) >= 4 * dashes[0].text.count("i")
    short = lines(0.3)
    a = train.Corpus(short, {"xh_model": 100.0}, **kw)
    b = train.Corpus(short, {"xh_model": 100.0}, dot_rule="writer", **kw)
    for ink in short:                                     # a hand the fixed rule fits: nothing changes
        assert np.array_equal(a.point_weights(ink), b.point_weights(ink))


def test_judge_reads_the_models_dot_length():
    charset = Charset(DEFAULT_CHARSET)
    ink = line("mit mir", 0.7)

    def missing(meta):
        syn = Synthesizer(torch.nn.Identity(), charset, [0.0, 0.0, 0.0], [1.0, 1.0, 1.0], meta)
        p = ink.points.copy()
        p[:, :2] *= meta["xh_model"]                      # written pieces are in model units
        probe = Ink(p, text=ink.text, kind="line", source="generated", meta={"ok": True, "problems": []})
        return syn.judge(probe).meta["missing_dots"]
    assert missing({"xh_model": 100.0}) == 2              # the fixed rule: both dashes count as missing dots
    assert missing({"xh_model": 100.0, "dot_max_length": 1.0}) == 0


def test_the_evaluation_counts_with_a_given_length():
    import os
    import sys
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "scripts"))
    import panel_study
    import umlaut_check
    ink = line("mit mir", 0.7)
    p = ink.points.copy()
    p[:, :2] *= 100.0
    written = ink.copy(points=p)
    assert umlaut_check.dots(written, 100.0) == 0                     # the fixed rule, as before
    assert umlaut_check.dots(written, 100.0, 1.0) == 2
    # a study cell may score a model under a writer's own dot length (scripts/evaluate.py --dot-length)
    root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    cell = {"writer": "b12", "base": "x", "method": "lora", "rank": 16, "pool": 50,
            "eval_variants": {"own": ["--dot-length", "0.7"]}}
    c = panel_study.check_cell(cell, os.path.join(root, "data", "panels", "brush12.json"))
    assert c["eval_variants"] == {"own": ["--dot-length", "0.7"]}


def test_the_export_carries_the_dot_length_only_when_the_model_has_one(tmp_path):
    import json

    import torch

    from hw.export import export
    from hw.model import SynthesisNetwork
    charset = "abc "
    net = SynthesisNetwork(len(charset) + 1, hidden_size=8, window_components=2, mixtures=2)

    def manifest(name, extra):
        src, out = tmp_path / name, tmp_path / (name + "-web")
        src.mkdir()
        torch.save(net.state_dict(), src / "model.pt")
        meta = {"charset": charset, "mu": [0.0, 0.0], "std": [1.0, 1.0], "xh_model": 100.0, **extra}
        (src / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        export(str(src), str(out))
        return json.loads((out / "model.json").read_text(encoding="utf-8"))
    assert "dot_max_length" not in manifest("fixed", {})              # a manifest as before
    assert manifest("writer", {"dot_rule": "writer", "dot_max_length": 0.8})["dot_max_length"] == 0.8
