"""hw/balance.py: composed lines that favour a writer's rare characters."""
import collections

import numpy as np

from hw import balance
from hw.dataset import LineComposer
from hw.ink import Ink


def words(texts):
    out = []
    for k, t in enumerate(texts):
        n = 4 * len(t)
        pts = np.zeros((n, 3), dtype=np.float32)
        pts[:, 0] = np.linspace(0.0, len(t), n)
        out.append(Ink(pts, text=t, id=f"w{k}"))
    return out


TEXTS = ["der"] * 6 + ["rede"] * 3 + ["Zoo", "50%"]


def test_weights_sum_to_one_and_favour_rare_characters():
    p = balance.word_weights(TEXTS, 0.5)
    assert abs(p.sum() - 1.0) < 1e-12
    assert p[TEXTS.index("Zoo")] > 2 * p[TEXTS.index("der")]
    assert p[TEXTS.index("50%")] > 2 * p[TEXTS.index("rede")]


def test_power_zero_is_the_even_draw():
    assert np.allclose(balance.word_weights(TEXTS, 0.0), 1.0 / len(TEXTS))


def test_ratio_is_capped():
    p = balance.word_weights(["e" * 3] * 500 + ["Q"], 1.0, max_ratio=12.0)
    assert p.max() / p.min() <= 12.0 + 1e-9


def test_empty_and_negative():
    assert len(balance.word_weights([], 0.5)) == 0
    try:
        balance.word_weights(TEXTS, -1.0)
    except ValueError:
        pass
    else:
        raise AssertionError("a negative power must be refused")


def test_default_composer_is_unchanged():
    a = LineComposer(words(TEXTS), seed=3)
    b = LineComposer(words(TEXTS), seed=3, balance=0.0)
    assert b._p is None
    for _ in range(50):
        x, y = a.sample(), b.sample()
        assert x.text == y.text and np.array_equal(x.points, y.points)


def test_balanced_composer_shows_rare_characters_more_often():
    def share(bal):
        c = LineComposer(words(TEXTS), seed=5, balance=bal)
        n = collections.Counter()
        for _ in range(600):
            n.update(c.sample().text.split())
        return (n["Zoo"] + n["50%"]) / sum(n.values())
    assert share(0.5) > 1.4 * share(0.0)
