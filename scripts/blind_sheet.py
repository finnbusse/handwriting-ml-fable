"""Blind judging of two models by eye: the same texts written by A and B, in hidden random order.

    python scripts/blind_sheet.py make --a <A> --b <B> [--real <real.json>] [--texts texts.txt] --out DIR [--seed 0]
    python scripts/blind_sheet.py tally DIR [--key FILE]

<A>, <B>: either a file of written lines (the "written_*.json" of scripts/likeness.py: a list of
{"text", "points"} or null) or, together with --texts (one text per line), a model directory that
writes every text itself.  --real: the person's own lines for the same rows, drawn on top in black.

`make` writes sheet_NN.png (per row: the real line if given, then the two versions marked 1 and 2;
which model is 1 changes from row to row) and votes.json to fill in into DIR, and the key next to
it as DIR.key.json (--key puts it elsewhere).  The key stays outside DIR so that the folder can be
handed to a judge as it is; whoever judges should not be the one who made the sheet, and nobody
opens the key before the votes are in.  The counting format, one entry per row:

    wrong_1, wrong_2   words with at least one wrong, missing or extra character (a number)
    dots_1, dots_2     missing or misplaced dots: i, j, umlauts, full stop, comma (a number)
    closer             which version looks more like the real line: 1, 2 or 0 (no difference)

`tally` joins votes and key: totals per model, in how many rows each model was the worse one, a
two-sided sign test on those rows, and the likeness votes.  Every later comparison should be
counted this way so that numbers from different sheets mean the same thing.
"""
import argparse
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # the repo root, for "hw"

FIELDS = ("wrong_1", "wrong_2", "dots_1", "dots_2", "closer")


def assign(n_rows: int, seed: int = 0) -> list[str]:
    """For every row which model is shown as version 1 ("a" or "b"), balanced and shuffled."""
    order = ["a", "b"] * (n_rows // 2) + ["a"] * (n_rows % 2)
    np.random.default_rng(seed).shuffle(order)
    return [str(o) for o in order]


def empty_votes(n_rows: int) -> list[dict]:
    return [{"row": r, **{f: None for f in FIELDS}} for r in range(n_rows)]


def sign_test(wins: int, losses: int) -> float:
    """Two-sided exact sign test: the chance of a split at least this uneven if both are equal."""
    n, k = wins + losses, min(wins, losses)
    if n == 0:
        return 1.0
    return min(1.0, 2.0 * sum(math.comb(n, i) for i in range(k + 1)) / 2 ** n)


def tally(votes: list[dict], first: list[str], partial: bool = False) -> dict:
    """votes as in votes.json, first[r] = the model shown as version 1 in row r."""
    out = {"rows": 0, "a": {"wrong": 0, "dots": 0, "closer": 0}, "b": {"wrong": 0, "dots": 0, "closer": 0},
           "closer_tie": 0, "worse_rows": {"a": 0, "b": 0, "tie": 0}}
    for v in votes:
        if any(v.get(f) is None for f in FIELDS[:4]):
            if partial:
                continue
            raise ValueError(f"row {v.get('row')} is not counted yet")
        one = first[v["row"]]
        two = "b" if one == "a" else "a"
        out["rows"] += 1
        bad = {one: v["wrong_1"] + v["dots_1"], two: v["wrong_2"] + v["dots_2"]}
        out[one]["wrong"] += v["wrong_1"]; out[two]["wrong"] += v["wrong_2"]
        out[one]["dots"] += v["dots_1"]; out[two]["dots"] += v["dots_2"]
        out["worse_rows"]["tie" if bad["a"] == bad["b"] else ("a" if bad["a"] > bad["b"] else "b")] += 1
        if v.get("closer") in (1, 2):
            out[one if v["closer"] == 1 else two]["closer"] += 1
        elif v.get("closer") == 0:
            out["closer_tie"] += 1
    out["p_clean"] = round(sign_test(out["worse_rows"]["a"], out["worse_rows"]["b"]), 4)
    out["p_likeness"] = round(sign_test(out["a"]["closer"], out["b"]["closer"]), 4)
    return out


def _draw(ax, ink, x0, y0, color):
    for s in ink.strokes():
        if len(s) == 1:
            ax.plot(s[:, 0] + x0, -(s[:, 1] + y0), ".", color=color, ms=2.2)
        else:
            ax.plot(s[:, 0] + x0, -(s[:, 1] + y0), "-", color=color, lw=1.2, solid_capstyle="round", solid_joinstyle="round")


def render(rows: list[dict], path: str, first_row: int = 0, row_height: float = 7.0):
    """rows: {"one": Ink|None, "two": Ink|None, "real": Ink|None} in x-height units."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    inks = [i for r in rows for i in (r.get("real"), r["one"], r["two"]) if i is not None]
    W = max([float(np.ptp(i.points[:, 0])) for i in inks] + [20.0]) * 1.1 + 12
    n = sum(2 + (r.get("real") is not None) for r in rows)
    fig = plt.figure(figsize=(W / 6.0, (row_height * n + 3 * len(rows)) / 6.0))
    ax = fig.add_axes([0, 0, 1, 1])
    y = 5.0
    for k, r in enumerate(rows):
        for label, ink, color in (("real", r.get("real"), "#111111"), ("1", r["one"], "#1b2a69"), ("2", r["two"], "#1b2a69")):
            if label == "real" and ink is None:
                continue
            ax.text(0.5, -(y - 2.5), f"{first_row + k}  {label}", fontsize=7, color="#888888")
            if ink is not None and len(ink):
                base = float(np.percentile(ink.points[:, 1], 80))
                _draw(ax, ink, 9 - float(ink.points[:, 0].min()), y - base, color)
            y += row_height
        ax.plot([1, W - 1], [-(y - 4.5), -(y - 4.5)], "-", color="#d9d5cc", lw=0.5)
        y += 3.0
    ax.set_xlim(0, W); ax.set_ylim(-(y - 2), 0); ax.set_aspect("equal"); ax.axis("off")
    fig.savefig(path, dpi=110, facecolor="#fbfaf7")
    plt.close(fig)


def key_path(out: str) -> str:
    """Where the key of the sheet folder `out` lives: next to the folder, never inside it."""
    return os.path.normpath(out) + ".key.json"


def make(a: list, b: list, real: list | None, out: str, seed: int = 0, per_sheet: int = 8, names: dict | None = None,
         key_file: str | None = None) -> dict:
    """a[r], b[r] (and real[r]): the inks of row r (None = not written).  Writes sheets and votes into
    `out` and the key to `key_file` (default: next to the folder)."""
    os.makedirs(out, exist_ok=True)
    key_file = key_file or key_path(out)
    if os.path.dirname(os.path.abspath(key_file)) == os.path.abspath(out):
        raise ValueError("the key must not lie inside the sheet folder")
    keep = [r for r in range(min(len(a), len(b))) if a[r] is not None and b[r] is not None]
    first = assign(len(keep), seed)
    rows = [{"one": (a if f == "a" else b)[r], "two": (b if f == "a" else a)[r], "real": real[r] if real else None}
            for r, f in zip(keep, first)]
    sheets = []
    for s in range(0, len(rows), per_sheet):
        name = f"sheet_{s // per_sheet + 1:02d}.png"
        render(rows[s:s + per_sheet], os.path.join(out, name), first_row=s)
        sheets.append(name)
    key = {"seed": seed, "first": first, "source_rows": keep, **(names or {})}
    with open(key_file, "w") as f:
        json.dump(key, f, indent=1)
    votes = os.path.join(out, "votes.json")
    if not os.path.exists(votes):
        with open(votes, "w") as f:
            json.dump(empty_votes(len(rows)), f, indent=1)
    return {"rows": len(rows), "sheets": sheets, "key": key_file}


def _load(spec: str, texts: list[str] | None, bias: float, seed: int):
    from likeness import load_inks

    if os.path.isfile(spec):
        return load_inks(spec)
    if texts is None:
        sys.exit("a model directory needs --texts")
    from hw import page
    from hw.sampling import Synthesizer

    syn = Synthesizer.load(spec)
    out = []
    for n, t in enumerate(texts):
        pg = page.write_page(syn, t, width=400.0, bias=bias, seed=seed + n)
        out.append(pg.ink.copy(text=syn.charset.normalize(t), kind="line"))
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    m = sub.add_parser("make")
    m.add_argument("--a", required=True); m.add_argument("--b", required=True)
    m.add_argument("--real", default=None); m.add_argument("--texts", default=None)
    m.add_argument("--out", required=True)
    m.add_argument("--key", default=None, help="where the key goes (default: next to the sheet folder, as <out>.key.json)")
    m.add_argument("--seed", type=int, default=0); m.add_argument("--bias", type=float, default=0.4)
    m.add_argument("--write-seed", type=int, default=11); m.add_argument("--per-sheet", type=int, default=8)
    t = sub.add_parser("tally")
    t.add_argument("dir"); t.add_argument("--partial", action="store_true", help="count only the rows filled in so far")
    t.add_argument("--key", default=None, help="the key written by make (default: <dir>.key.json)")
    args = ap.parse_args()
    if args.cmd == "make":
        texts = None
        if args.texts:
            with open(args.texts, encoding="utf-8") as f:
                texts = [line.strip() for line in f if line.strip()]
        a, b = _load(args.a, texts, args.bias, args.write_seed), _load(args.b, texts, args.bias, args.write_seed)
        real = _load(args.real, None, args.bias, 0) if args.real else None
        print(json.dumps(make(a, b, real, args.out, args.seed, args.per_sheet, {"a": args.a, "b": args.b}, args.key)))
    else:
        with open(os.path.join(args.dir, "votes.json")) as f:
            votes = json.load(f)
        with open(args.key or key_path(args.dir)) as f:
            key = json.load(f)
        res = tally(votes, key["first"], args.partial)
        res["a_is"], res["b_is"] = key.get("a"), key.get("b")
        print(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
