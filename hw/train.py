"""Fine-tune the pretrained synthesis network on one writer.

    python -m hw.train --out runs/v1

What makes this work with little data
  * the pretrained network already knows how to write; we only teach it a hand
  * all recordings are size-normalised and resampled to look like its
    pretraining data (hw.dataset.calibrate)
  * single words are laid out as lines on the fly, freshly combined every
    epoch, so the network sees spaces and never the same line twice
  * real recorded lines are mixed in with their true spacing
  * the alphabet is extended (umlauts, sharp s ...) without disturbing the
    known characters
  * a fixed budget of 20 rounds with a falling learning rate; what is saved
    is a running average of the weights (steadier than any single step), and
    the last round is the one kept: the held-out likelihood prefers a round
    near 12, yet on written samples the last round is as steady and sets more
    dots (old recipe: 69 % against 63 % of the dots, 11 % against 13 % of the
    delivered pieces lacking one)
  * the dots of i, j and the umlauts count four times in the loss: whether to
    go back for a dot is one decision in hundreds of points and the one the
    network got wrong most often (pieces lacking a dot at the first attempt:
    16 % without the weight, 4 % with it; no more false dots)
  * the pen position the network is shown carries a small random error and the
    target leads back to the true path (jittered): teacher forcing never shows
    the network its own deviations.  A reader trained on the real recordings
    misreads 7 points fewer of the written pieces with it
  * every word of a recorded line is set on the line first, and a line keeps
    only half of its deviation from its session's letter size: written pages
    then vary less in level and size
  * held-out lines are judged after correcting for over-confidence: with
    little data the network soon predicts too narrow a spread, which makes the
    plain likelihood worse although the writing keeps getting better.  One
    constant added to all predicted log standard deviations removes that.  It
    is only a way of scoring: the saved weights stay as trained.  (Folding the
    constant into them was tried and made the writing unsteady: 10 % more
    spread at every pen step let the pen slide off the line in 3.6 % of the
    written pieces instead of 0.6 %.  The letter size the narrow spread costs
    is restored by the page layout, see hw/page.py: measure_size.)
"""
from __future__ import annotations

import argparse
import collections
import contextlib
import hashlib
import json
import math
import os
import pickle
import shutil
import time
import warnings

import numpy as np
import torch
from torch import Tensor

from . import brush, dataset, dots, lora, mix, panel, prep, sources
from .base import ensure_base
from .config import MAIN_WRITER
from .charset import BASE_CHARSET, DEFAULT_CHARSET, EXTRA_CHARS, Charset
from .ink import Ink, contact_sheet
from .model import LOG_SD_FLOOR, WINDOW_LIMIT, SynthesisNetwork, extend_alphabet, load_state
from .sampling import Synthesizer

SAMPLE_TEXTS = [
    "Heute ist ein schöner Tag",
    "Viele Grüße aus Detmold",
    "Fünf Äpfel und zwölf Nüsse",
    "Das Wetter wird morgen besser",
    "Treffen um 14:30 Uhr am Bahnhof",
    "The quick brown fox jumps",
]


# ----------------------------------------------------------------------- data
# Length aimed at for a piece of a real line, in characters (lowest, highest);
# a piece also ends at max_points, which is about 31 characters.  The pieces
# have to be at least as long as what is written later.  With 12-30 (half of
# the pieces under 18 characters, 15 % with 24 or more) the network wrote short
# pieces well and let the pen slide off the line in 3.5-5 % of the pieces of
# 24-27 characters; a network trained on fixed pieces of up to 34 characters
# (55 % with 24 or more) did so in 1.5 %.  20-44 gives a median of 24
# characters and 56 % with 24 or more.
WINDOW_CHARS = (20, 44)
# A training step whose loss or gradient is not a number is left out (see the loop in main).  This many
# in a row mean that the weights themselves no longer give finite numbers, and the run stops.
BAD_STEPS = 10


class TrainingStopped(RuntimeError):
    """The run gave no finite numbers any more and ended itself (an ordinary error for whoever called main)."""


def keeps(score: float, best: float, no_score: bool) -> bool:
    """Whether an epoch with this held-out score becomes the one to keep.  A run without held-out lines has
    no score (NaN) and keeps its newest epoch; in every other run a score that is not a number says that
    something broke, and such an epoch is never the one to keep."""
    return score < best or (no_score and math.isnan(score))


def larger(a: float | None, b: float) -> float:
    """The larger of two values, where "not a number" wins (Python's max drops it, depending on the order)."""
    return b if a is None or math.isnan(b) or b > a else a


def smaller(a: float | None, b: float) -> float:
    """The smaller of two values, where "not a number" wins."""
    return b if a is None or math.isnan(b) or b < a else a


class Corpus:
    def __init__(self, inks: list[Ink], report: dict, charset: Charset, mu, std, seed: int = 0,
                 max_points: int = dataset.MAX_POINTS, long_points: int = 1250, special_share: float = 0.3,
                 train_all: bool = False, window_chars: tuple[int, int] = WINDOW_CHARS,
                 augment: tuple[float, float] = (1.0, 1.0), dot_weight: float = 1.0,
                 held_out: set | None = None, val_composed_n: int = 160, compose_balance: float = 0.0,
                 dot_rule: str = "fixed"):
        """`held_out` (ids) replaces dataset.split: those recordings are the
        held-out side, everything else is trained on.  A few-shot run passes
        the split of the full set (dataset.few_shot_lines) and then also
        measures the word gaps on its training lines alone.  `val_composed_n`:
        how many held-out composed lines to make (a mix of many writers needs
        only a few of each).  `dot_rule` "writer": which strokes count as dots
        (the dot weight) is fitted on the writer's own training lines
        (hw/dots.py) instead of the fixed length."""
        self.charset, self.mu, self.std = charset, mu, std
        self.window_chars = window_chars
        self.augment, self.dot_weight = augment, dot_weight
        self.xh_model = report["xh_model"]
        self.max_points, self.long_points = max_points, long_points
        self.rng = np.random.default_rng(seed)
        if held_out is None:
            train, val = dataset.split(inks, train_all=train_all)
        else:
            train = [i for i in inks if i.id not in held_out]
            val = [i for i in inks if i.id in held_out]
        tw = [i for i in train if i.kind == "word"]
        vw = [i for i in val if i.kind == "word"]
        tl = [i for i in train if i.kind == "line"]
        vl = [i for i in val if i.kind == "line"]
        # Without recordings of single words, the words for composing new lines
        # are cut out of the real lines (never mixing training and held-out lines).
        if len(tw) < 50:
            tw = tw + [w for l in tl for w in (dataset.split_words(l) or [])]
            vw = vw + [w for l in vl for w in (dataset.split_words(l) or [])]
        gap_mean, gap_sd = dataset.measure_gaps(tl + vl if held_out is None else tl)
        self.gap = (gap_mean, gap_sd)
        new_chars = charset.chars[len(BASE_CHARSET):]
        self.composer = dataset.LineComposer(tw, gap_mean, gap_sd, max_points=max_points, seed=seed,
                                             special_chars=new_chars, special_share=special_share,
                                             balance=compose_balance)
        self.train_real = self._real(tl)
        self.train_lines = tl
        self.dot_length, self.dot_fit = prep.DOT_MAX_LENGTH, None
        if dot_rule == "writer":
            self.dot_length, self.dot_fit = dots.fit(tl)
        elif dot_rule != "fixed":
            raise ValueError(f"dot_rule: fixed or writer, not {dot_rule!r}")
        self._line_words = {l.id: self.line_words(l) for l in tl}
        self._pieces_of = collections.defaultdict(list)
        for piece in self.train_real:
            self._pieces_of[piece.meta.get("line", piece.id)].append(piece)
        self._queue: list[int] = []
        self.val_real = self._real(vl)
        self.val_lines = vl
        self.val_composed = (dataset.LineComposer(vw, gap_mean, gap_sd, max_points=max_points).fixed(val_composed_n)
                             if vw else [])
        self.counts = dict(train_words=len(tw), val_words=len(vw), train_lines=len(tl), val_lines=len(vl),
                           train_real_pieces=len(self.train_real), val_real_pieces=len(self.val_real))

    @staticmethod
    def line_words(line: Ink) -> list[Ink] | None:
        """The words of a real line for drawing windows.  A line the splitter
        gives up on gets a second chance with a smaller minimum gap (as in
        dataset.level_words) and without the ambiguity rule, so that only the
        width check (dataset.word_misfit) decides.  Of the 167 training lines
        23 fail the first split on the ambiguity rule and none on the minimum
        gap.  Looked at one by one, the 18 of them the width check accepts
        (misfit at most 0.94) are cut correctly and the 5 it rejects (2.05 and
        more) are not.  Lines that still do not split enter training whole."""
        return dataset.split_words(line) or dataset.split_words(line, min_gap=0.6, ambiguous=True)

    def _real(self, lines: list[Ink]) -> list[Ink]:
        out = []
        for l in lines:
            pieces = dataset.line_chunks(l, self.max_points)
            if len(pieces) == 1 and pieces[0].id == l.id and len(l) > self.max_points:
                pieces = [l] if len(l) <= self.long_points else []
            if not pieces and len(l) <= self.long_points:
                pieces = [l]
            out.extend(pieces)
        return out

    def encode(self, ink: Ink, augment: bool, limit: int | None = None):
        """(points, tokens) for the network; training items of a corpus with a
        dot weight carry a third entry, the weight of every point in the loss."""
        pts = dataset.augment(ink.points, self.rng, *self.augment) if augment else ink.points
        seq = dataset.to_model(ink.copy(points=pts), self.xh_model, self.mu, self.std,
                               max_points=limit or max(self.max_points, len(ink)))
        toks = self.charset.encode(self.charset.normalize(ink.text))
        if augment and self.dot_weight != 1.0:
            return seq, toks, self.point_weights(ink)[:len(seq)]
        return seq, toks

    def point_weights(self, ink: Ink) -> np.ndarray:
        """1 for every point, `dot_weight` for the dots of i, j, ä, ö, ü: the
        points of every dot stroke (the first one is the jump to the dot) and
        the jump back.  Whether to go back for a dot is one decision in
        hundreds of points, and the one the network gets wrong most often."""
        w = np.ones(len(ink.points), dtype=np.float32)
        for s in (prep.dot_slices(ink) if self.dot_length == prep.DOT_MAX_LENGTH
                  else prep.dot_slices(ink, self.dot_length)):
            w[s.start:s.stop + 1] = self.dot_weight
        return w

    def window(self, line: Ink) -> Ink | None:
        """A fresh piece of a real line: consecutive words from a random start.

        Cutting every line at the same places would show the network the same
        few pieces a hundred times, nearly all of them starting at the start of
        a sentence, while the page later asks for pieces from the middle of
        running text.  A line offers many such windows; each draw takes
        another one (the true line start in about a third of the draws).

        The length aimed at is drawn from `window_chars`; see WINDOW_CHARS for
        why the pieces must not be short."""
        words = self._line_words.get(line.id)
        if not words or len(words) < 2:
            return None
        n = len(words)
        rest = [sum(len(w.text) for w in words[k:]) + (n - k - 1) for k in range(n)]
        lo, hi = self.window_chars
        starts = [k for k in range(n) if rest[k] >= lo] or [0]
        k = 0 if self.rng.random() < 0.35 else int(self.rng.choice(starts))
        target = int(self.rng.integers(lo, hi + 1))
        picked, n_pts, n_chr = [], 0, 0
        for w in words[k:]:
            more = len(w.text) + (1 if picked else 0)
            if picked and (n_pts + len(w) > self.max_points or n_chr + more > target):
                break
            picked.append(w)
            n_pts, n_chr = n_pts + len(w), n_chr + more
        if n_pts > self.max_points:
            return None
        pts = np.vstack([w.points for w in picked])
        pts[:, 0] -= pts[:, 0].min()
        return Ink(pts, text=" ".join(w.text for w in picked), id=f"{line.id}@{k}", source=line.source,
                   kind="line", meta={"line": line.id})

    def epoch(self, n_items: int, real_share: float, max_repeat: int = 6, n_real: int | None = None):
        """One epoch's worth of training lines: pieces of real lines and lines
        composed of single words.  Real lines are what the result should look
        like, so they get `real_share` of the epoch -- but no more than
        `max_repeat` draws per piece there is, so that a small set of lines is
        not learnt by heart.  All lines are used equally often.  `n_real`
        (a mix, MixCorpus.epoch) gives the number of real items instead of
        `real_share`: rounding 4 or 5 items per writer one by one would give
        a whole group 76 % real items instead of 70 %."""
        n_real = min(round(n_items * real_share) if n_real is None else n_real, max_repeat * len(self.train_real))
        real = []
        while len(real) < n_real and self.train_lines:
            if not self._queue:
                self._queue = [int(k) for k in self.rng.permutation(len(self.train_lines))]
            line = self.train_lines[self._queue.pop()]
            piece = self.window(line)
            if piece is None:                       # a line whose words cannot be told apart: its fixed pieces
                fixed = self._pieces_of.get(line.id)
                if not fixed:
                    continue
                piece = fixed[int(self.rng.integers(len(fixed)))]
            real.append(piece)
        items = [self.encode(i, True) for i in real]
        items += [self.encode(self.composer.sample(), True) for _ in range(n_items - len(real))]
        # with few lines max_repeat caps the real share well below real_share (history.json: real_items)
        self.last_real = len(real)
        return items

    def validation(self):
        return ([self.encode(i, False) for i in self.val_real],
                [self.encode(i, False) for i in self.val_composed])


def batches(items, batch_size: int, rng=None, bucket: int = 8, weights: bool = False):
    """Group sequences of similar length; yields padded tensors (with
    `weights` a fifth one: the weight of every point in the loss)."""
    order = np.arange(len(items))
    if rng is not None:
        rng.shuffle(order)
        chunks = [order[i:i + batch_size * bucket] for i in range(0, len(order), batch_size * bucket)]
        order = np.concatenate([c[np.argsort([len(items[j][0]) for j in c])] for c in chunks])
    else:
        order = order[np.argsort([len(items[j][0]) for j in order])]
    groups = [order[i:i + batch_size] for i in range(0, len(order), batch_size)]
    if rng is not None:
        rng.shuffle(groups)
    for g in groups:
        seqs = [items[j][0] for j in g]
        toks = [items[j][1] for j in g]
        T, U = max(len(s) for s in seqs), max(len(t) for t in toks)
        x = torch.zeros(len(g), T, 3)
        tk = torch.zeros(len(g), U, dtype=torch.long)
        w = torch.ones(len(g), T) if weights else None
        for b, (s, t) in enumerate(zip(seqs, toks)):
            x[b, : len(s)] = torch.from_numpy(s)
            tk[b, : len(t)] = torch.tensor(t)
            if weights and len(items[g[b]]) > 2:
                w[b, : len(s)] = torch.from_numpy(items[g[b]][2])
        out = (x, torch.tensor([len(s) for s in seqs]), tk, torch.tensor([len(t) for t in toks]))
        yield out + (w,) if weights else out


def jittered(x: Tensor, sd: float, generator=None) -> tuple[Tensor, Tensor]:
    """(inputs, targets) for training against drift.

    Teacher forcing shows the network a pen that is always exactly where the
    writer's was, so it never learns what to do when its own pen is a little
    off, and free-running errors add up.  Here the pen position the network
    sees is the true one plus a small random error at every point (`sd`, in
    units of the offset normalisation), and the target is the step from that
    wrong position to the true next one: the network is taught to steer back.
    With e(t) the error at point t: input offset x(t) + e(t) - e(t-1), target
    x(t+1) - e(t)."""
    eps = sd * torch.randn(x.shape[0], x.shape[1], 2, generator=generator).to(x.device)
    prev = torch.cat([eps.new_zeros(x.shape[0], 1, 2), eps[:, :-1]], dim=1)       # e(t-1)
    seen, target = x.clone(), x.clone()
    seen[..., :2] += eps - prev
    target[..., :2] -= prev
    inputs = torch.cat([x.new_zeros(x.shape[0], 1, 3), seen[:, :-1]], dim=1)
    return inputs, target


@torch.no_grad()
def evaluate(model, items, batch_size: int = 48) -> float:
    """Mean negative log-likelihood per point (nats)."""
    if not items:
        return float("nan")
    model.eval()
    total, n = 0.0, 0
    for x, xl, tk, tl in batches(items, batch_size):
        total += float(model.nll(x, xl, tk, tl).sum())
        n += int(xl.sum())
    return total / max(n, 1)


# ---------------------------------------------------------------------- setup
def build_model(base_dir: str, charset: Charset):
    with open(os.path.join(base_dir, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)
    state = load_state(os.path.join(base_dir, "model.pt"))
    old_chars = meta.get("charset", BASE_CHARSET)
    if not charset.chars.startswith(old_chars):
        raise ValueError("charset must extend the checkpoint's charset")
    state = extend_alphabet(state, old_chars, charset.chars, EXTRA_CHARS)
    model = SynthesisNetwork(charset.size)
    model.load_state_dict(state)
    return model, meta


def load_corpus_inks(cache: str, base_stats: dict, token: str | None, fetch: bool,
                     extra_sources: dict | None = None, writer: str | None = None, legacy: bool = True,
                     lines_only: bool = False, calibration: str = "letters", line_size: str = "session",
                     limit_lines: int | None = None, limit_order: str = "first", seed: int = 0,
                     train_all: bool = False, limit_ids: list[str] | None = None,
                     held_out_ids: list[str] | None = None, brush_cache: str | None = None,
                     resample: str = "time"):
    """The writer's recordings, prepared.  With `limit_lines` or `limit_ids`
    (a few-shot run) only the chosen training lines and the held-out lines are
    kept, and the preparation is fitted on the chosen lines alone
    (dataset.calibrate: fit); the held-out side is that of the full set
    (dataset.few_shot_lines) and goes into report["few_shot"]["held_out_ids"].

    `held_out_ids` replaces the split: exactly those lines are held out (see
    load_with_held_out) and report["held_out_ids"] names them.  `brush_cache`
    reads a BRUSH writer (b<number>) from that cache (sources.load_all).
    `resample`: "time" or "space" (dataset.resample_all)."""
    rs = {} if resample == "time" else {"resample": resample}      # the default calls exactly as before
    raw = sources.load_all(cache, token=token, fetch=fetch, extra=extra_sources, writer=writer, legacy=legacy,
                           lines_only=lines_only, brush_cache=brush_cache)
    raw, excluded = dataset.apply_exclusions(raw, dataset.load_exclusions())
    if held_out_ids is not None:
        inks, report = load_with_held_out(raw, base_stats, cache, held_out_ids, calibration, line_size,
                                          limit_lines, limit_order, seed, limit_ids, **rs)
        report["excluded"] = excluded
        report["data_snapshot"] = data_snapshot(raw)
        return inks, report
    inks, report = dataset.calibrate_cached(raw, base_stats, cache, calibration=calibration, line_size=line_size,
                                            **rs)
    if limit_lines or limit_ids is not None:
        # the split is taken from the full set as a run without the limit prepares it, so that every n is
        # scored on the same held-out lines; then the n lines and those are prepared again, fitted on the n
        train_ids, held_out = dataset.few_shot_lines(inks, limit_lines, limit_order, seed, train_all, ids=limit_ids)
        if limit_ids is not None:
            limit_lines, limit_order = len(train_ids), "ids"
        keep = set(train_ids) | held_out
        inks, report = dataset.calibrate_cached([r for r in raw if r.id in keep], base_stats, cache,
                                                calibration=calibration, line_size=line_size, fit=set(train_ids),
                                                **rs)
        have = {i.id for i in inks}
        report = dict(report, few_shot={
            "limit_lines": limit_lines, "limit_order": limit_order,
            "train_line_ids": [i for i in train_ids if i in have],
            "held_out_ids": sorted(held_out & have),
            # lines the preparation fitted on n lines drops although the full one kept them (normally none)
            "dropped_ids": sorted(keep - have)})
        if held_out - have:
            # every n must be scored on the same held-out lines, or the numbers do not compare
            raise ValueError(f"the preparation fitted on {limit_lines} lines drops held-out lines "
                             f"{sorted(held_out - have)}; the run would be scored on fewer lines than the others")
    report["excluded"] = excluded
    report["data_snapshot"] = data_snapshot(raw)
    return inks, report


def load_with_held_out(raw: list[Ink], base_stats: dict, cache: str, held_out_ids, calibration: str,
                       line_size: str, limit_lines: int | None, limit_order: str, seed: int,
                       limit_ids: list[str] | None, resample: str = "time"):
    """Prepare `raw` with exactly the lines `held_out_ids` held out (--held-out-ids,
    --panel).  Nothing measured on the writer may come from them, so the
    preparation is always fitted on the training side only:

      * no limit: every other recording trains and the fit is all of them;
      * `limit_ids`: both sides are given; only those recordings are prepared,
        so the run does not depend on which other recordings exist;
      * `limit_lines`: the n lines are the first (or random) n of the lines
        that survive a preparation fitted on everything but the held-out lines
        (as a run without the limit sees its candidates), and are then
        prepared again, fitted on the n alone.

    A held-out line the preparation drops stops the run (every run of a writer
    must be scored on the same lines); dropped training lines are recorded."""
    rs = {} if resample == "time" else {"resample": resample}
    held = dataset.check_held_out(raw, held_out_ids)
    rest = {r.id for r in raw if r.id not in held}
    train_ids = None
    if limit_ids is not None:
        train_ids, _ = dataset.few_shot_lines(raw, None, ids=limit_ids, held_out=held)
        limit_lines, limit_order = len(train_ids), "ids"
    elif limit_lines:
        candidates, _ = dataset.calibrate_cached(raw, base_stats, cache, calibration=calibration,
                                                 line_size=line_size, fit=rest, **rs)
        train_ids, _ = dataset.few_shot_lines(candidates, limit_lines, limit_order, seed, held_out=held)
    fit = rest if train_ids is None else set(train_ids)
    keep = rest | held if train_ids is None else set(train_ids) | held
    inks, report = dataset.calibrate_cached([r for r in raw if r.id in keep], base_stats, cache,
                                            calibration=calibration, line_size=line_size, fit=fit, **rs)
    have = {i.id for i in inks}
    if held - have:
        raise ValueError(f"the preparation fitted on the training lines drops held-out lines {sorted(held - have)}; "
                         "the run would be scored on fewer lines than the others")
    report = dict(report, held_out_ids=sorted(held), dropped_ids=sorted(keep - have))
    if train_ids is not None:
        report["few_shot"] = {"limit_lines": limit_lines, "limit_order": limit_order,
                              "train_line_ids": [i for i in train_ids if i in have],
                              "held_out_ids": sorted(held), "dropped_ids": sorted(keep - have)}
    return inks, report


def data_snapshot(raw: list[Ink]) -> dict:
    """Which recordings a run started from (after the exclusions): their
    number and a hash of their sorted ids.  Runs compare only when these
    agree -- new recordings move the 8 % held out by dataset.split and so
    also which lines count as the first n."""
    ids = sorted(r.id for r in raw)
    return {"recordings": len(ids), "ids_sha256": hashlib.sha256("\n".join(ids).encode()).hexdigest()}


# ------------------------------------------------------------ many writers
def prepare_writer(name: str, cache: str, base_stats: dict, token: str | None, fetch: bool, calibration: str,
                   line_size: str, brush_cache: str | None = None, exclude_texts: set | frozenset = frozenset()):
    """One writer of a mix, prepared on that writer's own lines as a single-writer
    run with --lines-only --no-legacy and the held-out side named would be:

      * the held-out side is what a single-writer run holds out
        (dataset.split on the writer's full preparation: 8 %, at least 4, chosen by a
        hash of the text, never a line with a rare character);
      * the preparation he is trained on (letter sizes, resampling, xh_model)
        is then fitted on the other lines only (dataset.calibrate fit=), so
        nothing measured on a held-out line goes into training.

    Nothing measured on one writer is applied to another.  Both preparations
    are cached in `cache` (dataset.calibrate_cached).  Returns (inks, report,
    held-out ids that survived the fitted preparation, raw recordings);
    report["dropped_held_out"] lists held-out lines the fitted preparation
    lost (they are then simply not scored; in a single-writer run with named
    lines they would stop the run).  Lines whose text (mix.text_key) is in
    `exclude_texts` (the test panel's held-out sentences, mix.panel_texts) are
    left out before anything else; report["panel_texts_left_out"] counts them."""
    raw = sources.load_all(cache, token=token, fetch=fetch, writer=name, legacy=False, lines_only=True,
                           brush_cache=brush_cache)
    raw, excluded = dataset.apply_exclusions(raw, dataset.load_exclusions())
    n_raw = len(raw)
    raw = [r for r in raw if mix.text_key(r.text) not in exclude_texts]
    if not raw:
        raise ValueError(f"writer {name}: no recordings")
    full, _ = dataset.calibrate_cached(raw, base_stats, cache, calibration=calibration, line_size=line_size)
    _, val = dataset.split(full)
    held = {i.id for i in val if i.kind == "line"}
    rest = {r.id for r in raw if r.id not in held}
    inks, report = dataset.calibrate_cached(raw, base_stats, cache, calibration=calibration, line_size=line_size,
                                            fit=rest)
    have = {i.id for i in inks}
    report = dict(report, excluded=excluded, data_snapshot=data_snapshot(raw),
                  dropped_held_out=sorted(held - have), dropped_ids=sorted(rest - have),
                  panel_texts_left_out=n_raw - len(raw))
    return inks, report, held & have, raw


def take_turns(lists: list[list], cap: int) -> list:
    """Up to `cap` entries, taken from the lists in turn (the first of each,
    then the second of each, ...), so that every list is represented."""
    out, k = [], 0
    while len(out) < cap and any(k < len(l) for l in lists):
        for l in lists:
            if k < len(l) and len(out) < cap:
                out.append(l[k])
        k += 1
    return out


class MixCorpus:
    """Many writers at once: one Corpus per writer (the writer's own preparation,
    own words for composed lines, own word gaps and xh_model), and an
    epoch that draws its items from them.

    Each group gets its share of the epoch's items (mix.allocate); within a
    group the writers take turns in a shuffled order, so over the epochs each
    writer gets the same number of items; a writer's items are then made by
    that writer's Corpus.epoch (real pieces and composed lines in --real-share,
    dot weight and special share), exactly as in a single-writer run.

    `val_real` and `train_real` (used only for the sample pictures) hold the
    capture-app writers' pieces only: BRUSH ink is never drawn into a run's
    output (docs/SPEC.md 3.2).  validation_groups() gives what is scored."""

    def __init__(self, groups: list[dict], corpora: dict, seed: int = 0):
        self.groups, self.corpora = groups, corpora
        self.rng = np.random.default_rng(seed)
        self._turns = {g["name"]: [] for g in groups}
        self.val_lines = [l for c in corpora.values() for l in c.val_lines]
        shown = [w for w in corpora if not brush.is_writer(w)]
        self.val_real = [p for w in shown for p in corpora[w].val_real]
        self.train_real = [p for w in shown for p in corpora[w].train_real]
        self.counts = {k: sum(c.counts[k] for c in corpora.values()) for k in next(iter(corpora.values())).counts}
        self.counts["writers"] = len(corpora)
        self.gap = (float(np.median([c.gap[0] for c in corpora.values()])),
                    float(np.median([c.gap[1] for c in corpora.values()])))
        self.last_real, self.last_by_group = 0, {}

    def epoch(self, n_items: int, real_share: float, max_repeat: int = 6):
        items, self.last_real, self.last_by_group = [], 0, {}
        for g, n in zip(self.groups, mix.allocate(n_items, [g["share"] for g in self.groups])):
            turns = collections.Counter()
            queue = self._turns[g["name"]]
            for _ in range(n):
                if not queue:
                    queue.extend(int(k) for k in self.rng.permutation(len(g["writers"])))
                turns[g["writers"][queue.pop()]] += 1
            # the group's real items as one number, spread over its writers by their items (largest remainders,
            # in a shuffled order so that no writer always gets the odd one)
            ws = [w for w in g["writers"] if turns[w]]
            order = [ws[int(k)] for k in self.rng.permutation(len(ws))]
            want = dict(zip(order, mix.allocate(round(n * real_share), [turns[w] / n for w in order]) if n else []))
            real = 0
            for w in g["writers"]:
                if turns[w]:
                    c = self.corpora[w]
                    items += c.epoch(turns[w], real_share, max_repeat, n_real=min(want[w], turns[w]))
                    real += c.last_real
            self.last_real += real
            self.last_by_group[g["name"]] = {"items": n, "real_items": real}
        return items

    def validation_groups(self) -> dict:
        """group name -> (real pieces, composed lines), encoded by each
        writer's own Corpus; at most the group's val_real_items and
        val_composed_items, taken from its writers in turn."""
        out = {}
        for g in self.groups:
            cs = [self.corpora[w] for w in g["writers"]]
            real = take_turns([[(c, p) for p in c.val_real] for c in cs], g["val_real_items"])
            comp = take_turns([[(c, p) for p in c.val_composed] for c in cs], g["val_composed_items"])
            out[g["name"]] = ([c.encode(p, False) for c, p in real], [c.encode(p, False) for c, p in comp])
        return out

    def validation(self):
        groups = self.validation_groups()
        return [x for r, _ in groups.values() for x in r], [x for _, c in groups.values() for x in c]


def load_mix(groups: list[dict], args, base_stats: dict, token: str | None, charset: Charset, mu, std,
             exclude_texts: set | frozenset = frozenset()):
    """Prepare every writer of the resolved mix (hw/mix.py: resolve) and build
    the MixCorpus; lines saying one of `exclude_texts` (the test panels'
    held-out sentences, mix.panel_texts) are left out of every writer.
    Returns (corpus, report for meta.json, meta["mix"])."""
    corpora, per_writer, raw_of = {}, {}, collections.defaultdict(list)
    n_all, t0 = sum(len(g["writers"]) for g in groups), time.time()
    excluded, sources_count = collections.Counter(), collections.Counter()
    for g in groups:
        n_val = math.ceil(g["val_composed_items"] / len(g["writers"])) if g["val_composed_items"] else 0
        for w in g["writers"]:
            inks, rep, held, raw = prepare_writer(w, args.cache, base_stats, token, not args.no_fetch,
                                                  args.calibration, args.line_size, args.brush_cache,
                                                  exclude_texts)
            raw_of[g["name"]] += raw
            if args.level_words:
                inks = [dataset.level_words(i) if i.kind == "line" else i for i in inks]
            special = g["special_share"]
            if special is None:
                special = 0.0 if brush.is_writer(w) else args.special_share
            corpora[w] = Corpus(inks, rep, charset, mu, std, seed=args.seed + 7919 * len(corpora),
                                special_share=special, window_chars=tuple(args.window_chars),
                                max_points=args.max_points, augment=tuple(args.augment), dot_weight=args.dot_weight,
                                held_out=held, val_composed_n=n_val)
            excluded.update(rep["excluded"])
            sources_count.update(rep["counts"])
            per_writer[w] = {"group": g["name"], "xh_model": rep["xh_model"], "step_xh": rep["step_xh"],
                             "tall_ratio": rep["tall_ratio"], "gap_xh": list(corpora[w].gap),
                             "train_lines": corpora[w].counts["train_lines"],
                             "val_lines": corpora[w].counts["val_lines"],
                             "dropped_held_out": rep["dropped_held_out"], "dropped_ids": rep["dropped_ids"],
                             "panel_texts_left_out": rep["panel_texts_left_out"]}
            if len(corpora) % 10 == 0 or len(corpora) == n_all:
                print(f"mix: {len(corpora)} of {n_all} writers prepared ({time.time() - t0:.0f}s)", flush=True)
    corpus = MixCorpus(groups, corpora, seed=args.seed + 3)
    med = lambda key, ws=None: float(np.median([per_writer[w][key] for w in (ws or per_writer)]))
    # The base has no writer of its own.  For sampling from it (sheets, page layout, an evaluation on a writer
    # it never saw needs the writer's own fit instead, scripts/evaluate.py) it gets the median over its
    # writers: every writer counts once, whatever the share, so the value is that of a typical hand of the mix.
    report = {"xh_model": med("xh_model"), "step_xh": med("step_xh"), "tall_ratio": med("tall_ratio"),
              "counts": dict(sources_count), "excluded": dict(excluded),
              "data_snapshot": data_snapshot([r for rs in raw_of.values() for r in rs])}
    meta_mix = {"file": args.mix, "groups": [], "writers": per_writer,
                "values_from": "median over the writers (each writer once)",
                "panel_texts": len(exclude_texts),
                "panel_texts_left_out": sum(v["panel_texts_left_out"] for v in per_writer.values()),
                "seconds_to_prepare": round(time.time() - t0, 1)}
    for g in groups:
        cs = [corpora[w] for w in g["writers"]]
        meta_mix["groups"].append({
            "name": g["name"], "share": g["share"], "writers": g["writers"], "n_writers": len(g["writers"]),
            "counts": {k: sum(c.counts[k] for c in cs) for k in cs[0].counts},
            "data_snapshot": data_snapshot(raw_of[g["name"]]),
            "xh_model_median": med("xh_model", g["writers"]),
            "special_share": g["special_share"], "val_real_items": g["val_real_items"],
            "val_composed_items": g["val_composed_items"]})
    return corpus, report, meta_mix


@torch.no_grad()
def score_held_out(model, inks: list[Ink], report: dict, held: set, charset: Charset, mu, std,
                   max_points: int = dataset.MAX_POINTS, level_words: bool = True, batch_size: int = 48) -> dict:
    """Held-out likelihood of real lines under `model`, prepared as a training
    run scores them: `inks` and `report` come from one preparation (e.g.
    load_corpus_inks with the panel's lines, fitted on its pool lines), the
    held-out lines are levelled (dataset.level_words) and cut into the same
    pieces as Corpus.val_real, and encoded with that preparation's xh_model.
    Every model scored on the same preparation is scored on the same points.

    Returns nll (per point, nats, as trained: no spread correction),
    nll_spread (the best of the spread corrections train.py tries), its
    shift, and the number of pieces and points."""
    if level_words:
        inks = [dataset.level_words(i) if i.kind == "line" else i for i in inks]
    c = Corpus(inks, report, charset, mu, std, max_points=max_points, held_out=set(held), val_composed_n=0)
    items = [c.encode(p, False) for p in c.val_real]
    shifts = [round(0.05 * k, 2) for k in range(-3, 11)]
    model.eval()
    total, n = np.zeros(len(shifts)), 0
    for x, xl, tk, tl in batches(items, batch_size):
        total += model.nll_spread(x, xl, tk, tl, shifts).sum(dim=1).numpy()
        n += int(xl.sum())
    v = total / max(n, 1)
    k = int(np.argmin(v))
    return {"nll": float(v[shifts.index(0.0)]), "nll_spread": float(v[k]), "spread": shifts[k],
            "pieces": len(items), "points": n, "lines": len(c.val_lines)}


def replay_items(epoch_items: int, share: float) -> int:
    """How many of an epoch's items come from the rehearsed writers (--replay):
    at least one, and at least one is left for the writer of the run."""
    return min(max(round(epoch_items * share), 1), epoch_items - 1)


def resolve_replay(path: str, brush_cache: str | None, writer: str, panel_file: str | None = None,
                   n_writers: int = 0, seed: int = 0) -> tuple[list[dict], list[str]]:
    """The groups of the mix file `path` as rehearsed next to `writer`
    (--replay): without the writer itself and without every writer of a test
    panel (data/panels/, the panels the mix names and `panel_file`), since an
    adapter must never have seen the hands it is tested on; with `n_writers`
    > 0 only that many writers per group, drawn with `seed`.  Returns (groups
    as mix.resolve gives them, the panel files whose held-out sentences have
    to be left out).  Raises ValueError when a group is left empty."""
    spec = mix.load(path)
    groups = mix.resolve(spec, brush_cache)
    extra = mix.panels_named(spec) + ([panel_file] if panel_file else [])
    on_panel = mix.panel_writers(extra)
    rng = np.random.default_rng(seed + 104729)
    for g in groups:
        ws = [w for w in g["writers"] if w != writer and w not in on_panel]
        if n_writers and len(ws) > n_writers:
            ws = [ws[int(k)] for k in sorted(rng.permutation(len(ws))[:n_writers])]
        if not ws:
            raise ValueError(f"group {g['name']} has no writers left to rehearse")
        g["writers"] = ws
    return groups, sorted(set(on_panel.values()) | set(extra))


def decay_adapter(adapter: dict, decay: float, lr: float):
    """Decoupled weight decay on an adapter (--adapter-decay): every tensor is
    multiplied by 1 - decay * lr.  The adapter holds differences to the base
    only, so this pulls the merged weights towards the base.  A low-rank
    difference is the product of two such tensors and so fades about twice as
    fast as a plain one."""
    f = 1.0 - decay * lr
    with torch.no_grad():
        for t in lora.parameters(adapter):
            t.mul_(f)


def main(argv=None, hooks=None):
    """Train.  `hooks` (optional, used by scripts/retrain.py to report progress):
    hooks.started(info) once the data is ready, hooks.epoch(info) after every
    epoch, hooks.finished(info) at the end with the best weights loaded.  When
    started() or epoch() returns True, training ends there (after saving)."""
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="runs/v1")
    ap.add_argument("--base", default="artifacts/base", help="directory with model.pt, meta.json, stats.json")
    ap.add_argument("--init", default=None, help="continue from this checkpoint directory instead of the base")
    ap.add_argument("--resume-from", default=None,
                    help="continue an interrupted run: a directory with last/, best/, train_state.json, history.json "
                         "as written into --out by an earlier run")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--no-fetch", action="store_true", help="use the local data cache only")
    ap.add_argument("--writer", default=MAIN_WRITER, help="whose recordings of the capture app to train on")
    ap.add_argument("--no-legacy", action="store_true",
                    help="leave out the older datasets (they all belong to the main writer)")
    ap.add_argument("--lines-only", action="store_true",
                    help="train on whole written lines only (October 2025 and the capture app), "
                         "without the early single-word and digit recordings")
    ap.add_argument("--window-chars", type=int, nargs=2, default=list(WINDOW_CHARS), metavar=("LOW", "HIGH"),
                    help="length aimed at for a piece of a real line, in characters")
    ap.add_argument("--augment", type=float, nargs=2, default=[1.0, 1.0], metavar=("SHAPE", "PLACE"),
                    help="strength of the random changes to every training piece: width and slant, size and rotation "
                         "(1 1 = as always, 0 0 = none)")
    ap.add_argument("--dot-weight", type=float, default=4.0,
                    help="weight in the loss of the dots of i, j, ä, ö, ü and of the pen jumps to and from them "
                         "(1 = none; 3, 4 and 6 gave the same result within noise)")
    ap.add_argument("--dot-rule", choices=("fixed", "writer"), default="fixed",
                    help="which strokes count as dots for --dot-weight and, through the model's meta, for the check "
                         "of written pieces: fixed = shorter than 0.5 x-heights; writer = the longest dot is fitted "
                         "on the writer's own training lines (hw/dots.py: a hand that sets its dots as small dashes "
                         "has half of them missed by the fixed length).  One writer's run only (not a --mix)")
    ap.add_argument("--input-noise", type=float, default=0.01,
                    help="train against drift: random error of the pen position the network sees, in units of the "
                         "offset normalisation (see jittered); 0 = off, 0.02 was no better than 0.01")
    ap.add_argument("--level-words", action=argparse.BooleanOptionalAction, default=True,
                    help="set every word of the recorded lines on the line before training (dataset.level_words)")
    ap.add_argument("--calibration", choices=("letters", "chars"), default="letters",
                    help="how characters are counted when the points per character are matched to the base model: "
                         "'letters' without spaces, 'chars' with spaces as the base statistics do (dataset.calibrate)")
    ap.add_argument("--line-size", choices=("session", "blend"), default="blend",
                    help="x-height of a recorded line: its session's median, or that median moved halfway towards "
                         "the line's own size, at most 15 %% (dataset.measure)")
    ap.add_argument("--resample", choices=dataset.RESAMPLE, default="time",
                    help="time = points at equal time steps (the pen's speed is kept); space = at equal distances "
                         "along the path, every pen step the same length (dataset.resample_all).  Not with --mix")
    ap.add_argument("--max-points", type=int, default=dataset.MAX_POINTS,
                    help="longest training piece in points (the base model was trained on at most 700).  With "
                         "--calibration chars a character takes more points: at 700 the windows of real lines shrink "
                         "to a median of 22 characters (55 %% with 22 or more); 800 gives 24 and 70 %% as 'letters' "
                         "does at 700")
    ap.add_argument("--epochs", type=int, default=20,
                    help="a fixed budget (30 rounds measured no better than 20)")
    ap.add_argument("--epoch-items", type=int, default=960, help="training lines per epoch")
    ap.add_argument("--real-share", type=float, default=0.7,
                    help="share of an epoch taken from real written lines; the rest is composed of single words")
    ap.add_argument("--batch", type=int, default=12)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--lr-final", type=float, default=2e-5)
    ap.add_argument("--clip", type=float, default=5.0)
    ap.add_argument("--step-log", action="store_true",
                    help="write one line per training step to <out>/steps.jsonl (loss, gradient norm, sequence "
                         "length, the window's largest values, the smallest log_sd): for looking into an "
                         "unsteady run.  A continued run appends to the file")
    ap.add_argument("--new-char-boost", type=float, default=5.0,
                    help="learning-rate multiplier for the weights that read the newly added characters")
    ap.add_argument("--special-share", type=float, default=0.3,
                    help="share of composed words drawn from words with newly added characters")
    ap.add_argument("--compose-balance", type=float, default=0.0, metavar="POWER",
                    help="composed lines: draw words with characters that are rare in the writer's own words more "
                         "often, weight (1 / count of the rarest character) ** POWER (hw/balance.py); 0 = even draw, "
                         "try 0.5.  One writer's run only (not a --mix)")
    ap.add_argument("--patience", type=int, default=0,
                    help="stop after this many epochs without a better held-out score (0 = run the whole budget)")
    ap.add_argument("--train-all", action="store_true",
                    help="hold out nothing: every line and every word is trained on, no held-out score exists and "
                         "the last epoch is the one kept (for the model that is published, once the recipe is "
                         "settled)")
    ap.add_argument("--sd-shift", type=float, default=None,
                    help="score with this spread correction instead of fitting it on the held-out lines")
    ap.add_argument("--ema", type=float, default=0.995,
                    help="decay of the running average of the weights that is evaluated and saved (0 = off)")
    ap.add_argument("--sample-every", type=int, default=5)
    ap.add_argument("--calibrate-sampling", action="store_true",
                    help="after training, pick the sampling setting (bias and how it acts) that writes this model's "
                         "first attempts most cleanly and record it in the meta as \"sampling\" (hw/calibrate.py)")
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--max-minutes", type=float, default=0, help="stop after this many minutes (0 = no limit)")
    ad = ap.add_argument_group("adapters (hw/lora.py): train a few tensors next to the frozen network instead of all of it")
    ad.add_argument("--adapter", choices=("none",) + lora.KINDS, default="none",
                    help="none = fine-tune every weight; lora = low-rank updates of the --lora-targets plus the "
                         "--adapter-extra; bias = the extras only")
    ad.add_argument("--lora-rank", type=int, default=8)
    ad.add_argument("--lora-alpha", type=float, default=None,
                    help=f"size of the low-rank update (default {lora.DEFAULT_ALPHA:g}); see --lora-scaling")
    ad.add_argument("--lora-scaling", choices=lora.SCALINGS, default="sqrt",
                    help="sqrt = scale alpha / sqrt(rank) (rsLoRA: the step size stays about the same for every "
                         "rank, so a rank sweep changes only the capacity); rank = alpha / rank (original LoRA)")
    ad.add_argument("--lora-targets", nargs="+", choices=list(lora.TARGETS), default=list(lora.TARGETS),
                    help="weight matrices with a low-rank update: lstm (the three W_xh), window, head")
    ad.add_argument("--adapter-extra", nargs="*", choices=list(lora.EXTRAS), default=list(lora.EXTRAS),
                    help="trained in full next to it: bias (every bias and peephole), newchars (the rows that read "
                         "the appended characters; --new-char-boost acts on them).  Give the option alone for none")
    fs = ap.add_argument_group("few-shot: imitate a writer who has written only a few lines")
    fs.add_argument("--limit-lines", type=int, default=None,
                    help="train on this many lines of the training side only; the held-out lines stay those of a "
                         "run without the limit, and the preparation (sizes, resampling, word gaps) is measured on "
                         "these lines alone.  Needs --lines-only and --no-legacy")
    fs.add_argument("--limit-order", choices=("first", "random"), default="first",
                    help="first = the earliest lines by recording time (what a new writer has), random = seeded "
                         "by --seed")
    fs.add_argument("--limit-ids", default=None, metavar="FILE",
                    help="instead of --limit-lines: train on exactly the lines whose ids this file lists (one per "
                         "line, # starts a comment; see data/selections), e.g. to compare which sentences a "
                         "writer should write.  Each has to be a line of the training side")
    fs.add_argument("--held-out-ids", default=None, metavar="FILE",
                    help="hold out exactly the lines this file lists (same format as --limit-ids) instead of "
                         "dataset.split's choice; the preparation is then fitted on the training lines only.  With "
                         "--limit-lines the n lines come from the rest, with --limit-ids both sides are given")
    fs.add_argument("--panel", default=None, metavar="FILE",
                    help="a test panel (data/panels/): with --pool N, short for --limit-ids <the first N lines of "
                         "the pool of --writer> --held-out-ids <its held-out lines>")
    fs.add_argument("--pool", type=int, default=None, metavar="N", help="how many lines of the panel's pool to train on")
    fs.add_argument("--tune", type=int, default=0, metavar="K",
                    help="with --panel: hold out the last K lines of the pool instead of the panel's held-out lines "
                         "(N at most 100 - K), to choose a learning rate or a budget without looking at the test "
                         "lines")
    ob = ap.add_argument_group("other writers (BRUSH, non-commercial research only; docs/SPEC.md 3.2)")
    ob.add_argument("--brush-cache", default=None, metavar="DIR",
                    help="a cache of scripts/brush_prepare.py: --writer b<number> is then that BRUSH writer (lines "
                         "only, no older datasets, nothing fetched)")
    rt = ap.add_argument_group("keeping what the base can write while adapting to one writer")
    rt.add_argument("--replay", default=None, metavar="FILE",
                    help="rehearse the base's writers while adapting: a mix file (hw/mix.py; data/mixes/) whose "
                         "writers supply --replay-share of every epoch's items, so that characters the writer wrote "
                         "once or never (capitals, digits, symbols) keep being trained.  Writers of a test panel and "
                         "the writer of the run are never rehearsed.  Not with --mix")
    rt.add_argument("--replay-share", type=float, default=0.15, metavar="S",
                    help="share of every epoch's items that come from the --replay writers (default 0.15)")
    rt.add_argument("--replay-writers", type=int, default=0, metavar="N",
                    help="rehearse only N writers of every group of the --replay mix, drawn with --seed "
                         "(0 = all; fewer are prepared faster)")
    rt.add_argument("--adapter-decay", type=float, default=0.0, metavar="D",
                    help="pull the adapter towards the base while training: after every step each adapter tensor "
                         "is multiplied by 1 - D * learning rate (decoupled weight decay; a low-rank difference, "
                         "the product of two tensors, fades about twice as fast).  What the lines keep pushing "
                         "stays, what they do not support fades.  In the one trial so far it repaired no "
                         "character and made the writing smaller.  0 = off (default)")
    mx = ap.add_argument_group("a shared base of many writers (docs/SPEC.md 3.3)")
    mx.add_argument("--mix", default=None, metavar="FILE",
                    help="train on the groups of writers this file names (hw/mix.py; data/mixes/), each writer "
                         "prepared on that writer's own lines; replaces --writer")
    mx.add_argument("--allow-panel-writers", action="store_true",
                    help="let a mix contain writers of a test panel (data/panels/): a base meant for testing "
                         "adapters on those writers must never have seen them")
    args = ap.parse_args(argv)
    mix_groups = None
    replay_groups = None
    if args.adapter_decay < 0:
        ap.error("--adapter-decay must not be negative")
    if args.adapter_decay > 0 and args.adapter == "none":
        ap.error("--adapter-decay pulls an adapter towards the base: give --adapter")
    if args.replay:
        if args.mix:
            ap.error("--replay rehearses other writers next to one writer; not with --mix")
        if not 0 < args.replay_share < 1:
            ap.error("--replay-share must lie between 0 and 1")
        if args.replay_writers < 0:
            ap.error("--replay-writers must not be negative")
        try:
            replay_groups, replay_panels = resolve_replay(args.replay, args.brush_cache, args.writer, args.panel,
                                                          args.replay_writers, args.seed)
        except (OSError, ValueError) as e:
            ap.error(f"--replay: {e}")
    if args.mix:
        if args.writer != MAIN_WRITER:
            ap.error("--mix names its writers; leave out --writer")
        given = [o for o, v in (("--panel", args.panel), ("--pool", args.pool), ("--limit-lines", args.limit_lines),
                                ("--limit-ids", args.limit_ids), ("--held-out-ids", args.held_out_ids)) if v is not None]
        if args.train_all:
            given.append("--train-all")
        if given:
            ap.error(f"--mix holds out a fixed part of every writer itself; leave out {' '.join(given)}")
        if args.resample != "time":
            ap.error("--resample space is not yet supported with --mix")
        if args.dot_rule != "fixed":
            ap.error("--dot-rule writer fits one writer's dots; it does not go with --mix")
        try:
            spec = mix.load(args.mix)
            mix_groups = mix.resolve(spec, args.brush_cache)
            on_panel = mix.panel_writers(mix.panels_named(spec))
        except (OSError, ValueError) as e:
            ap.error(f"--mix: {e}")
        bad = sorted({w for g in mix_groups for w in g["writers"] if w in on_panel}, key=lambda w: (len(w), w))
        if bad and not args.allow_panel_writers:
            ap.error(f"--mix: {', '.join(bad)} are writers of a test panel "
                     f"({', '.join(sorted({on_panel[w] for w in bad}))}); a shared base must never train on the "
                     "writers its adapters are tested on (--allow-panel-writers to do it anyway)")
        # every writer is read as a single-writer run with --lines-only --no-legacy would be: recorded in meta args
        args.lines_only = args.no_legacy = True
    elif args.brush_cache and (replay_groups is None or brush.is_writer(args.writer)):
        if not brush.is_writer(args.writer):
            ap.error(f"--brush-cache reads BRUSH writers: give --writer b<number>, not {args.writer!r}")
        if not brush.has_writer(args.brush_cache, args.writer):
            ap.error(f"--brush-cache: {args.brush_cache} has no writer {args.writer} (build the cache with "
                     "scripts/brush_prepare.py)")
        # BRUSH holds whole lines only, and the older datasets belong to the main writer: recorded in meta args
        args.lines_only = args.no_legacy = True
    elif brush.is_writer(args.writer):
        ap.error(f"--writer {args.writer} is a BRUSH writer: give --brush-cache DIR")
    if (args.panel is None) != (args.pool is None):
        ap.error("--panel and --pool go together")
    if args.tune and args.panel is None:
        ap.error("--tune goes with --panel FILE --pool N")
    if args.panel is not None:
        if args.limit_lines is not None or args.limit_ids is not None or args.held_out_ids is not None:
            ap.error("--panel --pool names both sides already; leave out --limit-lines, --limit-ids and --held-out-ids")
        try:
            panel_train, panel_held = panel.lines(args.panel, args.writer, args.pool, args.tune)
        except (OSError, ValueError) as e:
            ap.error(f"--panel: {e}")
    held_out_ids = None
    if args.held_out_ids is not None:
        try:
            held_out_ids = dataset.read_ids(args.held_out_ids)
        except OSError as e:
            ap.error(f"--held-out-ids: {e}")
        if not held_out_ids:
            ap.error(f"--held-out-ids: {args.held_out_ids} lists no ids")
    if args.panel is not None:
        held_out_ids = panel_held
    if held_out_ids is not None and args.train_all:
        ap.error("--train-all holds out nothing; it does not go with --held-out-ids or --panel")
    limited = args.limit_lines is not None or args.limit_ids is not None or args.panel is not None
    if limited and not (args.lines_only and args.no_legacy):
        ap.error("--limit-lines and --limit-ids need --lines-only and --no-legacy (single words and older "
                 "datasets would be recordings outside the limit)")
    if args.limit_lines is not None and args.limit_ids is not None:
        ap.error("give --limit-lines or --limit-ids, not both")
    if args.limit_lines is not None and args.limit_lines < 1:
        ap.error("--limit-lines must be at least 1")
    limit_ids = None
    if args.limit_ids is not None:
        try:
            limit_ids = dataset.read_ids(args.limit_ids)
        except OSError as e:
            ap.error(f"--limit-ids: {e}")
        if not limit_ids:
            ap.error(f"--limit-ids: {args.limit_ids} lists no ids")
    if args.panel is not None:
        limit_ids = panel_train
    if limit_ids is not None and held_out_ids is not None and set(limit_ids) & set(held_out_ids):
        ap.error(f"a held-out line may never be trained on: {sorted(set(limit_ids) & set(held_out_ids))[:10]}")
    if args.adapter != "none" and args.resume_from:
        ap.error("--resume-from does not continue adapter runs; start the run again")
    if args.resume_from and os.path.exists(os.path.join(args.resume_from, "last", "adapter.pt")):
        ap.error(f"{args.resume_from} was an adapter run; --resume-from does not continue those")
    # checked here, before the data preparation, rather than when the adapter is made
    if args.adapter == "lora" and args.lora_rank < 1:
        ap.error("--lora-rank must be at least 1")
    if args.adapter == "bias" and not args.adapter_extra:
        ap.error("--adapter bias with an empty --adapter-extra trains nothing")
    if args.adapter == "bias":
        ignored = [o for o, given in (("--lora-rank", args.lora_rank != 8), ("--lora-alpha", args.lora_alpha is not None),
                                      ("--lora-targets", args.lora_targets != list(lora.TARGETS)),
                                      ("--lora-scaling", args.lora_scaling != "sqrt")) if given]
        if ignored:
            print(f"note: --adapter bias has no low-rank part; {' '.join(ignored)} has no effect", flush=True)

    if args.threads:
        torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    os.makedirs(args.out, exist_ok=True)
    ensure_base(args.base)
    with open(os.path.join(args.base, "stats.json")) as f:
        base_stats = json.load(f)

    charset = Charset(DEFAULT_CHARSET)
    resumed = None
    if args.resume_from:
        with open(os.path.join(args.resume_from, "train_state.json"), encoding="utf-8") as f:
            resumed = json.load(f)
        with open(os.path.join(args.resume_from, "history.json"), encoding="utf-8") as f:
            resumed["history"] = json.load(f)
        best_src = os.path.join(args.resume_from, "best")
        if os.path.abspath(best_src) != os.path.abspath(os.path.join(args.out, "best")):
            shutil.copytree(best_src, os.path.join(args.out, "best"), dirs_exist_ok=True)
            # last/ too: a run that is continued once more (scripts/experiment.py --resume) needs it even when
            # this job ends before an epoch is finished
            shutil.copytree(os.path.join(args.resume_from, "last"), os.path.join(args.out, "last"), dirs_exist_ok=True)
            for name in ("train_state.json", "history.json"):
                shutil.copyfile(os.path.join(args.resume_from, name), os.path.join(args.out, name))
    model, base_meta = build_model(os.path.join(args.resume_from, "last") if resumed else (args.init or args.base),
                                   charset)
    model.to(device)
    mu, std = base_meta["mu"], base_meta["std"]

    token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")
    val_groups = None                        # a mix: group name -> (real, composed) held-out items
    if mix_groups is not None:
        # the test panels' held-out sentences are never trained on, whoever wrote them
        held_texts = mix.panel_texts(sorted(set(on_panel.values())), args.brush_cache)
        corpus, report, meta_mix = load_mix(mix_groups, args, base_stats, token, charset, mu, std, held_texts)
        print(f"mix: {meta_mix['panel_texts_left_out']} lines left out that say one of the "
              f"{len(held_texts)} held-out sentences of the test panels", flush=True)
        few_shot = None
        val_groups = corpus.validation_groups()
        val_real = [x for r, _ in val_groups.values() for x in r]
        val_comp = [x for _, c in val_groups.values() for x in c]
    else:
        inks, report = load_corpus_inks(args.cache, base_stats, token, fetch=not args.no_fetch,
                                        writer=args.writer, legacy=not args.no_legacy, lines_only=args.lines_only,
                                        calibration=args.calibration, line_size=args.line_size,
                                        limit_lines=args.limit_lines, limit_order=args.limit_order, seed=args.seed,
                                        train_all=args.train_all, limit_ids=limit_ids, held_out_ids=held_out_ids,
                                        brush_cache=(args.brush_cache if replay_groups is None
                                                     or brush.is_writer(args.writer) else None),
                                        **({} if args.resample == "time" else {"resample": args.resample}))
        few_shot = report.get("few_shot")
        # the held-out side: given (--held-out-ids, --panel), that of the full set (a few-shot run), or
        # dataset.split's
        held_out = report.get("held_out_ids", few_shot["held_out_ids"] if few_shot else None)
        if args.level_words:
            inks = [dataset.level_words(i) if i.kind == "line" else i for i in inks]
        corpus = Corpus(inks, report, charset, mu, std, seed=args.seed, special_share=args.special_share,
                        train_all=args.train_all, window_chars=tuple(args.window_chars), max_points=args.max_points,
                        augment=tuple(args.augment), dot_weight=args.dot_weight,
                        held_out=set(held_out) if held_out is not None else None,
                        compose_balance=args.compose_balance,
                        **({} if args.dot_rule == "fixed" else {"dot_rule": args.dot_rule}))
        if args.dot_rule != "fixed":
            print("dot rule:", json.dumps(corpus.dot_fit), flush=True)
        val_real, val_comp = corpus.validation()
    replay, meta_replay = None, None
    if replay_groups is not None:
        # the held-out sentences of the test panels are never trained on, whoever wrote them (as in a mix)
        replay, _, mm = load_mix(replay_groups, args, base_stats, token, charset, mu, std,
                                 mix.panel_texts(replay_panels, args.brush_cache))
        meta_replay = {"file": args.replay, "share": args.replay_share,
                       "groups": [{"name": g["name"], "share": g["share"], "writers": g["writers"]} for g in replay_groups],
                       "n_writers": sum(len(g["writers"]) for g in replay_groups),
                       "panel_texts_left_out": mm["panel_texts_left_out"],
                       "seconds_to_prepare": mm["seconds_to_prepare"]}
        print("replay:", json.dumps({k: meta_replay[k] for k in ("file", "share", "n_writers", "seconds_to_prepare")}),
              flush=True)
    print("data:", json.dumps({**corpus.counts, "snapshot": report["data_snapshot"], "gap_xh": [round(g, 2) for g in corpus.gap],
                               "xh_model": round(report["xh_model"], 1), "step_xh": round(report["step_xh"], 4),
                               "calibration": args.calibration, "line_size": args.line_size,
                               "excluded": report["excluded"],
                               "sources": report["counts"]}))

    meta = {"charset": charset.chars, "mu": mu, "std": std, "xh_model": report["xh_model"],
            "step_xh": report["step_xh"], "gap_xh": list(corpus.gap), "tall_ratio": report["tall_ratio"],
            "base": os.path.basename(os.path.normpath(args.base)), "data": report["counts"],
            "writer": args.writer, "lines_only": bool(args.lines_only), "level_words": bool(args.level_words),
            "window_chars": list(args.window_chars), "augment": list(args.augment),
            "dot_weight": args.dot_weight, "input_noise": args.input_noise, "calibration": args.calibration,
            "line_size": args.line_size, "max_points": args.max_points,
            **({} if args.resample == "time" else {"resample": args.resample}),
            **({} if not args.compose_balance else {"compose_balance": args.compose_balance}),
            # the writer's own dot length: read again by the check of written pieces (hw.sampling: judge)
            **({} if args.dot_rule == "fixed" else {"dot_rule": args.dot_rule, "dot_max_length": corpus.dot_length,
                                                    "dot_fit": corpus.dot_fit}),
            # enough to trace a result back: every option, which recordings were there, which lines were held out
            "args": vars(args), "data_snapshot": report["data_snapshot"],
            "held_out_line_ids": sorted(i.id for i in corpus.val_lines)}
    if meta_replay is not None:
        meta["replay"] = meta_replay
    if args.adapter_decay > 0:
        meta["adapter_decay"] = args.adapter_decay
    if mix_groups is not None:
        # a base of many writers: xh_model, step_xh, gap_xh and tall_ratio above are medians over its writers
        meta["writer"] = "mix"
        meta["mix"] = meta_mix
        print("mix:", json.dumps([{k: g[k] for k in ("name", "share", "n_writers", "counts")}
                                  for g in meta_mix["groups"]]), flush=True)
    if held_out_ids is not None:
        # how the held-out side was chosen, for scripts/evaluate.py: with it the preparation is fitted on the
        # training lines only (load_with_held_out), without it as dataset.split / few_shot_lines do
        meta["held_out_from"] = ("panel-tune" if args.tune else "panel") if args.panel else "file"
        meta["dropped_ids"] = report["dropped_ids"]              # training recordings the fitted preparation lost
        print(f"held out: the {len(corpus.val_lines)} lines given ({meta['held_out_from']}); the preparation is "
              f"fitted on the training side only, {len(report['dropped_ids'])} training recordings dropped", flush=True)
    # The writers the starting point has already trained on (a shared base, a model of another writer): a run
    # on top of it carries them on, so that it can never be scored on a panel writer the base saw
    # (scripts/evaluate.py, scripts/panel_study.py refuse that).  A resumed run keeps what it had.
    seen = panel.writers_seen(base_meta) if args.init and not resumed else set(base_meta.get("base_writers") or [])
    if seen:
        meta["base_writers"] = sorted(seen, key=lambda w: (len(w), w))
    if few_shot:
        meta["few_shot"] = {"limit_lines": few_shot["limit_lines"], "limit_order": few_shot["limit_order"],
                            "train_lines": len(few_shot["train_line_ids"]), "held_out_lines": len(corpus.val_lines),
                            "train_line_ids": few_shot["train_line_ids"], "dropped_ids": few_shot["dropped_ids"]}
        print(f"few-shot: {len(few_shot['train_line_ids'])} lines ({few_shot['limit_order']}), "
              f"{len(corpus.val_lines)} held-out lines", flush=True)

    # ---------------------------------------------------------------- adapter
    # With an adapter the network's own weights stay at their starting values
    # (`base`) and are never changed; the optimiser, clipping, the running
    # average and raw.pt work on the adapter's tensors, and what is judged and
    # saved is base + adapter (merged), with adapter.pt next to model.pt.
    adapter, base = None, None
    if args.adapter != "none":
        start_dir = args.init or args.base
        with open(os.path.join(start_dir, "meta.json"), encoding="utf-8") as f:
            start_charset = json.load(f).get("charset", BASE_CHARSET)
        base = {n: p.detach().clone() for n, p in model.named_parameters()}
        for p in model.parameters():
            p.requires_grad_(False)
        adapter = lora.create({n: t.cpu() for n, t in base.items()}, args.adapter, args.lora_rank, args.lora_alpha,
                              args.lora_targets, args.adapter_extra, n_base_chars=len(BASE_CHARSET) + 1,
                              hidden=model.hidden_size, seed=args.seed, scaling=args.lora_scaling)
        adapter["tensors"] = {n: t.to(device) for n, t in adapter["tensors"].items()}
        adapter["header"].update(charset=charset.chars, base={
            "dir": os.path.normpath(start_dir),          # as given, so that lora.merge_files can find it
            "sha256": lora.file_sha256(os.path.join(start_dir, "model.pt")), "charset": start_charset})
        info = lora.adapter_info(adapter)
        meta["adapter"] = info
        n_all = sum(p.numel() for p in model.parameters())
        print(f"adapter: {args.adapter}" + (f" rank {info['rank']} alpha {info['alpha']:g} scaling {info['scaling']} on "
                                             f"{' '.join(info['targets'])}" if args.adapter == "lora" else "")
              + f", extras {' '.join(info['extras']) or 'none'}: trains {info['params']:,} of {n_all:,} parameters "
              f"({100 * info['params'] / n_all:.2f} %), {info['bytes_float32'] / 1024:.0f} kB as float32 "
              f"({info['bytes_float16'] / 1024:.0f} kB as float16)", flush=True)
        if info["no_saving"]:
            print(f"note: at this rank the factors of {' '.join(info['no_saving'])} hold at least as many numbers "
                  "as the matrix itself", flush=True)
        if args.new_char_boost != 1.0 and "newchars" not in info["extras"]:
            print("note: --new-char-boost acts on the newchars extra, which this adapter does not train", flush=True)

    def trained():
        """name -> tensor of what the optimiser changes."""
        return dict(model.named_parameters()) if adapter is None else adapter["tensors"]

    def export_adapter():
        """The adapter as it is judged and saved (its running average)."""
        return lora.with_tensors(adapter, ema if ema is not None else adapter["tensors"])

    def forward(target, tk, tl, inputs):
        if adapter is None:
            return model.forward(target, tk, tl, inputs=inputs)
        # the merged weights are built once per step; the network reads them at every time step
        return torch.func.functional_call(model, lora.merged(base, adapter), (target, tk, tl), {"inputs": inputs})

    def save(name: str, extra: dict):
        Synthesizer(model, charset, mu, std, dict(meta)).save(os.path.join(args.out, name), extra)
        if adapter is not None:
            lora.save(export_adapter(), os.path.join(args.out, name, "adapter.pt"))

    def to_dev(batch):
        return [t.to(device) for t in batch]

    # constants tried for the spread correction; the negative ones show a spread that is too wide
    SHIFTS = [round(0.05 * k, 2) for k in range(-3, 11)]

    @torch.no_grad()
    def evaluate_dev(items):
        """Mean NLL per point, one value per entry of SHIFTS."""
        if not items:
            return np.full(len(SHIFTS), np.nan)
        model.eval()
        total, n = np.zeros(len(SHIFTS)), 0
        for b in batches(items, 48):
            x, xl, tk, tl = to_dev(b)
            total += model.nll_spread(x, xl, tk, tl, SHIFTS).sum(dim=1).cpu().numpy()
            n += int(xl.sum())
        return total / max(n, 1)

    by_group = {}                                # a mix: the last validation of every group

    def validate():
        """(val_real, val_composed, shift) at the spread correction that suits the held-out real lines best.
        A mix scores every group on its own items; the values used for the shift and the score are the
        groups' values weighted by their shares (groups without held-out lines left out)."""
        if val_groups is not None:
            return validate_groups()
        r, c = evaluate_dev(val_real), evaluate_dev(val_comp)
        ref = c if np.isnan(r).all() else r
        if args.sd_shift is not None or np.isnan(ref).all():       # nothing held out, or the correction is given
            k = int(np.argmin([abs(v - (args.sd_shift or 0.0)) for v in SHIFTS]))
            return float(r[k]), float(c[k]), float(args.sd_shift or 0.0)
        k = int(np.nanargmin(ref))
        return float(r[k]), float(c[k]), SHIFTS[k]

    def validate_groups():
        share = {g["name"]: g["share"] for g in mix_groups}
        per = {name: (evaluate_dev(r), evaluate_dev(c)) for name, (r, c) in val_groups.items()}

        def weighted(j):
            have = [n for n in per if not np.isnan(per[n][j]).all()]
            if not have:
                return np.full(len(SHIFTS), np.nan)
            return sum(share[n] * per[n][j] for n in have) / sum(share[n] for n in have)
        r, c = weighted(0), weighted(1)
        ref = c if np.isnan(r).all() else r
        if args.sd_shift is not None or np.isnan(ref).all():
            k = int(np.argmin([abs(v - (args.sd_shift or 0.0)) for v in SHIFTS]))
        else:
            k = int(np.nanargmin(ref))
        by_group.clear()
        by_group.update({n: {"val_real": float(v[0][k]), "val_composed": float(v[1][k]),
                             "val_items": [len(val_groups[n][0]), len(val_groups[n][1])]} for n, v in per.items()})
        return float(r[k]), float(c[k]), (SHIFTS[k] if args.sd_shift is None else float(args.sd_shift))

    ema = None                                   # name -> running average of that parameter

    @contextlib.contextmanager
    def exported():
        """The weights as they are judged and saved: the running average of the
        training weights (with an adapter: base + the adapter's running average)."""
        params = dict(model.named_parameters())
        backup = {n: p.detach().clone() for n, p in params.items()}
        with torch.no_grad():
            if adapter is not None:
                for n, w in lora.merged(base, export_adapter()).items():
                    params[n].copy_(w)
            elif ema is not None:
                for n, p in params.items():
                    p.copy_(ema[n])
        try:
            yield
        finally:
            with torch.no_grad():
                for n, p in params.items():
                    p.copy_(backup[n])

    opt = torch.optim.Adam(model.parameters() if adapter is None else lora.parameters(adapter), lr=args.lr)
    # The appended characters (umlauts, sharp s ...) start as copies of similar
    # base letters.  Fine-tuning takes comparatively few, small steps -- enough
    # to bend a hand, too little to pull "ä" away from "a".  Two things help:
    # small batches (many steps per epoch for the same compute) and letting the
    # rows of weights that read those characters move `new_char_boost` times as
    # far per step.  Much larger boosts (20) were tried and damaged the letter
    # shapes; 5 is a compromise.
    n_base, H = len(BASE_CHARSET) + 1, model.hidden_size
    new_idx = torch.arange(n_base, charset.size, device=device)
    boosted = [(model.lstm1.W_xh, 3 + new_idx), (model.lstm2.W_xh, 3 + H + new_idx),
               (model.lstm3.W_xh, 3 + H + new_idx)] if args.new_char_boost != 1.0 and len(new_idx) else []
    if adapter is not None:              # the same rows, held by the adapter as row deltas
        boosted = [(t, torch.arange(t.shape[0], device=device)) for n, t in adapter["tensors"].items()
                   if n.endswith(".rows")] if args.new_char_boost != 1.0 else []
    steps_per_epoch = math.ceil(args.epoch_items / args.batch)
    total_steps = steps_per_epoch * args.epochs
    start = resumed["epoch"] if resumed else 0
    step0 = start * steps_per_epoch          # a resumed run continues the learning-rate curve where it was
    sched = torch.optim.lr_scheduler.LambdaLR(
        opt, lambda s: (args.lr_final + 0.5 * (args.lr - args.lr_final) *
                        (1 + math.cos(math.pi * min(s + step0, total_steps) / total_steps))) / args.lr)

    def score_of(v_real, v_comp):
        # real lines are what we want to imitate; composed lines keep the score stable
        if math.isnan(v_real):
            return v_comp
        return v_real if math.isnan(v_comp) else 0.75 * v_real + 0.25 * v_comp

    shift = 0.0

    def sampler(path):
        with exported():
            progress_sheet(model, charset, mu, std, meta, corpus, path)

    rng = np.random.default_rng(args.seed + 1)
    noise_gen = torch.Generator().manual_seed(args.seed + 2)
    if args.ema > 0:
        ema = {n: p.detach().clone() for n, p in trained().items()}
    if resumed:
        history, best, best_epoch = resumed["history"], resumed["best"], resumed["best_epoch"]
        t0 = time.time() - 60 * resumed.get("minutes", 0)
        print(f"resuming after epoch {start} (best epoch {best_epoch})")
        # last/model.pt holds the averaged weights; the raw training weights are next to it when the run
        # is continued on the same machine
        raw = os.path.join(args.resume_from, "last", "raw.pt")
        if os.path.exists(raw):
            model.load_state_dict(load_state(raw))
    else:
        v_real, v_comp, shift = validate()
        print(f"epoch  0 | before training | val real {v_real:.4f} | val composed {v_comp:.4f} | spread {shift:+.2f}")
        history = [dict(epoch=0, val_real=v_real, val_composed=v_comp, score=score_of(v_real, v_comp),
                        sd_shift=shift)]
        if val_groups is not None:
            history[0]["groups"] = json.loads(json.dumps(by_group))
            print("groups:", json.dumps({n: round(v["val_real"], 4) for n, v in by_group.items()}), flush=True)
        best, best_epoch, t0 = float("inf"), 0, time.time()
    info = dict(out=args.out, epochs=args.epochs, counts=corpus.counts, history=history, sample=sampler)
    stopped = bool(hooks and hooks.started(dict(info, epoch=start, best_epoch=best_epoch)))
    no_score = math.isnan(history[0]["score"])               # nothing held out: see keeps()
    # The largest values the window's three layers put out while training (before WINDOW_LIMIT) and the
    # smallest log_sd of the mixture head (before LOG_SD_FLOOR): numbers the loss does not hold in place
    # can drift without it noticing (hw/model.py), and this is where it shows.
    peak_step, low_step, watching = {}, [None], [False]

    def watch(name):
        def hook(module, inputs, output):
            if watching[0]:
                peak_step[name] = larger(peak_step.get(name), float(output.detach().max()))
        return hook

    def watch_sd(module, inputs, output):
        if watching[0]:
            low_step[0] = smaller(low_step[0], float(output.detach().min()))
    watches = [getattr(model.window, name).register_forward_hook(watch(name)) for name in ("alpha", "beta", "k")]
    watches.append(model.mixture.sd.register_forward_hook(watch_sd))
    step_log = open(os.path.join(args.out, "steps.jsonl"), "a") if args.step_log else None
    step_no, bad_in_a_row = start * steps_per_epoch, 0

    for epoch in range(start + 1, args.epochs + 1):
        if stopped:
            break
        model.train()
        if replay is None:
            items = corpus.epoch(args.epoch_items, args.real_share)
        else:
            n_replay = replay_items(args.epoch_items, args.replay_share)
            items = corpus.epoch(args.epoch_items - n_replay, args.real_share) + replay.epoch(n_replay, args.real_share)
        run, pts, t_ep, norms, skipped, peak, low = 0.0, 0, time.time(), [], 0, {}, None
        for b in batches(items, args.batch, rng, weights=True):
            x, xl, tk, tl, w = to_dev(b)
            inputs, target = jittered(x, args.input_noise, noise_gen) if args.input_noise > 0 else (None, x)
            mask = (torch.arange(x.shape[1], device=device)[None, :] < xl[:, None]).float()
            peak_step.clear()
            low_step[0] = None
            watching[0] = True
            per_point = -forward(target, tk, tl, inputs).log_prob(target) * mask
            watching[0] = False
            nll = per_point.sum(dim=1)                       # what is reported: every point counts once
            loss = (per_point * w).sum() / xl.sum()
            opt.zero_grad(set_to_none=True)
            loss.backward()
            # the norm before clipping goes into history.json: an adapter's gradient is far smaller than that of
            # the whole network, so the same --clip acts on one and practically never on the other
            norm = float(torch.nn.utils.clip_grad_norm_(
                model.parameters() if adapter is None else trained().values(), args.clip))
            step_no += 1
            loss_now = float(loss.detach())
            for name, v in peak_step.items():
                peak[name] = larger(peak.get(name), v)
            if low_step[0] is not None:
                low = smaller(low, low_step[0])
            if step_log:
                print(json.dumps(dict(step=step_no, epoch=epoch, loss=loss_now, grad_norm=norm, points=x.shape[1],
                                      chars=tk.shape[1], window={n: round(v, 3) for n, v in peak_step.items()},
                                      log_sd_low=None if low_step[0] is None else round(low_step[0], 3))),
                      file=step_log, flush=True)
            if not (math.isfinite(loss_now) and math.isfinite(norm)):
                # One step with a loss or a gradient that is not a number would turn every weight into NaN
                # (clipping spreads it over the whole gradient, Adam keeps it).  The step is left out: weights,
                # optimiser and running average stay as they are, only the learning-rate curve moves on.
                opt.zero_grad(set_to_none=True)
                skipped += 1
                bad_in_a_row += 1
                print(f"step {step_no} (epoch {epoch}) left out: loss {loss_now}, gradient norm {norm}; "
                      f"window {json.dumps({n: round(v, 1) for n, v in peak_step.items()})}, "
                      f"lowest log_sd {low_step[0]}", flush=True)
                if bad_in_a_row >= BAD_STEPS:
                    kept = (f"The weights of the last complete epoch are in {args.out}/last."
                            if len(history) > 1 else "No epoch was completed, so nothing was saved.")
                    raise TrainingStopped(f"training stopped: {BAD_STEPS} steps in a row gave no finite loss or "
                                          f"gradient. {kept}")
                with warnings.catch_warnings():       # "scheduler before optimizer", if it is the run's first step
                    warnings.simplefilter("ignore", UserWarning)
                    sched.step()
                continue
            bad_in_a_row = 0
            norms.append(norm)
            before = [W.detach()[rows].clone() for W, rows in boosted]
            opt.step()
            with torch.no_grad():
                for (W, rows), b in zip(boosted, before):
                    W[rows] = b + args.new_char_boost * (W[rows] - b)
            if args.adapter_decay > 0:
                decay_adapter(adapter, args.adapter_decay, opt.param_groups[0]["lr"])
            sched.step()
            if ema is not None:
                # follows quickly at first; counted in steps, left out or not, as a continued run counts them
                d = min(args.ema, (1 + step_no) / (10 + step_no))
                with torch.no_grad():
                    for n, p in trained().items():
                        ema[n].mul_(d).add_(p.detach(), alpha=1 - d)
            run += float(nll.detach().sum())
            pts += int(xl.sum())
        with exported():
            v_real, v_comp, shift = validate()
        score = score_of(v_real, v_comp)
        flag = ""
        extra = {"epoch": epoch, "val_real": v_real, "val_composed": v_comp, "spread_fit": shift}
        with exported():
            if keeps(score, best, no_score):
                best, best_epoch, flag = (best if math.isnan(score) else score), epoch, " *"
                save("best", extra)
            save("last", extra)
        if math.isnan(score) and not no_score:
            print(f"note: epoch {epoch} has no finite held-out score and is not kept as the best", flush=True)
        over = {n: round(v, 1) for n, v in peak.items() if not v <= WINDOW_LIMIT}
        if over:
            print(f"note: epoch {epoch}: the window reached {json.dumps(over)} (limit {WINDOW_LIMIT:g}): a window "
                  "component has run away; the limit keeps the numbers finite", flush=True)
        if low is not None and not low >= LOG_SD_FLOOR:
            print(f"note: epoch {epoch}: the mixture head's log_sd reached {low:.1f} (floor {LOG_SD_FLOOR:g}): a "
                  "component has run away; the floor keeps the numbers finite", flush=True)
        if adapter is None:
            torch.save(model.state_dict(), os.path.join(args.out, "last", "raw.pt"))
        else:                                    # the adapter's own training values
            lora.save(adapter, os.path.join(args.out, "last", "raw.pt"))
        train_nll = run / pts if pts else float("nan")       # an epoch whose every step was left out
        history.append(dict(epoch=epoch, train=train_nll, val_real=v_real, val_composed=v_comp, score=score,
                            sd_shift=shift, seconds=time.time() - t_ep, real_items=corpus.last_real,
                            grad_norm=float(np.median(norms)) if norms else float("nan"),
                            clipped=float(np.mean(np.array(norms) > args.clip)) if norms else float("nan"),
                            skipped_steps=skipped, window_peak={n: round(v, 3) for n, v in sorted(peak.items())},
                            log_sd_low=None if low is None else round(low, 3)))
        if val_groups is not None:
            history[-1]["groups"] = {n: dict(v, **corpus.last_by_group.get(n, {})) for n, v in by_group.items()}
            print("groups:", json.dumps({n: round(v["val_real"], 4) for n, v in by_group.items()}), flush=True)
        print(f"epoch {epoch:2d} | train {train_nll:.4f} | val real {v_real:.4f} | val composed {v_comp:.4f}"
              f" | spread {shift:+.2f} | {time.time() - t_ep:.0f}s | lr {sched.get_last_lr()[0]:.1e}{flag}", flush=True)
        with open(os.path.join(args.out, "history.json"), "w") as f:
            json.dump(history, f, indent=1)
        with open(os.path.join(args.out, "train_state.json"), "w") as f:
            json.dump(dict(epoch=epoch, epochs=args.epochs, best=best, best_epoch=best_epoch,
                           minutes=(time.time() - t0) / 60), f)
        if args.sample_every and epoch % args.sample_every == 0:
            with exported():
                sample_sheet(model, charset, mu, std, meta, corpus, os.path.join(args.out, f"samples_{epoch:03d}.png"))
        if hooks and hooks.epoch(dict(info, epoch=epoch, best_epoch=best_epoch, minutes=(time.time() - t0) / 60)):
            print("stop requested, stopping")
            stopped = True
            break
        if args.patience and epoch - best_epoch >= args.patience:
            print(f"no improvement for {args.patience} epochs, stopping")
            break
        if args.max_minutes and (time.time() - t0) / 60 > args.max_minutes:
            print("time limit reached, stopping")
            break
    for h in watches:
        h.remove()
    if step_log:
        step_log.close()
    # A run that used its whole budget keeps its last epoch, whatever the held-out score says: the score
    # prefers an epoch near 12 of 20, but written samples of the last epoch are as steady and carry more dots,
    # and it has seen the rare characters most often.  (A run that was stopped or ran out of time keeps the
    # epoch with the best score.)
    last = history[-1]
    if last["epoch"] > 0 and best_epoch == 0:
        raise TrainingStopped("training gave no epoch with a finite held-out score, so there is none to keep")
    if (not stopped and last["epoch"] >= args.epochs and last["epoch"] != best_epoch
            and (no_score or math.isfinite(last["score"]))):
        shutil.copytree(os.path.join(args.out, "last"), os.path.join(args.out, "best"), dirs_exist_ok=True)
        raw = os.path.join(args.out, "best", "raw.pt")
        if os.path.exists(raw):
            os.remove(raw)
        print(f"keeping the last epoch {last['epoch']} (best held-out score: epoch {best_epoch})")
        best_epoch = last["epoch"]
    print(f"best epoch {best_epoch}, score {best:.4f}, total {(time.time() - t0) / 60:.1f} min")
    # How large the kept model writes at each legibility setting; the page layout scales words back with it.
    best_meta = os.path.join(args.out, "best", "meta.json")
    if os.path.exists(best_meta):
        from .page import measure_size

        kept_syn = Synthesizer.load(os.path.join(args.out, "best"))
        sampling = None
        if getattr(args, "calibrate_sampling", False):
            from . import calibrate

            sampling = calibrate.calibrate(kept_syn)
            print("sampling:", json.dumps(sampling))
        table = measure_size(kept_syn, **({"bias_mode": sampling["bias_mode"]} if sampling else {}))
        with open(best_meta, encoding="utf-8") as f:
            kept = json.load(f)
        kept["size_by_bias"] = table
        if sampling:
            kept["sampling"] = sampling
        with open(best_meta, "w", encoding="utf-8") as f:
            json.dump(kept, f, ensure_ascii=False, indent=1)
        print("letter size by legibility setting:", json.dumps(table))
    result = dict(best_epoch=best_epoch, best=best, epoch=history[-1]["epoch"], stopped=stopped,
                  minutes=(time.time() - t0) / 60)
    if hooks:
        best_pt = os.path.join(args.out, "best", "model.pt")
        if os.path.exists(best_pt):
            model.load_state_dict(load_state(best_pt))
        hooks.finished(dict(info, **result))
    return result


def shown(pieces: list[Ink]) -> list[Ink]:
    """The real pieces a picture may show: none of BRUSH (licence, docs/SPEC.md 3.2)."""
    return [p for p in pieces if p.source != brush.SOURCE]


@torch.no_grad()
def sample_sheet(model, charset, mu, std, meta, corpus: Corpus, path: str, seed: int = 0):
    """Generated lines next to real held-out lines of the writer (never of a
    BRUSH writer: neither the ink nor the texts may leave the machine,
    docs/SPEC.md 3.2; then the sheet shows generated lines only)."""
    was_training = model.training
    dev = next(model.parameters()).device
    syn = Synthesizer(model.cpu(), charset, mu, std, meta)
    real = shown(corpus.val_real)[:4]
    texts = SAMPLE_TEXTS + [r.text for r in real]
    gen = syn.write(texts, bias=0.8, seed=seed)
    scale = 1.0 / meta["xh_model"]
    for g in gen:
        g.points[:, :2] *= scale
    inks = gen[: len(SAMPLE_TEXTS)]
    titles = ["generiert: " + t for t in SAMPLE_TEXTS]
    colors = ["tab:blue"] * len(SAMPLE_TEXTS)
    for r, g in zip(real, gen[len(SAMPLE_TEXTS):]):
        inks += [r, g]
        titles += ["ECHT: " + r.text, "generiert: " + r.text]
        colors += ["k", "tab:blue"]
    contact_sheet(inks, path, titles=titles, colors=colors, row_height=1.0)
    model.to(dev)
    model.train(was_training)


@torch.no_grad()
def progress_sheet(model, charset, mu, std, meta, corpus: Corpus, path: str, n: int = 3, seed: int = 0):
    """A small picture of the progress: a few held-out lines of the writer
    (black), each with the model's attempt at the same text below (blue)."""
    was_training = model.training
    dev = next(model.parameters()).device
    real = shown(corpus.val_real)[:n] or shown(corpus.train_real)[:n]
    if not real:                                 # a BRUSH writer: nothing that may be shown
        return
    gen = Synthesizer(model.cpu(), charset, mu, std, meta).write([r.text for r in real], bias=0.8, seed=seed)
    inks, titles, colors = [], [], []
    for r, g in zip(real, gen):
        g.points[:, :2] /= meta["xh_model"]
        inks += [r, g]
        titles += ["Deine Schrift: " + r.text, "Modell: " + r.text]
        colors += ["k", "#2141B8"]
    contact_sheet(inks, path, titles=titles, colors=colors, row_height=0.85, width=10.0, dpi=100)
    model.to(dev)
    model.train(was_training)


if __name__ == "__main__":
    try:
        main()
    except TrainingStopped as e:
        raise SystemExit(str(e)) from None
