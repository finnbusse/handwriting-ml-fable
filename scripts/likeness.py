"""Likeness: does a model write like the person's REAL lines?

    python scripts/likeness.py --cache data_cache --dataset <owner>/<userdb> --writer <key> \
        --generic base=<base_dir> --model full=<model_dir> [--model half=<dir> ...] \
        --out runs/likeness [--n 24] [--seeds 11 12] [--bias 0.4]

Each model rewrites the person's own lines (the same texts).  Real and written
ink are then compared feature by feature (size, proportions, width, slant,
spacing, pen lifts, line height, pen step) and letter by letter (the ink is cut
into characters with one model's attention under teacher forcing; glyphs of the
same character are compared as resampled strokes).

Raw differences mean little, so two anchors are measured for every hand, with
the same set sizes and the same mismatch of texts as the model's comparison:

    floor    the person's own lines of half A against their lines of half B
    generic  the unadapted base writing the texts of half A against real half B
    model    the model writing the texts of half A against real half B

and a model is reported by its position between them:

    position = (generic - model) / (generic - floor)     0 = generic, 1 = as
                                                         close as the person is
                                                         to themselves

averaged over many random halvings.  A feature on which the generic hand is
already inside the person's own spread cannot tell models apart for this hand:
it gets no position of its own.  The overall number pools all features (sum of distances), so a
feature counts by how far the generic hand is from the person on it.

Two overall numbers are given.  "visible" leaves out the two pen-speed features
(pen step, points per letter), which no written page shows; quote that one for
what a reader sees.  "overall" holds all features.

Positions can be compared only within one hand, one generic base, one set of
real lines and one bias: the 0 of the scale is that base on those lines.  A
wrong hand is low, but not necessarily below 0.  Use all the person's lines and
at least 3 sampling seeds; a difference below about 0.10 is noise.

The glyph check (`identity`) asks of every cut glyph whether the nearest of the
person's own letter templates is the letter the text says.  On the hands tried
it recognises only 35 to 44 % of the person's REAL glyphs, so it is no measure
of correct characters; it is stored in the JSON for reference and not printed
with the positions.
"""
import argparse
import glob
import json
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # the repo root, for "hw"

FEATURES = ["x_height", "ascender_ratio", "width_per_char", "slant_deg", "word_gap", "inner_gap",
            "strokes_per_letter", "line_height", "pen_step", "points_per_letter"]
PEN_SPEED = ("pen_step", "points_per_letter")       # how fast the pen moved: not visible on a page
GLYPH_POINTS = 16
MIN_GLYPHS = 3           # a letter needs this many glyphs on both sides to be compared
MIN_SPREAD = 0.25        # generic must be this much (in real SDs) beyond the floor to give a position
MAX_DISTANCE = 6.0       # no single feature may count for more than this many real SDs
MIN_SD = {"slant_deg": 1.0}          # smallest line-to-line spread a feature is given (else 2 % of its median)


# ------------------------------------------------------------------ features
def line_features(ink) -> dict:
    """The numbers of one written line (ink in x-height units, with its text)."""
    from compare import style_stats

    out = dict(style_stats([ink]))
    out["slant_deg"] = chord_slant(ink)
    p = ink.points
    letters = max(len(ink.text.replace(" ", "")), 1)
    out["line_height"] = float(np.percentile(p[:, 1], 95) - np.percentile(p[:, 1], 5)) if len(p) else None
    d = np.diff(p[:, :2], axis=0)[p[:-1, 2] < 0.5]
    out["pen_step"] = float(np.median(np.hypot(d[:, 0], d[:, 1]))) if len(d) > 5 else None
    out["points_per_letter"] = len(p) / letters
    strokes = ink.strokes()
    jumps, reach = [], (float(strokes[0][:, 0].max()) if strokes else 0.0)
    for st in strokes[1:]:
        jumps.append(float(st[:, 0].min() - reach))
        reach = max(reach, float(st[:, 0].max()))
    inner = sorted(jumps, reverse=True)[ink.text.count(" "):]          # without the word gaps
    inner = [j for j in inner if j > 0.02]
    out["inner_gap"] = float(np.median(inner)) if len(inner) >= 3 else None
    return out


def chord_slant(ink, step: float = 0.1, span: int = 4):
    """Slant in degrees from chords of span*step x-heights along every stroke (steep ones only).
    compare.style_stats takes single steps: on tablet ink many steep steps have dx exactly 0, so
    its median is exactly 0 for an upright hand whatever the true lean, and never 0 for written ink."""
    ratios = []
    for st in ink.strokes():
        if len(st) < 3:
            continue
        length = float(np.sum(np.hypot(*np.diff(st, axis=0).T)))
        k = int(length / step) + 1
        if k <= span:
            continue
        q = resample_path(st, k)
        d = q[span:] - q[:-span]
        steep = d[np.abs(d[:, 1]) > 2.0 * np.abs(d[:, 0])]
        ratios += (-steep[:, 0] / steep[:, 1]).tolist()
    return float(np.degrees(np.arctan(np.median(ratios)))) if len(ratios) > 10 else None


def feature_table(inks) -> np.ndarray:
    rows = [line_features(i) for i in inks]
    return np.array([[np.nan if r.get(f) is None else float(r[f]) for f in FEATURES] for r in rows], dtype=float).reshape(-1, len(FEATURES))


def robust_sd(table: np.ndarray) -> np.ndarray:
    """Line-to-line spread of each feature in the real hand (the unit of all distances)."""
    with np.errstate(all="ignore"):
        med = np.nanmedian(table, axis=0)
        sd = 1.4826 * np.nanmedian(np.abs(table - med), axis=0)
        plain = np.nanstd(table, axis=0)
    sd = np.where(np.isfinite(sd) & (sd > 1e-6), sd, plain)
    floor = 0.02 * np.maximum(np.abs(np.nan_to_num(med)), 1.0)
    if table.shape[1] == len(FEATURES):
        floor = np.maximum(floor, [MIN_SD.get(f, 0.0) for f in FEATURES])
    return np.maximum(np.nan_to_num(sd, nan=1.0), floor)


def set_distance(a: np.ndarray, b: np.ndarray, sd: np.ndarray) -> np.ndarray:
    """|median(a) - median(b)| per feature in real SDs; nan where a side has fewer than 3 values."""
    out = np.full(a.shape[1], np.nan)
    for f in range(a.shape[1]):
        x, y = a[:, f], b[:, f]
        x, y = x[np.isfinite(x)], y[np.isfinite(y)]
        if len(x) >= 3 and len(y) >= 3:
            out[f] = min(abs(float(np.median(x)) - float(np.median(y))) / sd[f], MAX_DISTANCE)
    return out


def halvings(n: int, splits: int, seed: int = 0):
    rng = np.random.default_rng(seed)
    for _ in range(splits):
        perm = rng.permutation(n)
        yield perm[: n // 2], perm[n // 2:]


def position(generic: float, floor: float, model: float, min_spread: float = MIN_SPREAD):
    """Where `model` sits between generic (0) and the person's own floor (1); None if the
    generic hand is not clearly further from the person than the person from themselves."""
    if not all(np.isfinite(v) for v in (generic, floor, model)) or generic - floor < min_spread:
        return None
    return float((generic - model) / (generic - floor))


def feature_scores(real: np.ndarray, written: dict, rows: list[int], splits: int = 200, seed: int = 0) -> dict:
    """real: (n_real, F) features of the person's lines.  written[tag]: (len(rows), F) features of
    the model's lines, written[tag][j] rewriting real line rows[j]; nan rows = not written.
    Returns per tag the distances per feature (mean over the halvings) and the floor."""
    sd = robust_sd(real)
    where = {r: j for j, r in enumerate(rows)}
    acc = {tag: [] for tag in written}
    floor = []
    for a, b in halvings(len(real), splits, seed):
        ga = [r for r in a if r in where]
        if len(ga) < 3:
            continue
        floor.append(set_distance(real[ga], real[b], sd))
        for tag, tab in written.items():
            acc[tag].append(set_distance(tab[[where[r] for r in ga]], real[b], sd))
    with np.errstate(all="ignore"):
        out = {"floor": np.nanmean(np.array(floor), axis=0)}
        for tag in written:
            out[tag] = np.nanmean(np.array(acc[tag]), axis=0)
    return out


def summarise(dist: dict, generic: str, names=FEATURES, min_spread: float = MIN_SPREAD) -> dict:
    """Distances -> positions between generic (0) and the floor (1), per feature and overall."""
    g, fl = dist[generic], dist["floor"]
    usable = [f for f in range(len(names)) if np.isfinite(g[f]) and np.isfinite(fl[f]) and g[f] - fl[f] >= min_spread]
    out = {"features_used": [names[f] for f in usable], "floor": {names[f]: _r(fl[f]) for f in range(len(names))}, "models": {}}
    for tag, d in dist.items():
        if tag == "floor":
            continue
        # overall: all features pooled, so each counts by how far the generic hand is on it; no
        # feature is switched on or off by a threshold (that made the number jump between runs)
        ok = [f for f in range(len(names)) if np.isfinite(d[f]) and np.isfinite(g[f]) and np.isfinite(fl[f])]
        per = {names[f]: {"distance": _r(d[f]), "position": _r(position(g[f], fl[f], d[f], min_spread))} for f in range(len(names))}
        def pooled(fs):
            if not fs:
                return None, None
            D, G, F = float(np.mean(d[fs])), float(np.mean(g[fs])), float(np.mean(fl[fs]))
            return (_r((G - D) / (G - F)) if G - F >= min_spread else None), D

        overall, D = pooled(ok)
        visible, _ = pooled([f for f in ok if names[f] not in PEN_SPEED])
        if D is not None:
            per["_mean_distance"] = _r(D)
        out["models"][tag] = {"overall": overall, "visible": visible, "features": per}
    return out


def _r(v, n: int = 3):
    return None if v is None or not np.isfinite(v) else round(float(v), n)


# -------------------------------------------------------------------- glyphs
def resample_path(xy: np.ndarray, k: int = GLYPH_POINTS) -> np.ndarray:
    """k points evenly spaced along the drawn path (pen lifts count as path)."""
    xy = np.asarray(xy, dtype=float).reshape(-1, 2)
    if len(xy) == 1:
        return np.repeat(xy, k, axis=0)
    s = np.concatenate([[0.0], np.cumsum(np.hypot(*np.diff(xy, axis=0).T))])
    if s[-1] <= 1e-9:
        return np.repeat(xy[:1], k, axis=0)
    t = np.linspace(0.0, s[-1], k)
    return np.stack([np.interp(t, s, xy[:, 0]), np.interp(t, s, xy[:, 1])], axis=1)


def normalise_glyph(xy: np.ndarray, a: float, b: float, xh: float, k: int = GLYPH_POINTS) -> np.ndarray:
    """A cut glyph as k points: x around its own centre, y above the line's baseline
    (so ascenders, descenders and dots keep their place), in units of the hand's x-height."""
    g = resample_path(xy, k)
    y = g[:, 1] - (a * g[:, 0] + b)
    return np.stack([g[:, 0] - g[:, 0].mean(), y], axis=1) / max(xh, 1e-6)


def labels_from_attention(phi: np.ndarray, n_chars: int) -> np.ndarray:
    """phi (T, U): the window over the text at every point -> the character each point
    belongs to (monotone; -1 for points written while the window is past the text)."""
    idx = np.maximum.accumulate(np.asarray(phi).argmax(axis=1))
    return np.where(idx < n_chars, idx, -1)


def cut_points(points: np.ndarray, labels: np.ndarray, text: str) -> list[tuple[str, np.ndarray]]:
    out = []
    for u, c in enumerate(text):
        sel = np.flatnonzero(labels == u)
        if c != " " and len(sel) >= 3:
            out.append((c, points[sel, :2]))
    return out


def attention_labels(syn, pieces, batch: int = 16) -> list[np.ndarray]:
    """Teacher-forced pass of `syn` over each piece (xh-unit ink with text): one label per point."""
    import torch
    from hw import dataset

    order = sorted(range(len(pieces)), key=lambda i: len(pieces[i]))
    out = [None] * len(pieces)
    xh_model, mu, std = float(syn.meta["xh_model"]), syn.mu, syn.std
    syn.model.eval()
    for s in range(0, len(order), batch):
        ids = order[s:s + batch]
        seqs = [dataset.to_model(pieces[i], xh_model, mu, std) for i in ids]
        tokens, lens = syn.encode([pieces[i].text for i in ids])
        T = max(len(q) for q in seqs)
        pts = torch.zeros(len(ids), T, 3)
        for j, q in enumerate(seqs):
            pts[j, : len(q)] = torch.from_numpy(q)
        with torch.no_grad():
            _, phi = syn.model(pts, tokens, lens, return_attention=True)
        for j, i in enumerate(ids):
            n = len(syn.charset.normalize(pieces[i].text))
            out[i] = labels_from_attention(phi[j, : len(seqs[j])].numpy(), n)
    return out


def line_glyphs(syn, lines, xh: float) -> list[list[tuple[str, np.ndarray]]]:
    """Every line cut into normalised glyphs [(char, (k,2))], with `syn` as the aligner.
    Lines are cut into the pieces the trainer uses, so the aligner sees familiar lengths."""
    from hw import dataset, prep

    pieces, owner = [], []
    for n, line in enumerate(lines):
        probe = line.copy(kind="line", text=syn.charset.normalize(line.text))
        try:
            chunks = dataset.line_chunks(probe) or [probe]
        except Exception:
            chunks = [probe]
        for c in chunks:
            pieces.append(c.copy(text=syn.charset.normalize(c.text)))
            owner.append(n)
    labels = attention_labels(syn, pieces)
    out = [[] for _ in lines]
    for piece, lab, n in zip(pieces, labels, owner):
        a, b, _ = prep.baseline(piece.copy(kind="line"))
        pts = piece.points[: len(lab)]
        out[n] += [(c, normalise_glyph(xy, a, b, xh)) for c, xy in cut_points(pts, lab, piece.text)]
    return out


def templates(glyphs: list[tuple[str, np.ndarray]], min_n: int = MIN_GLYPHS) -> dict:
    """The typical glyph of every letter: the pointwise median of its glyphs."""
    by = {}
    for c, g in glyphs:
        by.setdefault(c, []).append(g)
    return {c: (np.median(np.stack(v), axis=0), len(v)) for c, v in by.items() if len(v) >= min_n}


def glyph_gap(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.mean(np.hypot(*(a - b).T)))


def template_distance(ta: dict, tb: dict) -> tuple[float, dict]:
    """Mean distance between the typical glyphs of the letters both sides have (x-heights),
    weighted by how often the letter occurs (capped), and the same per letter."""
    per, w = {}, {}
    for c in ta:
        if c in tb:
            per[c] = glyph_gap(ta[c][0], tb[c][0])
            w[c] = min(ta[c][1], tb[c][1], 10)
    if not per:
        return float("nan"), {}
    tot = sum(w.values())
    return float(sum(per[c] * w[c] for c in per) / tot), per


def identity(glyphs: list[tuple[str, np.ndarray]], tb: dict, top: int = 1) -> tuple[float, int]:
    """Share of glyphs whose own letter is among the `top` nearest templates (only letters that have a template)."""
    hit = n = 0
    chars = list(tb)
    if not chars:
        return float("nan"), 0
    bank = np.stack([tb[c][0] for c in chars])
    for c, g in glyphs:
        if c not in tb:
            continue
        d = np.mean(np.hypot(bank[:, :, 0] - g[:, 0], bank[:, :, 1] - g[:, 1]), axis=1)
        hit += c in [chars[i] for i in np.argsort(d)[:top]]
        n += 1
    return (hit / n if n else float("nan")), n


def glyph_scores(real: list, written: dict, rows: list[int], splits: int = 30, seed: int = 0) -> dict:
    """real[n]: glyphs of real line n; written[tag][j]: glyphs of the model's rewrite of real line
    rows[j].  Same halving design as feature_scores.  Returns per tag (and "floor") the mean
    template distance, the top-1 and top-3 identity rates and the per-letter distances."""
    where = {r: j for j, r in enumerate(rows)}
    acc = {tag: {"d": [], "id1": [], "id3": [], "per": {}} for tag in list(written) + ["floor"]}
    for a, b in halvings(len(real), splits, seed):
        ga = [r for r in a if r in where]
        if len(ga) < 3:
            continue
        tb = templates([g for r in b for g in real[r]])
        sides = {"floor": [g for r in ga for g in real[r]]}
        for tag, lines in written.items():
            sides[tag] = [g for r in ga for g in lines[where[r]]]
        for tag, gl in sides.items():
            d, per = template_distance(templates(gl), tb)
            acc[tag]["d"].append(d)
            acc[tag]["id1"].append(identity(gl, tb, 1)[0])
            acc[tag]["id3"].append(identity(gl, tb, 3)[0])
            for c, v in per.items():
                acc[tag]["per"].setdefault(c, []).append(v)
    out = {}
    with np.errstate(all="ignore"):
        for tag, v in acc.items():
            out[tag] = {"distance": float(np.nanmean(v["d"])) if v["d"] else float("nan"),
                        "identity_top1": float(np.nanmean(v["id1"])) if v["id1"] else float("nan"),
                        "identity_top3": float(np.nanmean(v["id3"])) if v["id3"] else float("nan"),
                        "per_letter": {c: float(np.mean(x)) for c, x in v["per"].items()}}
    return out


def letter_positions(gs: dict, generic: str, tag: str, min_spread: float = 0.03) -> dict:
    """Per letter: where the model's typical glyph sits between the generic one (0) and the person's own (1)."""
    out = {}
    for c, g in gs[generic]["per_letter"].items():
        fl, m = gs["floor"]["per_letter"].get(c), gs[tag]["per_letter"].get(c)
        if fl is not None and m is not None and g - fl >= min_spread:
            out[c] = round((g - m) / (g - fl), 2)
    return out


# ---------------------------------------------------------------- real lines
def find_writer(cache: str, key: str) -> str | None:
    """The cache folder of a writer given the key at the end of its name (the name itself may be private)."""
    hits = [os.path.basename(p) for p in glob.glob(os.path.join(cache, "*", "raw", "v1", "*")) + glob.glob(os.path.join(cache, "*", "writers", "*"))
            if os.path.basename(p).endswith(key)]
    return hits[0] if hits else None


def load_real(cache: str, base_dir: str, meta: dict, dataset_repo: str | None, writer_key: str | None):
    from hw import sources, train

    writer = None
    if dataset_repo:
        sources.use_dataset(dataset_repo)
        writer = find_writer(cache, writer_key or "")
        if writer is None:
            sys.exit("no folder of that writer in the cache")
    with open(os.path.join(base_dir, "stats.json")) as f:
        base_stats = json.load(f)
    kw = dict(writer=writer) if writer else {}
    inks, _ = train.load_corpus_inks(cache, base_stats, None, fetch=False, legacy=False, lines_only=True,
                                     calibration=meta.get("calibration", "letters"), line_size=meta.get("line_size", "blend"),
                                     train_all=True, **kw)
    return sorted([i for i in inks if i.kind == "line"], key=lambda i: i.id)


def choose_rows(real, n: int, part: str | None = None) -> list[int]:
    """Which real lines are rewritten: n of them, evenly spread.  part "first:K" keeps to the K
    earliest lines (what a run with --limit-lines K was trained on), "after:K" to all the others
    (lines such a model has never seen), in the order of dataset.few_shot_lines."""
    pool = list(range(len(real)))
    if part:
        kind, k = part.split(":")
        order = sorted(pool, key=lambda i: (str(real[i].meta.get("created_at") or ""), real[i].id))
        if kind not in ("first", "after"):
            raise ValueError(f"--rows {part}: first:K or after:K")
        pool = sorted(order[: int(k)] if kind == "first" else order[int(k):])
    if not pool:
        return []
    return sorted({pool[i] for i in np.linspace(0, len(pool) - 1, min(n, len(pool))).astype(int).tolist()})


def write_lines(syn, real, rows, bias: float, seed: int, bias_mode: str | None = None):
    """The model rewrites the chosen real lines; None where the text did not stay on one line."""
    from hw import page

    out = []
    for n, k in enumerate(rows):
        text = syn.charset.normalize(real[k].text)
        wide = float(np.ptp(real[k].points[:, 0])) * 1.6 + 20
        pg = page.write_page(syn, text, width=wide, bias=bias, seed=seed + n, bias_mode=bias_mode)
        out.append(pg.ink.copy(text=text, kind="line") if pg.lines == 1 else None)
    return out


def save_inks(path: str, inks):
    with open(path, "w", encoding="utf-8") as f:
        json.dump([None if i is None else {"text": i.text, "points": np.round(i.points, 3).tolist()} for i in inks], f, ensure_ascii=False)


def load_inks(path: str):
    from hw.ink import Ink

    with open(path, encoding="utf-8") as f:
        return [None if d is None else Ink(np.array(d["points"], dtype=np.float32), text=d["text"], kind="line") for d in json.load(f)]


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--dataset", default=None, help="the collection the writer's lines are in (default: the main writer's own)")
    ap.add_argument("--writer", default=None, help="the key at the end of the writer's folder name")
    ap.add_argument("--base-dir", default="artifacts/base", help="directory with the pretrained base's stats.json")
    ap.add_argument("--generic", required=True, help="tag=dir of the unadapted base (the 0 of the scale)")
    ap.add_argument("--model", action="append", default=[], help="tag=dir, repeatable")
    ap.add_argument("--aligner", default=None, help="model dir that cuts the ink into letters (default: the generic base)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--n", type=int, default=24, help="how many of the real lines are rewritten")
    ap.add_argument("--max-real", type=int, default=0, help="use only this many real lines, evenly spread (0 = all)")
    ap.add_argument("--rows", default=None, help="first:K = only the K earliest lines, after:K = only the later ones (held out for a K-line model)")
    ap.add_argument("--seeds", type=int, nargs="+", default=[11])
    ap.add_argument("--bias", type=float, default=0.4)
    ap.add_argument("--bias-mode", choices=("both", "spread"), default=None,
                    help="how the bias is applied when writing (default: as stored with each model)")
    ap.add_argument("--splits", type=int, default=200)
    ap.add_argument("--threads", type=int, default=1)
    ap.add_argument("--write-only", action="store_true", help="only write and store the lines of the listed models")
    ap.add_argument("--no-glyphs", action="store_true")
    args = ap.parse_args()

    import torch
    from hw.sampling import Synthesizer

    torch.set_num_threads(args.threads)
    os.makedirs(args.out, exist_ok=True)
    models = dict(m.split("=", 1) for m in [args.generic] + args.model)
    generic = args.generic.split("=", 1)[0]
    meta_of = Synthesizer.load(models[args.model[0].split("=", 1)[0]] if args.model else models[generic]).meta
    real = load_real(args.cache, args.base_dir, meta_of, args.dataset, args.writer)
    if args.max_real and len(real) > args.max_real:
        real = [real[k] for k in np.linspace(0, len(real) - 1, args.max_real).astype(int)]
    rows = choose_rows(real, args.n, args.rows)
    part = "" if not args.rows else "_" + args.rows.replace(":", "")
    print(f"real lines: {len(real)}, rewritten: {len(rows)}", flush=True)
    save_inks(os.path.join(args.out, f"real_rows_n{len(rows)}{part}.json"), [real[k] for k in rows])   # for scripts/blind_sheet.py --real

    written = {}
    for tag, path in models.items():
        for seed in args.seeds:
            name = f"{tag}@{seed}"
            store = os.path.join(args.out, f"written_{name}_b{args.bias}_n{len(rows)}{part}.json")
            if not os.path.exists(store):
                save_inks(store, write_lines(Synthesizer.load(path), real, rows, args.bias, seed, args.bias_mode))
                print("written:", name, flush=True)
            written[name] = load_inks(store)
    if args.write_only:
        return

    F = len(FEATURES)
    real_tab = feature_table(real)
    tabs = {name: np.array([np.full(F, np.nan) if i is None else feature_table([i])[0] for i in inks]) for name, inks in written.items()}
    gname = f"{generic}@{args.seeds[0]}"
    result = {"real_lines": len(real), "rewritten": len(rows), "rows": args.rows, "bias": args.bias,
              "bias_mode": args.bias_mode or "as stored", "generic": gname,
              "features": summarise(feature_scores(real_tab, tabs, rows, args.splits), gname),
              "medians": {"real": {f: _r(v) for f, v in zip(FEATURES, np.nanmedian(real_tab, axis=0))},
                          **{n: {f: _r(v) for f, v in zip(FEATURES, np.nanmedian(t, axis=0))} for n, t in tabs.items()}}}

    if not args.no_glyphs:
        aligner = Synthesizer.load(args.aligner or models[generic])
        xh_of = lambda tab: float(np.nanmedian(tab[:, 0]))
        rg = line_glyphs(aligner, real, xh_of(real_tab))
        print("real glyphs:", sum(len(g) for g in rg), flush=True)
        wg = {}
        for name, inks in written.items():
            have = [i for i in inks if i is not None]
            cut = iter(line_glyphs(aligner, have, xh_of(tabs[name])))
            wg[name] = [[] if i is None else next(cut) for i in inks]
        gs = glyph_scores(rg, wg, rows)
        fl, g0 = gs["floor"], gs[gname]
        result["glyphs"] = {"floor": {k: _r(fl[k]) for k in ("distance", "identity_top1", "identity_top3")}, "models": {}}
        for name in written:
            m = gs[name]
            result["glyphs"]["models"][name] = {
                "distance": _r(m["distance"]), "position": _r(position(g0["distance"], fl["distance"], m["distance"], 0.01)),
                "identity_top1": _r(m["identity_top1"]), "identity_top3": _r(m["identity_top3"]),
                "letters": letter_positions(gs, gname, name)}

    result["summary"] = {}
    for tag in models:                                  # mean and spread over the sampling seeds
        names = [f"{tag}@{s}" for s in args.seeds]
        ov = [result["features"]["models"][n]["overall"] for n in names]
        vs = [result["features"]["models"][n]["visible"] for n in names]
        gp = [result.get("glyphs", {"models": {}})["models"].get(n, {}).get("position") for n in names]
        stat = lambda v: (None, None) if any(x is None for x in v) else (_r(np.mean(v)), _r(np.std(v, ddof=1)) if len(v) > 1 else None)
        result["summary"][tag] = dict(zip(("visible", "visible_sd", "overall", "overall_sd", "glyphs", "glyphs_sd"),
                                          stat(vs) + stat(ov) + stat(gp)), seeds=len(names))
    with open(os.path.join(args.out, f"likeness{part}.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    nan = float("nan")
    num = lambda v: nan if v is None else v
    print(f"{'model':<22}{'visible':>8}{'overall':>8}{'glyphs':>8}")
    gl = result.get("glyphs", {"models": {}, "floor": {}})
    print(f"{'(real, other half)':<22}{1.0:>8.2f}{1.0:>8.2f}{1.0:>8.2f}")
    for name, m in result["features"]["models"].items():
        g = gl["models"].get(name, {})
        print(f"{name:<22}{num(m['visible']):>8.2f}{num(m['overall']):>8.2f}{num(g.get('position')):>8.2f}")
    print("0 = the generic base, 1 = as close as the person's own other half; comparable only for this hand, "
          "this base, these lines and this bias")
    print("features with a position of their own:", ", ".join(result["features"]["features_used"]))
    print("mean over the seeds (sd):", json.dumps(result["summary"]))


if __name__ == "__main__":
    main()
