"""A writer's own dot length for the dot rule (prep.dot_slices).

The dots of i, j and the umlauts are told from the other short strokes of a
line by two fixed numbers: shorter than prep.DOT_MAX_LENGTH (0.5 x-heights)
and higher than prep.DOT_MIN_HEIGHT above the line.  They were set on one
hand.  A hand that sets its dots as small dashes or ticks (0.5 to 0.8
x-heights long) then has only about half of its dots found: the dot weight of
the loss (hw.train --dot-weight) misses the others, and a piece written
faithfully in that hand counts as lacking dots (hw.sampling: judge).

fit() picks, from a short list, the longest stroke that still counts as a dot
so that as many of the writer's own lines as possible show exactly the dots
their text calls for.  Used by hw.train --dot-rule writer; the result goes
into the model's meta (dot_max_length) and from there into the checks of
written pieces.  Without the switch everything keeps the fixed length.
"""
from __future__ import annotations

from . import prep

LENGTHS = (0.5, 0.6, 0.7, 0.8, 0.9, 1.0)   # candidates, in x-heights; the first is the fixed rule
MIN_LINES = 8                              # fewer lines with dots than this: keep the fixed rule
MIN_GAIN = 2                               # a longer dot has to set this many more lines right


def expected(text: str) -> int:
    """The dots a text calls for (as hw.sampling.expected_dots): one on every
    i and j, two on every umlaut."""
    return sum(text.count(c) for c in "ij") + 2 * sum(text.count(c) for c in "äöüÄÖÜ")


def tally(lines, max_length: float) -> dict:
    """How the dot rule with this length does on written lines (xh units):
    lines with exactly, fewer and more dots than their text calls for, and
    the dots found and called for in all of them."""
    out = {"lines": 0, "equal": 0, "fewer": 0, "more": 0, "found": 0, "expected": 0}
    for line in lines:
        want = expected(line.text)
        if not want:
            continue
        got = prep.dot_strokes(line, max_length)
        out["lines"] += 1
        out["equal" if got == want else "fewer" if got < want else "more"] += 1
        out["found"] += got
        out["expected"] += want
    return out


def fit(lines, lengths=LENGTHS, min_lines: int = MIN_LINES, min_gain: int = MIN_GAIN) -> tuple[float, dict]:
    """(longest stroke that counts as a dot, report) for one writer's lines.

    The fixed length stays unless a longer one sets at least `min_gain` more
    lines right; among the longer ones the one with the most right lines wins,
    the shorter of two equals.  With fewer than `min_lines` lines that call
    for a dot nothing is fitted."""
    fixed = tally(lines, prep.DOT_MAX_LENGTH)
    report = {"lines": fixed["lines"], "fixed": fixed, "length": prep.DOT_MAX_LENGTH}
    if fixed["lines"] < min_lines:
        return prep.DOT_MAX_LENGTH, report
    best, best_tally = prep.DOT_MAX_LENGTH, fixed
    for length in lengths:
        if length <= prep.DOT_MAX_LENGTH:
            continue
        t = tally(lines, length)
        if t["equal"] >= fixed["equal"] + min_gain and t["equal"] > best_tally["equal"]:
            best, best_tally = float(length), t
    report.update(length=best, fitted=best_tally)
    return best, report
