"""Which of a writer's words to compose new lines from: rare characters first.

A person's few lines hold most capitals, digits and symbols once or twice
(the 50 starter sentences: "%", "&", "+", "/", "@", "€" once each, every
capital of C I J N O Q V X Y Z three times).  dataset.LineComposer draws its
words evenly, so a composed line shows such a character about as rarely as
the real lines do.  word_weights() gives every word a weight that grows with
the rarity of its rarest character among the writer's own words, so the same
strokes are seen in more contexts where it matters most.

Used by LineComposer(balance=...) (hw.train --compose-balance); 0 keeps the
even draw and with it every earlier result bit for bit.
"""
from __future__ import annotations

import collections

import numpy as np

MAX_RATIO = 12.0     # no word is drawn more than this many times as often as the least favoured one


def char_counts(texts) -> collections.Counter:
    """How often each character occurs in `texts` (spaces left out)."""
    c = collections.Counter()
    for t in texts:
        c.update(ch for ch in t if not ch.isspace())
    return c


def word_weights(texts, power: float = 0.5, max_ratio: float = MAX_RATIO) -> np.ndarray:
    """Probabilities for drawing each of `texts` (the writer's words).

    A word's weight is (1 / count of its rarest character) ** power, capped at
    `max_ratio` times the smallest weight, normalised to sum 1.  power 0 is the
    even draw, 1 would make every character's rarest word equally likely."""
    texts = list(texts)
    if not texts:
        return np.zeros(0)
    if power < 0:
        raise ValueError("power must not be negative")
    counts = char_counts(texts)
    w = np.array([(1.0 / min((counts[ch] for ch in t if not ch.isspace()), default=max(counts.values(), default=1)))
                  ** power for t in texts], dtype=np.float64)
    w = np.minimum(w, w.min() * max_ratio)
    return w / w.sum()
