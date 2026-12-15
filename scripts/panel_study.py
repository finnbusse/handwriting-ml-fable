"""Study cells on the test panel: one shared base plus a small adapter per
writer, measured on writers the base never saw (docs/SPEC.md 3.4).

A cell is one writer of the panel, one base, one method, one N (lines of the
writer's pool trained on) and one seed:

    {"name": "b12-base-lora8-n20-s0", "writer": "b12", "base": "artifacts/base",
     "method": "lora", "rank": 8, "pool": 20, "seed": 0, "train_args": ["--lr", "2e-3"]}

  base     a local model directory, or "hf:<path>" for a folder of the
           private model repo (e.g. "hf:experiments/mix1/best"), downloaded
           with the token from HF_TOKEN / HUGGINGFACE_ACCESS_TOKEN
  method   none (no training: the base as it is), full, lora (rank), bias
  lr       optional: --lr lr --lr-final lr/10 (and "-lr<lr>" in the name)
  tag      optional: a name for a variant of the same writer, base, method
           and N (e.g. its train_args), appended to the cell's name
  eval_variants
           optional {name: [scripts/evaluate.py options]}: the model is
           evaluated once more per entry (only --bias and --bias-mode), and
           the numbers go into the row under "variants" (no sheets)
  tune     optional K: a tuning cell.  It trains with --tune K (the last K
           pool lines are held out instead of the panel's test lines) and
           reports only the likelihood of those K lines: for choosing the
           learning rate and the budget without ever looking at the test lines

For every cell, one after another:

  1. train (unless none): hw.train --init <base> --writer <w> --panel <panel>
     --pool N --seed s plus the method's options and train_args;
  2. evaluate with scripts/evaluate.py --panel --pool N (the panel's 30
     held-out lines, prepared fitted on the first N pool lines;
     --no-real-sheet);
  3. score the held-out likelihood of those 30 lines under the cell's model
     twice (hw.train.score_held_out, default calibration and line size, the
     full alphabet): "heldout" with ONE preparation per writer and N (fitted
     on the first N pool lines, as the training was), which compares methods
     and bases within one writer and N; and "heldout_fixed" with ONE
     preparation per writer (fitted on all 100 pool lines, never a held-out
     line), the same points for every N, method and base.  Only the fixed one
     compares across N: BRUSH has no timestamps, so the resampling step is
     fitted on the lines, and the per-N fit alone moved an untrained model's
     score by up to 1.4 nats per point between N = 20 and 100.

Output per cell, <root>/<study>/<cell>/: metrics.json (the result row, with
the evaluation's metrics nested), history.json (the training's), adapter.pt
(adapter cells; the merged model only with --keep-models, in model/), and
sheets/ (generated ink of the evaluation's own German texts only).  The
working folder <root>/<study>/_work/<cell>/ (the run, the evaluation, logs)
is deleted after the cell.  Nothing of BRUSH (ink, texts, pictures of the
writers' lines) is written into a cell folder: only these files, checked
before an upload.  <root>/<study>/rows.jsonl collects the rows.  A cell whose
folder already has metrics.json is skipped, so a run that was stopped
continues where it was; with --upload a cell counts as done only once its
metrics.json is in the model repo under experiments/<study>/<cell>/ (a cell
finished here whose upload failed is uploaded on the next run).  Options that
would choose the kept epoch on the test lines (--patience, --max-minutes) are
refused in train_args: a cell always uses its whole budget.

    python scripts/panel_study.py summary --rows <root>/<study>/rows.jsonl

prints every row with its difference to the 'none' cell of the same writer
and base (heldout per N, heldout_fixed across N).

    python scripts/panel_study.py plan --study s1 --bases base=artifacts/base mix=hf:experiments/mix1/best \\
        --methods none full lora8 bias --pool 20 50 100 --shards 66 --out cells.json \\
        --train-args "--epochs 20" --method-args "lora=--lr 2e-3 --lr-final 2e-4"
    python scripts/panel_study.py run --cells cells.json --shard 0 --brush-cache DIR --cache DIR [--upload]
"""
from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import math
import os
import shlex
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from hw import brush, panel  # noqa: E402

METHODS = ("none", "full", "lora", "bias")
DEFAULT_PANEL = os.path.join("data", "panels", "brush12.json")
# What goes into a cell folder (and so into the model repo): numbers, the adapter, generated ink only.
SHEETS = ("common", "rare", "umlauts", "prose")
ALLOWED = {"metrics.json", "history.json", "adapter.pt"} | {f"sheets/{s}.png" for s in SHEETS} \
    | {"model/model.pt", "model/meta.json", "model/adapter.pt"}
# hw.train options a cell sets itself, or that would pick the kept epoch by the test lines (best/ is chosen by
# the held-out score when a run stops early: test-set early stopping)
SET_BY_CELL = ("--out", "--init", "--writer", "--panel", "--pool", "--seed", "--tune", "--brush-cache", "--cache",
               "--base", "--resume-from", "--held-out-ids", "--limit-ids", "--limit-lines")
CHOOSES_ON_TEST = ("--patience", "--max-minutes")
# what an evaluation variant may change: how the model is sampled, nothing about the lines it is compared with
EVAL_VARIANT_OPTIONS = ("--bias", "--bias-mode", "--dot-length")
# the evaluation's numbers a row carries (and an evaluation variant)
EVAL_KEYS = ("first_try", "first_try_common", "first_try_rare", "first_try_prose", "drift", "word_shift", "dots",
             "dots_capital_umlauts", "final_stop", "delivered_faulty", "delivered_missing_dots", "attempts",
             "stroke_height_ratio", "ink_per_letter_ratio", "same_text_spread",
             "skipped", "unfinished", "points_fault", "clean_stop", "tail_points", "points_per_letter",
             "points_per_letter_ratio", "height_ratio")
# Cost model for planning shards (minutes; measured on 2 threads of the development machine, docs/SPEC.md 3.4)
EPOCH_960_MIN = 4.4          # one epoch of 960 items of a BRUSH writer, adapter or full
EVAL_SEED_MIN = 1.2          # scripts/evaluate.py per seed (1.0-1.3 measured)
CELL_FIXED_MIN = 0.5         # preparation, loading, held-out score
JOB_MINUTES = 300            # what a shard may take in one job of .github/workflows/panel.yml (330 with setup)


# ------------------------------------------------------------------ cells
def method_args(cell: dict) -> list[str]:
    m = cell["method"]
    out = []
    if m == "lora":
        out = ["--adapter", "lora", "--lora-rank", str(int(cell.get("rank", 8)))]
    elif m == "bias":
        out = ["--adapter", "bias"]
    if cell.get("lr") is not None:
        lr = float(cell["lr"])
        out += ["--lr", f"{lr:g}", "--lr-final", f"{lr / 10:g}"]
    return out


def base_tag(base: str) -> str:
    """A short name for a base in cell names: the folder's name, or for a
    model folder named best/last the one above it."""
    path = base[3:] if base.startswith("hf:") else base
    parts = [p for p in path.replace("\\", "/").split("/") if p]
    tag = parts[-1] if parts else "base"
    if tag in ("best", "last") and len(parts) > 1:
        tag = parts[-2]
    return "".join(c if c.isalnum() or c in "-_" else "-" for c in tag)


def cell_name(cell: dict) -> str:
    m = cell["method"] + (str(int(cell.get("rank", 8))) if cell["method"] == "lora" else "")
    if cell.get("lr") is not None:
        m += f"-lr{float(cell['lr']):g}"
    name = f"{cell['writer']}-{cell.get('base_tag') or base_tag(cell['base'])}-{m}-n{cell['pool']}-s{cell.get('seed', 0)}"
    return name + (f"-t{int(cell['tune'])}" if cell.get("tune") else "") + (f"-{cell['tag']}" if cell.get("tag") else "")


def check_cell(cell: dict, panel_path: str) -> dict:
    """The cell with its defaults filled in; raises ValueError for a bad one."""
    c = dict(cell)
    for k in ("writer", "base", "method", "pool"):
        if k not in c:
            raise ValueError(f"cell {cell}: needs {k}")
    if c["method"] not in METHODS:
        raise ValueError(f"cell {cell}: method is one of {', '.join(METHODS)}")
    c.setdefault("seed", 0)
    c.setdefault("train_args", [])
    if isinstance(c["train_args"], str):
        c["train_args"] = shlex.split(c["train_args"])
    if c["method"] == "lora":
        c.setdefault("rank", 8)
    opts = {a.split("=", 1)[0] for a in c["train_args"] if a.startswith("--")}
    if opts & set(SET_BY_CELL):
        raise ValueError(f"cell {cell}: {', '.join(sorted(opts & set(SET_BY_CELL)))} are set by the cell itself")
    if opts & set(CHOOSES_ON_TEST):
        raise ValueError(f"cell {cell}: {', '.join(sorted(opts & set(CHOOSES_ON_TEST)))} would keep the epoch "
                         "that scores best on the test lines; a cell uses its whole budget")
    if c.get("lr") is not None and opts & {"--lr", "--lr-final"}:
        raise ValueError(f"cell {cell}: give the learning rate either as lr or in train_args")
    if c.get("tune") and c["method"] == "none":
        raise ValueError(f"cell {cell}: a tuning cell trains (method none has nothing to tune)")
    if c.get("tag") is not None and not (isinstance(c["tag"], str) and c["tag"]
                                         and all(ch.isalnum() or ch in "-_." for ch in c["tag"])):
        raise ValueError(f"cell {cell}: tag is a name of letters, digits, '-', '_' or '.'")
    variants = c.get("eval_variants") or {}
    if not isinstance(variants, dict):
        raise ValueError(f"cell {cell}: eval_variants is {{name: [evaluate.py options]}}")
    for vname, vargs in variants.items():
        if not (vname and all(ch.isalnum() or ch in "-_" for ch in vname)):
            raise ValueError(f"cell {cell}: eval variant name {vname!r}: letters, digits, '-' or '_'")
        if isinstance(vargs, str):
            variants[vname] = vargs = shlex.split(vargs)
        opts = [a.split("=", 1)[0] for a in vargs if a.startswith("--")]
        if not opts or set(opts) - set(EVAL_VARIANT_OPTIONS):
            raise ValueError(f"cell {cell}: eval variant {vname}: only {', '.join(EVAL_VARIANT_OPTIONS)} "
                             f"(how the model is sampled), not {vargs}")
    if variants:
        c["eval_variants"] = variants
    if c.get("tune") and variants:
        raise ValueError(f"cell {cell}: a tuning cell is not evaluated, it has no eval_variants")
    panel.lines(panel_path, c["writer"], int(c["pool"]), int(c.get("tune") or 0))   # on the panel, N fits its pool
    c.setdefault("name", cell_name(c))
    return c


def cell_cost(cell: dict, seeds: int = 1) -> float:
    """Estimated minutes of a cell (EPOCH_960_MIN etc.), for balancing shards."""
    minutes = CELL_FIXED_MIN + (0 if cell.get("tune") else EVAL_SEED_MIN * seeds * (1 + len(cell.get("eval_variants") or {})))
    if cell["method"] != "none":
        args = cell.get("train_args") or []
        get = lambda opt, default: float(args[args.index(opt) + 1]) if opt in args else default
        minutes += get("--epochs", 20) * get("--epoch-items", 960) / 960 * EPOCH_960_MIN
    return minutes


def shard(cells: list[dict], n: int, seeds: int = 1) -> list[list[str]]:
    """Cells into n shards of about equal estimated cost (longest first, each
    into the shard with the least so far)."""
    loads = [[0.0, k, []] for k in range(n)]
    for c in sorted(cells, key=lambda c: (-cell_cost(c, seeds), c["name"])):
        s = min(loads, key=lambda l: (l[0], l[1]))
        s[0] += cell_cost(c, seeds)
        s[2].append(c["name"])
    return [l[2] for l in loads]


def read_cells(spec: str) -> dict:
    """A plan file, a plan or cell list given as JSON text, or a file with a list."""
    text = spec if spec.lstrip()[:1] in "[{" else open(spec, encoding="utf-8").read()
    data = json.loads(text)
    return {"cells": data} if isinstance(data, list) else data


# ------------------------------------------------------------------ plan
def plan(argv):
    ap = argparse.ArgumentParser(prog="panel_study.py plan", description="write the cells of a grid")
    ap.add_argument("--study", required=True)
    ap.add_argument("--panel", default=DEFAULT_PANEL)
    ap.add_argument("--writers", nargs="+", default=["panel"], help="writer names, or 'panel' for all of the panel")
    ap.add_argument("--bases", nargs="+", required=True, metavar="TAG=PATH",
                    help="the bases: a tag for cell names and a local folder or hf:<path in the model repo>")
    ap.add_argument("--methods", nargs="+", default=["none", "full", "lora8", "bias"],
                    help="none, full, bias, lora<rank> (e.g. lora8); '@<lr>' sets the learning rate (--lr, and "
                         "--lr-final a tenth of it), e.g. full@2e-4 lora8@2e-3")
    ap.add_argument("--pool", nargs="+", type=int, default=[20, 50, 100])
    ap.add_argument("--seeds", nargs="+", type=int, default=[0])
    ap.add_argument("--train-args", default="", help="hw.train options for every trained cell")
    ap.add_argument("--method-args", nargs="*", default=[], metavar="METHOD=ARGS",
                    help="extra hw.train options per method, e.g. 'lora=--lr 2e-3 --lr-final 2e-4'")
    ap.add_argument("--lines-budget", type=float, default=None, metavar="K",
                    help="the training budget in items per pool line: every trained cell gets --epochs "
                         "--budget-epochs and --epoch-items K*N/epochs (e.g. 36: N=20 -> 6 x 120 items), so that "
                         "every N sees each of its lines about equally often")
    ap.add_argument("--budget-epochs", type=int, default=6, help="epochs of a --lines-budget")
    ap.add_argument("--tune", type=int, default=0, metavar="K",
                    help="tuning cells: hold out the last K pool lines instead of the test lines (hw.train --tune); "
                         "no evaluation, no test score")
    ap.add_argument("--variant", nargs="+", default=None, metavar="TAG=ARGS",
                    help="cells of every trained method once per variant: TAG goes into the cell's name (empty: no "
                         "tag), ARGS are extra hw.train options, e.g. '=' 'space=--resample space'.  An untrained "
                         "cell (none) is made once, with the untagged variant")
    ap.add_argument("--eval-variant", nargs="+", default=[], metavar="NAME=ARGS",
                    help="evaluate every cell once more per entry with these scripts/evaluate.py options (only "
                         "--bias, --bias-mode), e.g. 'spread=--bias-mode spread'; reported under the row's variants")
    ap.add_argument("--eval-seeds", type=int, default=2, help="for the cost estimate only (run --seeds)")
    ap.add_argument("--shards", type=int, default=1)
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    writers = panel.writers(a.panel) if a.writers == ["panel"] else a.writers
    bases = []
    for b in a.bases:
        if "=" not in b:
            ap.error(f"--bases: {b!r} is not TAG=PATH")
        bases.append(tuple(b.split("=", 1)))
    extra = {}
    for m in a.method_args:
        if "=" not in m:
            ap.error(f"--method-args: {m!r} is not METHOD=ARGS")
        k, v = m.split("=", 1)
        extra[k] = shlex.split(v)
    if a.shards < 1:
        ap.error("--shards must be at least 1")
    variants = []
    for v in a.variant or ["="]:
        if "=" not in v:
            ap.error(f"--variant: {v!r} is not TAG=ARGS")
        tag, args = v.split("=", 1)
        variants.append((tag, shlex.split(args)))
    if len({t for t, _ in variants}) != len(variants):
        ap.error("--variant: two variants have the same tag")
    if not any(t == "" for t, _ in variants) and any(m.partition("@")[0] == "none" for m in a.methods):
        ap.error("--variant: method none needs the untagged variant ('=')")
    eval_variants = {}
    for v in a.eval_variant:
        if "=" not in v:
            ap.error(f"--eval-variant: {v!r} is not NAME=ARGS")
        name, args = v.split("=", 1)
        eval_variants[name] = shlex.split(args)
    if a.lines_budget is not None:
        given = {t.split("=", 1)[0] for t in shlex.split(a.train_args) + sum(extra.values(), [])}
        if given & {"--epochs", "--epoch-items"}:
            ap.error("--lines-budget sets --epochs and --epoch-items; leave them out of --train-args/--method-args")
        if a.lines_budget <= 0 or a.budget_epochs < 1:
            ap.error("--lines-budget and --budget-epochs must be positive")
    cells = []
    for w in writers:
        for tag, path in bases:
            for token in a.methods:
                m, _, lr = token.partition("@")
                method, rank = ("lora", int(m[4:] or 8)) if m.startswith("lora") else (m, None)
                if method not in METHODS or (lr and method == "none"):
                    ap.error(f"--methods: unknown {token!r}")
                if method == "none" and a.tune:
                    continue                               # a tuning cell trains
                for n, (vtag, vargs) in itertools.product(a.pool, variants):
                    if method == "none" and vtag:
                        continue                           # a variant of the training: none has one cell
                    for s in a.seeds:
                        if method == "none" and s != a.seeds[0]:
                            continue                       # an untrained base gives the same model for every seed
                        budget = []
                        if a.lines_budget is not None and method != "none":
                            budget = ["--epochs", str(a.budget_epochs), "--epoch-items",
                                      str(max(12, round(a.lines_budget * n / a.budget_epochs)))]
                        c = {"writer": w, "base": path, "base_tag": tag, "method": method, "pool": n, "seed": s,
                             "train_args": [] if method == "none" else
                             shlex.split(a.train_args) + budget + extra.get(m, extra.get(method, [])) + vargs}
                        if vtag:
                            c["tag"] = vtag
                        if eval_variants and not a.tune:
                            c["eval_variants"] = {k: list(v) for k, v in eval_variants.items()}
                        if rank:
                            c["rank"] = rank
                        if lr:
                            c["lr"] = float(lr)
                        if a.tune:
                            c["tune"] = a.tune
                        try:
                            cells.append(check_cell(c, a.panel))
                        except ValueError as e:
                            ap.error(str(e))
    names = [c["name"] for c in cells]
    if len(set(names)) != len(names):
        ap.error("two cells have the same name (give the bases different tags)")
    shards = shard(cells, a.shards, a.eval_seeds)
    cost = {c["name"]: cell_cost(c, a.eval_seeds) for c in cells}
    out = {"study": a.study, "panel": a.panel, "cells": cells, "shards": shards,
           "shard_minutes": [round(sum(cost[n] for n in s), 1) for s in shards],
           "cost_model": {"epoch_960_min": EPOCH_960_MIN, "eval_seed_min": EVAL_SEED_MIN,
                          "cell_fixed_min": CELL_FIXED_MIN, "eval_seeds": a.eval_seeds,
                          "note": "2 threads of the development machine (docs/SPEC.md 3.4); a runner was not "
                                  "measured"}}
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1)
    print(f"{len(cells)} cells, {len(shards)} shards, estimated minutes per shard: {out['shard_minutes']}, "
          f"total {sum(cost.values()) / 60:.1f} hours")
    if max(out["shard_minutes"]) > JOB_MINUTES:
        # a shard that runs out of time is not lost (finished cells are skipped when it runs again), but
        # every cut costs the cell that was running
        print(f"note: shards over {JOB_MINUTES} minutes do not fit one job of the workflow (330 minutes with setup); "
              f"about {math.ceil(sum(cost.values()) / JOB_MINUTES)} shards would", flush=True)


# ------------------------------------------------------------------ run
def hf_api():
    from huggingface_hub import HfApi

    token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")
    if not token:
        sys.exit("HF_TOKEN (or HUGGINGFACE_ACCESS_TOKEN) is needed for hf: bases and --upload")
    return HfApi(token=token)


def model_repo(api, given: str | None) -> str:
    return given or f"{api.whoami()['name']}/handwriting-fable-model"


def resolve_base(base: str, store: str, repo_of) -> str:
    """A local folder as it is; hf:<path> downloaded once into `store`."""
    if not base.startswith("hf:"):
        if not os.path.exists(os.path.join(base, "model.pt")):
            raise ValueError(f"base {base}: no model.pt")
        return base
    from huggingface_hub import snapshot_download

    path = base[3:].strip("/")
    api, repo = repo_of()
    local = os.path.join(store, hashlib.sha256(f"{repo}/{path}".encode()).hexdigest()[:12])
    if not os.path.exists(os.path.join(local, path, "model.pt")):
        snapshot_download(repo_id=repo, repo_type="model", allow_patterns=[f"{path}/*"], local_dir=local,
                          token=api.token)
    if not os.path.exists(os.path.join(local, path, "model.pt")):
        raise ValueError(f"base {base}: the model repo has no {path}/model.pt")
    return os.path.join(local, path)


def score_one(model_dir: str, writer: str, fit: list[str], held: list[str], a, base_stats: dict) -> dict:
    """The held-out likelihood of `held` under one model, prepared fitted on
    `fit` (default calibration and line size, the full alphabet for every
    model: the base's is extended as a training run extends it)."""
    from hw import train
    from hw.charset import DEFAULT_CHARSET, Charset

    resample = "time"
    if os.path.exists(os.path.join(model_dir, "meta.json")):
        with open(os.path.join(model_dir, "meta.json"), encoding="utf-8") as f:
            resample = json.load(f).get("resample", "time")
    # a model trained on lines resampled along the path (hw.train --resample space) is scored on lines prepared
    # that way: its likelihood is then over other points and does not compare with that of the other models
    rs = {} if resample == "time" else {"resample": resample}
    inks, report = train.load_corpus_inks(a.cache, base_stats, None, fetch=False, writer=writer,
                                          legacy=False, lines_only=True, calibration="letters", line_size="blend",
                                          limit_ids=fit, held_out_ids=held, brush_cache=a.brush_cache, **rs)
    charset = Charset(DEFAULT_CHARSET)
    model, meta = train.build_model(model_dir, charset)
    out = train.score_held_out(model, inks, report, set(held), charset, meta["mu"], meta["std"])
    out.update(fit_xh_model=report["xh_model"], fit_step_xh=report["step_xh"], fit_lines=len(fit))
    return out


def held_out_score(model_dir: str, cell: dict, a, base_stats: dict) -> dict:
    """The held-out likelihood of the cell's writer under the cell's model,
    with two preparations of the same 30 held-out lines:

      * per N (the result itself): fitted on the first N pool lines, the
        training's own preparation; compares methods and bases within one
        writer and N;
      * "fixed": fitted on the whole pool (never a held-out line), the same
        for every N; compares across N.  Without timestamps the resampling
        step of a BRUSH writer is fitted on the lines, so the per-N fit alone
        moves the points of the held-out lines (an untrained base: up to 1.4
        nats per point between N = 20 and 100).

    A tuning cell (tune K) is scored on the last K pool lines with the
    training's preparation only: it never looks at the test lines."""
    tune = int(cell.get("tune") or 0)
    pool, held = panel.lines(a.panel, cell["writer"], int(cell["pool"]), tune)
    out = score_one(model_dir, cell["writer"], pool, held, a, base_stats)
    if not tune:
        out["fixed"] = score_one(model_dir, cell["writer"], panel.scoring_fit(a.panel, cell["writer"]), held, a,
                                 base_stats)
    return out


def check_upload(folder: str):
    """Every file of a cell folder must be one of ALLOWED (numbers, the
    adapter, generated ink): BRUSH material may never leave the machine."""
    bad = []
    for d, _, files in os.walk(folder):
        for f in files:
            rel = os.path.relpath(os.path.join(d, f), folder).replace(os.sep, "/")
            if rel not in ALLOWED:
                bad.append(rel)
    if bad:
        raise RuntimeError(f"{folder}: refusing to upload files not on the list: {bad}")


def summary_row(cell, study, a, score, metrics, history, meta, cell_dir, minutes) -> dict:
    keys = EVAL_KEYS
    last = history[-1] if history else {}
    adapter = (meta or {}).get("adapter")
    fixed = score.get("fixed") or {}
    row = {"name": cell["name"], "study": study, "writer": cell["writer"],
           "style": panel.entry(a.panel, cell["writer"]).get("style"), "base": cell["base"],
           "base_tag": cell.get("base_tag") or base_tag(cell["base"]), "method": cell["method"],
           "rank": cell.get("rank"), "lr": cell.get("lr"), "tune": cell.get("tune") or 0,
           "pool": int(cell["pool"]), "seed": cell["seed"], "train_args": cell["train_args"],
           **({"tag": cell["tag"]} if cell.get("tag") else {}),
           # a tuning cell is scored on the last pool lines (tune_*), never on the test lines
           "heldout_nll": None if cell.get("tune") else score["nll"],
           "heldout_nll_spread": None if cell.get("tune") else score["nll_spread"],
           "heldout_spread": None if cell.get("tune") else score["spread"],
           "heldout_fixed_nll": fixed.get("nll"), "heldout_fixed_nll_spread": fixed.get("nll_spread"),
           "tune_nll": score["nll"] if cell.get("tune") else None,
           "tune_nll_spread": score["nll_spread"] if cell.get("tune") else None,
           "heldout": score,
           **{k: metrics.get(k) for k in keys}, "style_diff": metrics.get("style"),
           "style_sd": metrics.get("style_sd"),
           "xh_model_from": metrics.get("xh_model_from", "model") if metrics else None,
           "epochs": last.get("epoch"), "best_epoch": (meta or {}).get("epoch"),
           "val_real_last": last.get("val_real"), "grad_norm_last": last.get("grad_norm"),
           "clipped_last": last.get("clipped"), "real_items_last": last.get("real_items"),
           "adapter_params": adapter.get("params") if adapter else None,
           "adapter_bytes_float32": adapter.get("bytes_float32") if adapter else None,
           "adapter_file_bytes": (os.path.getsize(os.path.join(cell_dir, "adapter.pt"))
                                  if os.path.exists(os.path.join(cell_dir, "adapter.pt")) else None),
           "minutes": minutes, "seeds": a.seeds, "threads": a.threads}
    try:
        row["code"] = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True,
                                     check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        row["code"] = None
    return row


def upload_cell(cell_dir: str, study: str, name: str, repo_of):
    check_upload(cell_dir)
    api, repo = repo_of()
    api.upload_folder(folder_path=cell_dir, repo_id=repo, repo_type="model", path_in_repo=f"experiments/{study}/{name}",
                      commit_message=f"Panel-Studie {study}: {name}", delete_patterns=["*"])
    print(f"{name}: stored in the model repo under experiments/{study}/{name}", flush=True)


def run_cell(cell, study, a, base_stats, repo_of, remote) -> dict | None:
    name = cell["name"]
    cell_dir = os.path.join(a.root, study, name)
    work = os.path.join(a.root, study, "_work", name)
    if remote is not None and f"experiments/{study}/{name}/metrics.json" in remote:
        print(f"{name}: already in the model repo, skipped", flush=True)
        return None
    if os.path.exists(os.path.join(cell_dir, "metrics.json")):
        if remote is None:
            print(f"{name}: already done here, skipped", flush=True)
        else:                                   # finished here, but its upload failed: only the upload is left
            upload_cell(cell_dir, study, name, repo_of)
        return None
    shutil.rmtree(work, ignore_errors=True)
    shutil.rmtree(cell_dir, ignore_errors=True)
    os.makedirs(work)
    env = dict(os.environ, PYTHONPATH=ROOT)
    tune = int(cell.get("tune") or 0)
    data = ["--cache", a.cache, "--base", a.base, "--brush-cache", a.brush_cache, "--writer", cell["writer"],
            "--panel", a.panel, "--pool", str(cell["pool"])] + (["--no-fetch"] if a.no_fetch else [])
    t0 = time.time()
    base_dir = resolve_base(cell["base"], os.path.join(a.root, "_bases"), repo_of)
    with open(os.path.join(base_dir, "meta.json"), encoding="utf-8") as f:
        if cell["writer"] in panel.writers_seen(json.load(f)):
            # a base that trained on the writer (e.g. a mix built with --allow-panel-writers) knows that writer's lines
            raise ValueError(f"base {cell['base']} has trained on {cell['writer']}: not a test of an unseen writer")
    history, meta = [], None
    if cell["method"] == "none":
        model_dir = base_dir
    else:
        run = os.path.join(work, "run")
        argv = [sys.executable, "-m", "hw.train", "--out", run, "--init", base_dir, "--seed", str(cell["seed"]),
                "--sample-every", "0", "--threads", str(a.threads)] + data + (["--tune", str(tune)] if tune else []) \
            + method_args(cell) + cell["train_args"]
        with open(os.path.join(work, "train.log"), "w") as log:
            subprocess.run(argv, check=True, env=env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
        model_dir = os.path.join(run, "best")
        with open(os.path.join(run, "history.json"), encoding="utf-8") as f:
            history = json.load(f)
        with open(os.path.join(model_dir, "meta.json"), encoding="utf-8") as f:
            meta = json.load(f)
        if meta.get("epoch") != history[-1]["epoch"]:
            # best/ would be an epoch chosen by its score on the held-out (test) lines
            raise RuntimeError(f"the kept model is epoch {meta.get('epoch')}, not the last ({history[-1]['epoch']})")
    t1 = time.time()
    metrics = {}
    if not tune:                                # a tuning cell never looks at the test lines
        with open(os.path.join(work, "eval.log"), "w") as log:
            subprocess.run([sys.executable, "scripts/evaluate.py", model_dir, "--out", os.path.join(work, "eval"),
                            "--seeds", str(a.seeds), "--threads", str(a.threads), "--no-real-sheet"] + data,
                           check=True, env=env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
        with open(os.path.join(work, "eval", "metrics.json"), encoding="utf-8") as f:
            metrics = json.load(f)
    variants = {}
    for vname, vargs in (cell.get("eval_variants") or {}).items():
        vout = os.path.join(work, f"eval-{vname}")             # in the working folder: its sheets never leave it
        with open(os.path.join(work, f"eval-{vname}.log"), "w") as log:
            subprocess.run([sys.executable, "scripts/evaluate.py", model_dir, "--out", vout, "--seeds", str(a.seeds),
                            "--threads", str(a.threads), "--no-real-sheet"] + data + list(vargs),
                           check=True, env=env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)
        with open(os.path.join(vout, "metrics.json"), encoding="utf-8") as f:
            vm = json.load(f)
        variants[vname] = dict({k: vm.get(k) for k in ("bias", "bias_mode") + EVAL_KEYS},
                               args=list(vargs), style_diff=vm.get("style"))
    t2 = time.time()
    score = held_out_score(model_dir, cell, a, base_stats)
    t3 = time.time()

    os.makedirs(os.path.join(cell_dir, "sheets"))
    for s in SHEETS:
        src = os.path.join(work, "eval", f"{s}.png")
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(cell_dir, "sheets", f"{s}.png"))
    with open(os.path.join(cell_dir, "history.json"), "w", encoding="utf-8") as f:
        json.dump(history, f, indent=1)
    if cell["method"] != "none":
        if os.path.exists(os.path.join(model_dir, "adapter.pt")):
            shutil.copyfile(os.path.join(model_dir, "adapter.pt"), os.path.join(cell_dir, "adapter.pt"))
        if a.keep_models:
            os.makedirs(os.path.join(cell_dir, "model"))
            for f in ("model.pt", "meta.json", "adapter.pt"):
                if os.path.exists(os.path.join(model_dir, f)):
                    shutil.copyfile(os.path.join(model_dir, f), os.path.join(cell_dir, "model", f))
    minutes = {"train": round((t1 - t0) / 60, 2), "evaluate": round((t2 - t1) / 60, 2),
               "heldout": round((t3 - t2) / 60, 2), "total": round((t3 - t0) / 60, 2)}
    row = summary_row(cell, study, a, score, metrics, history, meta, cell_dir, minutes)
    if variants:
        row["variants"] = variants
    metrics.pop("model", None)                  # a local path
    check_upload(cell_dir)
    # the local record first: a cell whose upload fails is uploaded on the next run (see above)
    with open(os.path.join(a.root, study, "rows.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")
    with open(os.path.join(cell_dir, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(dict(row, evaluate=metrics), f, indent=1, ensure_ascii=False)
    shutil.rmtree(work, ignore_errors=True)
    if a.upload:
        upload_cell(cell_dir, study, name, repo_of)
    return row


def short(row: dict) -> str:
    f = lambda v, p=3: "-" if v is None else f"{v:.{p}f}"
    if row.get("tune"):
        return (f"{row['name']}: tune_nll {f(row['tune_nll'], 4)} (spread {f(row['tune_nll_spread'], 4)}) | "
                f"grad {f(row['grad_norm_last'], 2)} clipped {f(row['clipped_last'], 2)} | {row['minutes']['total']} min")
    return (f"{row['name']}: heldout_nll {f(row['heldout_nll'], 4)} (fixed {f(row['heldout_fixed_nll'], 4)}) | "
            f"first_try {f(row['first_try'])} drift {f(row['drift'])} dots {f(row['dots'])} "
            f"delivered_faulty {f(row['delivered_faulty'])} | adapter {row['adapter_file_bytes'] or '-'} B | "
            f"grad {f(row['grad_norm_last'], 2)} clipped {f(row['clipped_last'], 2)} | {row['minutes']['total']} min")


def with_deltas(rows: list[dict]) -> list[dict]:
    """Every row with its difference to the 'none' cell of the same writer and
    base: delta_nll against the none cell of the same N (same preparation),
    delta_fixed against any none cell of the writer and base (the fixed
    preparation does not depend on N).  Negative is better."""
    none = {(r["writer"], r["base_tag"], r["pool"]): r for r in rows if r["method"] == "none"}
    none_any = {(r["writer"], r["base_tag"]): r for r in rows if r["method"] == "none"}
    out = []
    for r in rows:
        n, na = none.get((r["writer"], r["base_tag"], r["pool"])), none_any.get((r["writer"], r["base_tag"]))
        d = dict(r)
        d["delta_nll"] = (r["heldout_nll"] - n["heldout_nll"]) if n and r.get("heldout_nll") is not None else None
        d["delta_fixed"] = (r["heldout_fixed_nll"] - na["heldout_fixed_nll"]
                            if na and r.get("heldout_fixed_nll") is not None
                            and na.get("heldout_fixed_nll") is not None else None)
        out.append(d)
    return out


def summary(argv):
    ap = argparse.ArgumentParser(prog="panel_study.py summary", description="rows with their gains over 'none'")
    ap.add_argument("--rows", required=True, help="a rows.jsonl of 'run'")
    a = ap.parse_args(argv)
    with open(a.rows, encoding="utf-8") as f:
        rows = [json.loads(line) for line in f if line.strip()]
    latest = {r["name"]: r for r in rows}                  # a cell run twice: its last row
    f = lambda v: "-" if v is None else f"{v:+.4f}"
    print("name\theldout_nll\tdelta_nll\theldout_fixed_nll\tdelta_fixed\ttune_nll")
    for r in sorted(with_deltas(list(latest.values())), key=lambda r: r["name"]):
        print(f"{r['name']}\t{f(r.get('heldout_nll'))}\t{f(r['delta_nll'])}\t{f(r.get('heldout_fixed_nll'))}\t"
              f"{f(r['delta_fixed'])}\t{f(r.get('tune_nll'))}")


def run(argv):
    ap = argparse.ArgumentParser(prog="panel_study.py run", description="run study cells one after another")
    ap.add_argument("--cells", required=True, help="a plan file of 'plan', or JSON text: a list of cells or a plan")
    ap.add_argument("--shard", type=int, default=None, help="run only this shard of the plan (0-based)")
    ap.add_argument("--only", nargs="+", default=None, metavar="NAME", help="run only these cells")
    ap.add_argument("--study", default=None, help="default: the plan's")
    ap.add_argument("--panel", default=None, help=f"default: the plan's, else {DEFAULT_PANEL}")
    ap.add_argument("--root", default=os.path.join("runs", "panel"))
    ap.add_argument("--brush-cache", required=True, metavar="DIR")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--no-fetch", action="store_true")
    ap.add_argument("--base", default="artifacts/base", help="the pretrained base (stats.json), as in hw.train")
    ap.add_argument("--seeds", type=int, default=2,
                    help="evaluation seeds (scripts/evaluate.py --seeds); with one, style differences between "
                         "methods are inside the noise")
    ap.add_argument("--threads", type=int, default=2)
    ap.add_argument("--upload", action="store_true",
                    help="store every cell folder in the private model repo under experiments/<study>/<cell>/")
    ap.add_argument("--repo", default=None, help="the model repo (default: <user>/handwriting-fable-model)")
    ap.add_argument("--keep-models", action="store_true", help="also keep the merged model of trained cells")
    a = ap.parse_args(argv)
    try:
        spec = read_cells(a.cells)
    except (OSError, ValueError) as e:
        ap.error(f"--cells: {e}")
    study = a.study or spec.get("study")
    if not study or not all(c.isalnum() or c in "-_." for c in study):
        ap.error("--study: a name of letters, digits, '-', '_' or '.' (or a plan that has one)")
    a.panel = a.panel or spec.get("panel") or DEFAULT_PANEL
    cells = spec.get("cells") or []
    try:
        cells = [check_cell(c, a.panel) for c in cells]
    except (OSError, ValueError) as e:
        ap.error(f"--cells: {e}")
    if a.shard is not None:
        shards = spec.get("shards")
        if not shards or not 0 <= a.shard < len(shards):
            ap.error(f"--shard {a.shard}: the plan has {len(shards or [])} shards")
        cells = [c for c in cells if c["name"] in set(shards[a.shard])]
    if a.only:
        cells = [c for c in cells if c["name"] in set(a.only)]
    if not cells:
        ap.error("no cells to run")
    if len({c["name"] for c in cells}) != len(cells):
        ap.error("two cells have the same name")
    # the pretrained base first: a fresh checkout (a GitHub runner) has none yet, and the cells on it are checked next
    from hw.base import ensure_base

    ensure_base(a.base)
    for c in cells:
        if not brush.has_writer(a.brush_cache, c["writer"]):
            ap.error(f"--brush-cache: {a.brush_cache} has no writer {c['writer']}")
        if not c["base"].startswith("hf:") and not os.path.exists(os.path.join(c["base"], "model.pt")):
            ap.error(f"cell {c['name']}: base {c['base']} has no model.pt")
    if a.upload and (os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")) is None:
        ap.error("--upload needs HF_TOKEN")

    import torch

    torch.set_num_threads(a.threads)
    with open(os.path.join(a.base, "stats.json")) as f:
        base_stats = json.load(f)
    hub = {}

    def repo_of():
        if "api" not in hub:
            hub["api"] = hf_api()
            hub["repo"] = model_repo(hub["api"], a.repo)
        return hub["api"], hub["repo"]
    remote = None
    if a.upload:
        api, repo = repo_of()
        remote = set(api.list_repo_files(repo, repo_type="model"))
    os.makedirs(os.path.join(a.root, study), exist_ok=True)
    rows, failed = [], []
    for k, c in enumerate(cells):
        print(f"[{k + 1}/{len(cells)}] {c['name']}", flush=True)
        try:
            row = run_cell(c, study, a, base_stats, repo_of, remote)
        except Exception as e:                  # one cell failing must not end the shard
            # type and message only (never the environment, which holds the token)
            print(f"{c['name']}: FAILED ({type(e).__name__}: {e}); see "
                  f"{os.path.join(a.root, study, '_work', c['name'])}", flush=True)
            failed.append(c["name"])
            continue
        if row:
            rows.append(row)
            print(short(row), flush=True)
    print(f"done: {len(rows)} cells run, {len(cells) - len(rows) - len(failed)} skipped, {len(failed)} failed"
          + (f": {' '.join(failed)}" if failed else ""), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY") and rows:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write("\n".join(f"- {short(r)}" for r in rows) + "\n")
    return 1 if failed else 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if not argv or argv[0] not in ("plan", "run", "summary"):
        print(__doc__)
        sys.exit("usage: panel_study.py plan|run|summary ...")
    if argv[0] == "plan":
        plan(argv[1:])
        return 0
    if argv[0] == "summary":
        summary(argv[1:])
        return 0
    return run(argv[1:])


if __name__ == "__main__":
    sys.exit(main())
