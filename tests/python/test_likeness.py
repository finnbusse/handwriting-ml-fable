"""The likeness scorecard and the blind sheet, on synthetic ink only."""
import json
import os
import sys

import numpy as np
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts"))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", ".."))

import blind_sheet  # noqa: E402
import likeness  # noqa: E402
from hw.ink import Ink  # noqa: E402

# a tiny synthetic "font": every letter a polyline in a unit box (x right, y down, baseline y=0)
SHAPES = {
    "n": [(0, 0), (0, -1), (0.3, -1), (0.6, -0.8), (0.6, 0)],
    "o": [(0.3, -1), (0, -0.5), (0.3, 0), (0.6, -0.5), (0.3, -1)],
    "l": [(0, -2.2), (0, -1), (0, 0)],
    "v": [(0, -1), (0.3, 0), (0.6, -1)],
    "t": [(0.3, -1.8), (0.3, 0), (0.5, 0), (0, -1), (0.6, -1)],
}


def hand_line(text, rng, size=1.0, slant=0.0, gap=1.5, tall=1.0, jitter=0.02, pts_per_seg=6):
    """One line of a synthetic hand: per letter one stroke; slant shears x by -y*slant."""
    strokes, x = [], 0.0
    for c in text:
        if c == " ":
            x += gap * size
            continue
        poly = np.array(SHAPES[c], dtype=float)
        poly[:, 1] = np.where(poly[:, 1] < -1.2, poly[:, 1] * tall, poly[:, 1])
        seg = []
        for p, q in zip(poly[:-1], poly[1:]):
            seg += [p + (q - p) * t for t in np.linspace(0, 1, pts_per_seg, endpoint=False)]
        seg = np.array(seg + [poly[-1]]) * size
        seg[:, 0] += x - seg[:, 1] * slant
        seg += rng.normal(0, jitter * size, seg.shape)
        eos = np.zeros(len(seg)); eos[-1] = 1.0
        strokes.append(np.column_stack([seg, eos]))
        x += 0.9 * size
    return Ink(np.concatenate(strokes), text=text, kind="line")


TEXTS = ["not on lot", "volt on ton", "lot to not vol", "tool not volt", "on to no lot", "vent not lot on"]
TEXTS = [t.replace("e", "o") for t in TEXTS] * 4


def hand(rng, slant=0.0, gap=1.5, tall=1.0, **kw):
    """24 lines of one hand; like a real hand it varies a little from line to line."""
    return [hand_line(t, rng, slant=slant + rng.normal(0, 0.05), gap=gap + rng.normal(0, 0.2),
                      tall=tall + rng.normal(0, 0.04), **kw) for t in TEXTS]


def test_features_see_slant_size_and_gap():
    rng = np.random.default_rng(0)
    up = likeness.feature_table(hand(rng))
    leaning = likeness.feature_table(hand(rng, slant=0.4))
    wide = likeness.feature_table(hand(rng, gap=3.0))
    big = likeness.feature_table(hand(rng, size=1.5))
    f = likeness.FEATURES.index
    med = lambda t, name: float(np.nanmedian(t[:, f(name)]))
    assert med(leaning, "slant_deg") > med(up, "slant_deg") + 10
    assert med(wide, "word_gap") > med(up, "word_gap") + 1.0
    assert med(big, "line_height") > 1.3 * med(up, "line_height")
    assert med(big, "width_per_char") > 1.3 * med(up, "width_per_char")


def test_position_orders_generic_half_way_and_own_hand():
    rng = np.random.default_rng(1)
    person = dict(slant=0.25, gap=2.3, tall=1.2)
    real = likeness.feature_table(hand(rng, **person))
    rows = list(range(0, len(TEXTS), 2))
    pick = lambda inks: likeness.feature_table([inks[r] for r in rows])
    written = {
        "generic": pick(hand(rng)),
        "half": pick(hand(rng, slant=0.125, gap=1.9, tall=1.1)),
        "own": pick(hand(rng, **person)),
        "other": pick(hand(rng, slant=-0.2, gap=1.0, tall=0.9)),
    }
    out = likeness.summarise(likeness.feature_scores(real, written, rows, splits=40), "generic")
    pos = {k: v["overall"] for k, v in out["models"].items()}
    assert pos["generic"] == 0.0
    assert pos["other"] < pos["generic"] < pos["half"] < pos["own"]
    assert 0.25 < pos["half"] < 0.75
    assert pos["own"] > 0.8
    assert "slant_deg" in out["features_used"] and "word_gap" in out["features_used"]


def test_visible_leaves_out_the_pen_speed():
    n = len(likeness.FEATURES)
    speed = [likeness.FEATURES.index(f) for f in likeness.PEN_SPEED]
    generic, floor = np.full(n, 2.0), np.full(n, 0.5)
    slow = floor.copy(); slow[speed] = 2.0            # looks like the person on the page, moves like the base
    out = likeness.summarise({"generic": generic, "floor": floor, "slow": slow}, "generic")
    m = out["models"]["slow"]
    assert m["visible"] == pytest.approx(1.0) and m["overall"] < 0.95
    assert out["models"]["generic"]["visible"] == 0.0


def test_feature_without_spread_gets_no_position():
    assert likeness.position(0.5, 0.4, 0.45) is None          # generic inside the person's own spread
    assert likeness.position(2.0, 0.5, 0.5) == pytest.approx(1.0)
    assert likeness.position(2.0, 0.5, 2.0) == pytest.approx(0.0)
    assert likeness.position(float("nan"), 0.5, 1.0) is None


def test_not_written_lines_are_ignored():
    rng = np.random.default_rng(2)
    real = likeness.feature_table(hand(rng, slant=0.3))
    rows = list(range(12))
    tab = likeness.feature_table([hand(rng)[r] for r in rows])
    holes = tab.copy(); holes[::4] = np.nan
    d = likeness.feature_scores(real, {"g": tab, "h": holes}, rows, splits=20)
    assert np.isfinite(d["h"][likeness.FEATURES.index("slant_deg")])


def test_attention_labels_are_monotone_and_cut_letters():
    phi = np.zeros((9, 5))
    for t, u in enumerate([0, 0, 1, 0, 1, 2, 2, 4, 4]):       # a step back (point 3) and the sentinel at the end
        phi[t, u] = 1.0
    lab = likeness.labels_from_attention(phi, n_chars=3)
    assert lab.tolist() == [0, 0, 1, 1, 1, 2, 2, -1, -1]
    pts = np.column_stack([np.arange(9.0), np.zeros(9), np.zeros(9)])
    cut = likeness.cut_points(pts, lab, "a b")                # the space and the two-point letter give no glyph
    assert [c for c, _ in cut] == []
    cut = likeness.cut_points(pts, np.array([0, 0, 0, 1, 1, 1, 2, 2, 2]), "abc")
    assert [c for c, _ in cut] == ["a", "b", "c"] and cut[1][1].shape == (3, 2)


def glyph_set(rng, n=8, **kw):
    out = []
    for c, poly in SHAPES.items():
        for _ in range(n):
            ink = hand_line(c, rng, **kw)
            out.append((c, likeness.normalise_glyph(ink.points[:, :2], 0.0, 0.0, kw.get("size", 1.0))))
    return out


def test_glyph_templates_distance_and_identity():
    rng = np.random.default_rng(3)
    own_a, own_b = glyph_set(rng, slant=0.4), glyph_set(rng, slant=0.4)
    generic, bigger = glyph_set(rng), glyph_set(rng, slant=0.4, size=2.0)
    tb = likeness.templates(own_b)
    d_own, per = likeness.template_distance(likeness.templates(own_a), tb)
    d_gen, _ = likeness.template_distance(likeness.templates(generic), tb)
    d_big, _ = likeness.template_distance(likeness.templates(bigger), tb)
    assert set(per) == set(SHAPES)
    assert d_own < 0.05 < d_gen                      # the same hand is close, the upright one is not
    assert d_big < 0.05                              # size is taken out: glyphs are in x-heights
    assert likeness.identity(own_a, tb)[0] > 0.95
    wrong = [("n" if c == "o" else c, g) for c, g in own_a]          # every o is claimed to be an n
    rate, n = likeness.identity(wrong, tb)
    assert n == len(own_a) and rate < 0.85
    assert likeness.templates(own_a[:2]) == {}       # too few glyphs give no template


def test_glyph_scores_anchor_the_own_hand_at_one():
    rng = np.random.default_rng(4)
    lines = lambda **kw: [glyph_set(rng, n=2, **kw) for _ in range(12)]
    real = lines(slant=0.4)
    rows = list(range(12))
    gs = likeness.glyph_scores(real, {"generic": lines(), "own": lines(slant=0.4)}, rows, splits=10)
    pos = likeness.position(gs["generic"]["distance"], gs["floor"]["distance"], gs["own"]["distance"], 0.01)
    assert pos > 0.8
    assert gs["floor"]["identity_top1"] > 0.9
    letters = likeness.letter_positions(gs, "generic", "own")
    assert letters and all(v > 0.5 for v in letters.values())


def test_blind_assignment_and_tally():
    first = blind_sheet.assign(10, seed=3)
    assert sorted(first) == ["a"] * 5 + ["b"] * 5 and first == blind_sheet.assign(10, seed=3)
    assert first != blind_sheet.assign(10, seed=4)
    votes = blind_sheet.empty_votes(10)
    with pytest.raises(ValueError):
        blind_sheet.tally(votes, first)
    for v in votes:                                   # model b always has one wrong word, a is always closer
        one = first[v["row"]]
        v.update(wrong_1=0 if one == "a" else 1, wrong_2=1 if one == "a" else 0, dots_1=0, dots_2=0,
                 closer=1 if one == "a" else 2)
    res = blind_sheet.tally(votes, first)
    assert res["a"]["wrong"] == 0 and res["b"]["wrong"] == 10
    assert res["worse_rows"] == {"a": 0, "b": 10, "tie": 0}
    assert res["a"]["closer"] == 10 and res["p_clean"] < 0.01 and res["p_likeness"] < 0.01
    assert blind_sheet.sign_test(5, 5) == 1.0 and blind_sheet.sign_test(0, 0) == 1.0


def test_blind_sheet_is_written(tmp_path):
    rng = np.random.default_rng(5)
    a, b, real = hand(rng)[:5], hand(rng, slant=0.3)[:5], hand(rng, slant=0.3)[:5]
    a[2] = None                                       # a row one model did not write is left out
    sheet = tmp_path / "sheet"
    out = blind_sheet.make(a, b, real, str(sheet), seed=1, per_sheet=3)
    assert out["rows"] == 4 and len(out["sheets"]) == 2
    assert all(os.path.getsize(sheet / s) > 1000 for s in out["sheets"])
    assert out["key"] == str(tmp_path / "sheet.key.json")
    key = json.load(open(out["key"]))
    assert key["source_rows"] == [0, 1, 3, 4] and len(key["first"]) == 4
    assert len(json.load(open(sheet / "votes.json"))) == 4
    # the folder a judge gets holds the sheets and the votes, never the key
    assert sorted(os.listdir(sheet)) == ["sheet_01.png", "sheet_02.png", "votes.json"]
    with pytest.raises(ValueError):
        blind_sheet.make(a, b, real, str(sheet), seed=1, key_file=str(sheet / "key.json"))


def test_written_lines_round_trip(tmp_path):
    rng = np.random.default_rng(6)
    inks = hand(rng)[:3] + [None]
    path = str(tmp_path / "w.json")
    likeness.save_inks(path, inks)
    back = likeness.load_inks(path)
    assert back[3] is None and back[0].text == inks[0].text
    assert np.allclose(back[1].points, inks[1].points, atol=1e-3)


def test_rows_of_a_few_line_model_and_its_held_out_lines():
    rng = np.random.default_rng(7)
    inks = hand(rng)[:10]
    for k, ink in enumerate(inks):                    # recorded in reverse order of their ids
        ink.id, ink.meta = f"line{k:02d}", {"created_at": f"2026-01-{28 - k:02d}"}
    assert likeness.choose_rows(inks, 4) == [0, 3, 6, 9]
    assert likeness.choose_rows(inks, 10, "first:3") == [7, 8, 9]          # the three earliest
    assert likeness.choose_rows(inks, 10, "after:3") == [0, 1, 2, 3, 4, 5, 6]
    assert likeness.choose_rows(inks, 2, "after:3") == [0, 6]
    with pytest.raises(ValueError):
        likeness.choose_rows(inks, 2, "last:3")
