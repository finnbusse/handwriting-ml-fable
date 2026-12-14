"""A model for one writer of the web app, trained on that writer's lines.

The web app (the repository handwriting-web) stores every line a person writes
in a private collection dataset as raw/v1/<writer>/<session>/<prompt>__<id>.json,
where <writer> is "<first name>-<key>".  This script takes one writer's lines,
adapts a shared base to them and puts the result into the user-model repo:

    python scripts/train_writer.py uue4d6zth8 --kind lora --upload

  --kind lora   a small adapter next to the frozen base (hw/lora.py); what is
                stored is base + adapter as one model, with the adapter beside it
  --kind full   every weight is fine-tuned

The writer is named by the key (the random part at the end of the folder
name): the log of a run on GitHub is public, and the key says nothing about
the person.  The first name never appears in what this script prints; the
training's own output goes into train.log, which is stored with the model.

The user-model repo (private), one folder per model:

    models/<key>-v<version>-<YYYYMMDD>-<HHMMSS>/          (UTC)
        model.json, model.bin            what the web app loads
        info.json                        the model's entry in index.json
        adapter.pt                       --kind lora: the adapter alone
        checkpoint/model.pt, meta.json   to continue from (hw.train --init)
        history.json, train.log
        eval/metrics.json, eval/*.png    measurements, sheets of generated ink
    index.json                           every model, newest first (format 1)

The web app shows a model as <user name>-v<version>-<date>-<time>; the user
name is the web app's own business (it can change), so the folder carries the
key instead.  Versions count per writer: 1.0, 1.1, ... unless --version names
one.  --stage trial marks a model as an experiment (the web app offers trials
to the administrator only, until one is assigned by hand).

The recipe (docs/SPEC.md 3.4: the study on writers the base never saw): six
rounds of six pieces per written line, an adapter of rank 16 at a learning
rate of 2e-3 or a full fine-tune at 4e-4, every line trained on, the last
round kept.  Needs HF_TOKEN (or HUGGINGFACE_ACCESS_TOKEN) with read access to
the collection dataset and the research model repo, and with --upload write
access to the user-model repo.
"""
from __future__ import annotations

import argparse
import contextlib
import datetime
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)                                   # the repo root, for "hw"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # the other scripts

DATASET = "handwriting-ml-userdb"          # the web app's collection
MODEL_REPO = "handwriting-ml-usermodels"   # where the writers' models go
BASE_REPO = "handwriting-fable-model"      # the research repo that holds the shared bases
# Short names for the bases a writer's model can start from.
BASES = {
    "mixbf": "hf:experiments/mixbf/best",   # 158 other writers and the main writer's German lines
    "mixb": "hf:experiments/mixb/best",     # 158 other writers (English lines only)
    "finn": "hf:experiments/la-ft-s0/last",  # the main writer's own model
    "iam": None,                            # the pretrained weights everything started from (--base-dir)
}
DEFAULT_BASE = "mixbf"
INDEX = "index.json"
FORMAT = 1
MIN_LINES = 20                             # fewer lines than this do not carry a hand (docs/SPEC.md 3.4)
PIECES_PER_LINE = 6                        # training pieces per written line and round
RANK = 16
LR = {"lora": 2e-3, "full": 4e-4}
KEY_RE = re.compile(r"^[a-z0-9]{6,32}$")
VERSION_RE = re.compile(r"^(\d{1,3})\.(\d{1,3})$")
TAG_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{0,39}$")
STAGES = ("release", "trial")
# What a model folder may hold.  Nothing else is uploaded.
SHEETS = ("common", "rare", "umlauts", "prose")      # generated ink only; the sheet beside real lines stays local
ALLOWED = {"model.json", "model.bin", "info.json", "adapter.pt", "checkpoint/model.pt", "checkpoint/meta.json",
           "history.json", "train.log", "eval/metrics.json"} | {f"eval/{s}.png" for s in SHEETS}
METRICS = ("first_try", "drift", "word_shift", "dots", "dots_capital_umlauts", "final_stop", "delivered_faulty",
           "delivered_missing_dots", "attempts", "stroke_height_ratio")


# ------------------------------------------------------------------ names
def key_of(writer: str) -> str:
    """The key of a writer folder "<first name>-<key>"."""
    return writer.rsplit("-", 1)[-1]


def find_writer(paths, given: str) -> str:
    """The writer folder below raw/v1/ that `given` names: the folder itself
    or the key at its end.  Raises ValueError when none or several fit."""
    folders = sorted({p.split("/")[2] for p in paths if p.startswith("raw/v1/") and p.count("/") >= 3})
    hits = [f for f in folders if f == given or (KEY_RE.match(given) and f.endswith("-" + given))]
    if len(hits) != 1:
        raise ValueError(f"{len(hits)} writers fit the name given (the collection has {len(folders)})")
    return hits[0]


def parse_version(v: str) -> tuple[int, int]:
    m = VERSION_RE.match(str(v))
    if not m:
        raise ValueError(f"version {v!r}: write it as 1.0")
    return int(m.group(1)), int(m.group(2))


def next_version(models: list[dict], key: str) -> str:
    """1.0 for a writer's first model, then 1.1, 1.2, ...: one more than the
    newest minor number of the highest major number that writer has."""
    have = []
    for m in models:
        if m.get("owner") == key:
            try:
                have.append(parse_version(m.get("version")))
            except ValueError:
                pass
    if not have:
        return "1.0"
    major, minor = max(have)
    return f"{major}.{minor + 1}"


def model_id(key: str, version: str, created: datetime.datetime) -> str:
    return f"{key}-v{version}-{created.astimezone(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S')}"


def iso(t: datetime.datetime) -> str:
    return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ------------------------------------------------------------------ recipe
def train_args(kind: str, n_lines: int, a) -> list[str]:
    """The hw.train options of one writer's run (without the paths)."""
    lr = a.lr if a.lr is not None else LR[kind]
    items = a.epoch_items if a.epoch_items is not None else PIECES_PER_LINE * n_lines
    out = ["--no-legacy", "--lines-only", "--train-all", "--epochs", str(a.epochs), "--epoch-items", str(items),
           "--lr", f"{lr:g}", "--lr-final", f"{lr / 10:g}", "--seed", str(a.seed), "--sample-every", "0"]
    if kind == "lora":
        out += ["--adapter", "lora", "--lora-rank", str(a.rank)]
    if a.lines is not None:
        out += ["--limit-lines", str(a.lines), "--limit-order", "first"]
    return out + list(a.train_args)


def entry(mid: str, *, key: str, version: str, created: datetime.datetime, kind: str, base: str, stage: str,
          tag: str | None, note: str | None, manifest: dict, files: dict, counts: dict, recipe: dict,
          metrics: dict | None, code: str | None, dataset: dict) -> dict:
    """A model's entry in index.json (and its info.json)."""
    e = {"id": mid, "path": f"models/{mid}", "owner": key, "version": version, "created": iso(created),
         "kind": kind, "base": base, "stage": stage, "tag": tag, "note": (str(note).strip()[:120] or None) if note else None,
         "lines": counts.get("lines"), "chars": counts.get("chars"),
         "sha256": manifest.get("sha256"), "bytes": manifest.get("bytes"), "files": files,
         "recipe": recipe, "metrics": metrics, "dataset": dataset, "code": code}
    return e


def with_entry(index: dict | None, e: dict) -> dict:
    """The index with `e` in it, newest first; an entry of the same id is replaced."""
    models = [m for m in (index or {}).get("models", []) if m.get("id") != e["id"]] + [e]
    models.sort(key=lambda m: (m.get("created") or "", m.get("id") or ""), reverse=True)
    return {"format": FORMAT, "updated": iso(datetime.datetime.now(datetime.timezone.utc)), "models": models}


def check_folder(folder: str):
    """Every file of a model folder must be one of ALLOWED."""
    bad = []
    for d, _, files in os.walk(folder):
        for f in files:
            rel = os.path.relpath(os.path.join(d, f), folder).replace(os.sep, "/")
            if rel not in ALLOWED:
                bad.append(rel)
    if bad:
        raise RuntimeError(f"refusing to upload files not on the list: {bad}")


# ------------------------------------------------------------------ hub
def hf_api():
    from huggingface_hub import HfApi

    token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")
    if not token:
        sys.exit("HF_TOKEN (or HUGGINGFACE_ACCESS_TOKEN) is needed")
    return HfApi(token=token)


def read_index(api, repo: str, revision: str | None) -> dict | None:
    from huggingface_hub import hf_hub_download
    from huggingface_hub.utils import EntryNotFoundError

    try:
        path = hf_hub_download(repo, INDEX, repo_type="model", revision=revision, token=api.token, force_download=True)
    except EntryNotFoundError:
        return None
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def publish(api, repo: str, folder: str, make_entry, tries: int = 6) -> dict:
    """One commit: the model's folder and the index with its entry.

    `make_entry(models)` returns the entry for the index as it is now (the
    version number depends on the writer's other models).  The commit names
    the revision it read, so two runs that finish together cannot overwrite
    each other's entry: the later one reads the index again."""
    from huggingface_hub import CommitOperationAdd
    from huggingface_hub.utils import HfHubHTTPError

    check_folder(folder)
    api.create_repo(repo, repo_type="model", private=True, exist_ok=True)
    last = None
    for attempt in range(tries):
        head = api.model_info(repo).sha
        index = read_index(api, repo, head)
        e = make_entry((index or {}).get("models", []))
        with open(os.path.join(folder, "info.json"), "w", encoding="utf-8") as f:
            json.dump(e, f, indent=1, ensure_ascii=False)
        ops = []
        for d, _, files in os.walk(folder):
            for name in sorted(files):
                local = os.path.join(d, name)
                rel = os.path.relpath(local, folder).replace(os.sep, "/")
                ops.append(CommitOperationAdd(path_in_repo=f"{e['path']}/{rel}", path_or_fileobj=local))
        text = json.dumps(with_entry(index, e), indent=1, ensure_ascii=False) + "\n"
        ops.append(CommitOperationAdd(path_in_repo=INDEX, path_or_fileobj=io.BytesIO(text.encode("utf-8"))))
        try:
            api.create_commit(repo, ops, commit_message=f"Model {e['id']} ({e['kind']}, {e['lines']} lines)",
                              repo_type="model", parent_commit=head)
            return e
        except HfHubHTTPError as err:
            status = getattr(getattr(err, "response", None), "status_code", None)
            if status not in (409, 412):
                raise
            last = err
            time.sleep(2 + 3 * attempt)
    raise RuntimeError(f"the model repo changed {tries} times while this model was being stored") from last


def git_sha() -> str | None:
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, check=True, capture_output=True,
                              text=True).stdout.strip() or None
    except (OSError, subprocess.CalledProcessError):
        return os.environ.get("GITHUB_SHA")


class Progress:
    """Rounds of the training in the visible log (numbers only)."""

    def started(self, info):
        c = info["counts"]
        print(f"data ready: {c.get('train_lines')} lines to train on, {c.get('val_lines')} held out | "
              f"{info['epochs']} rounds", file=sys.__stdout__, flush=True)

    def epoch(self, info):
        h = info["history"][-1]
        print(f"round {info['epoch']}/{info['epochs']} | loss {h.get('train', float('nan')):.4f} | "
              f"{info['minutes']:.1f} min", file=sys.__stdout__, flush=True)

    def finished(self, info):
        pass


# ------------------------------------------------------------------ main
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("writer", help="the writer's key (the end of the folder name), or the whole folder name")
    ap.add_argument("--kind", choices=("lora", "full"), default="lora")
    ap.add_argument("--base", default=DEFAULT_BASE,
                    help=f"what to start from: {', '.join(BASES)}, hf:<folder of the research model repo>, or a local "
                         f"model folder (default {DEFAULT_BASE})")
    ap.add_argument("--version", default=None, help="e.g. 1.0 (default: the writer's next)")
    ap.add_argument("--stage", choices=STAGES, default="release",
                    help="trial = an experiment: offered to the administrator only")
    ap.add_argument("--tag", default=None, help="a short word for an experiment's variant (in info.json)")
    ap.add_argument("--note", default=None, help="a note for the model list (at most 120 characters)")
    ap.add_argument("--lines", type=int, default=None, help="train on the first N lines only (default: all)")
    ap.add_argument("--rank", type=int, default=RANK, help="--kind lora: the adapter's rank")
    ap.add_argument("--lr", type=float, default=None, help=f"default {LR['lora']:g} (lora), {LR['full']:g} (full)")
    ap.add_argument("--epochs", type=int, default=6)
    ap.add_argument("--epoch-items", type=int, default=None,
                    help=f"training pieces per round (default {PIECES_PER_LINE} per written line)")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--train-args", nargs=argparse.REMAINDER, default=[],
                    help="further hw.train options (everything after this word)")
    ap.add_argument("--eval-seeds", type=int, default=2, help="scripts/evaluate.py --seeds (0 = no measurements)")
    ap.add_argument("--dataset", default=None, help=f"the collection (default: <user>/{DATASET})")
    ap.add_argument("--repo", default=None, help=f"the user-model repo (default: <user>/{MODEL_REPO})")
    ap.add_argument("--base-repo", default=None, help=f"where hf: bases are (default: <user>/{BASE_REPO})")
    ap.add_argument("--base-dir", default="artifacts/base", help="the pretrained base (stats.json), as in hw.train")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--out", default="runs/writer", help="working folder")
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--upload", action="store_true", help="store the model in the user-model repo")
    ap.add_argument("--offline", action="store_true",
                    help="use the lines already in --cache and a local --base: nothing is fetched, no key is needed "
                         "(needs --dataset <user>/<name>; for experiments on a machine that has the data)")
    a = ap.parse_args(argv)
    if a.offline and (a.upload or not a.dataset or "/" not in a.dataset):
        ap.error("--offline needs --dataset <user>/<name> and cannot --upload")
    if a.version is not None:
        try:
            parse_version(a.version)
        except ValueError as e:
            ap.error(str(e))
    if a.tag is not None and not TAG_RE.match(a.tag):
        ap.error("--tag: small letters, digits, '.' and '-' (at most 40)")
    if a.lines is not None and a.lines < MIN_LINES:
        ap.error(f"--lines: at least {MIN_LINES}")
    if a.kind == "lora" and a.rank < 1:
        ap.error("--rank must be at least 1")

    from huggingface_hub import list_repo_files  # noqa: F401  (fails early when the package is missing)
    import panel_study
    from hw import sources, train
    from hw.base import ensure_base
    from hw.export import export

    if a.offline:
        api, dataset, repo, base_repo, dataset_sha = None, a.dataset, None, None, None
        local = os.path.join(a.cache, dataset.replace("/", "__"))
        paths = [os.path.relpath(os.path.join(d, f), local).replace(os.sep, "/")
                 for d, _, files in os.walk(local) for f in files]
    else:
        api = hf_api()
        user = api.whoami()["name"]
        dataset = a.dataset or f"{user}/{DATASET}"
        repo = a.repo or f"{user}/{MODEL_REPO}"
        base_repo = a.base_repo or f"{user}/{BASE_REPO}"
        info = api.dataset_info(dataset)
        paths, dataset_sha = [s.rfilename for s in info.siblings], info.sha

    # ---- the writer's lines
    try:
        writer = find_writer(paths, a.writer)
    except ValueError as e:
        sys.exit(f"writer: {e}")
    key = key_of(writer)
    if os.environ.get("GITHUB_ACTIONS") and writer != key:
        print(f"::add-mask::{writer}", flush=True)         # the folder name holds the first name: never in a public log
    sources.use_dataset(dataset)
    if not a.offline:
        print(f"writer {key}: fetching the lines", flush=True)
        sources.download_writer(dataset, writer, a.cache, api.token)

    # ---- the base
    ensure_base(a.base_dir)                                # the pretrained weights and their stats.json
    base = a.base_dir if a.base == "iam" else BASES.get(a.base, a.base)
    if a.offline and base.startswith("hf:"):
        sys.exit("--offline: give --base a local model folder (or iam)")
    base_dir = panel_study.resolve_base(base, os.path.join(a.out, "_bases"), lambda: (api, base_repo))
    base_name = "iam" if a.base == "iam" else base[3:] if base.startswith("hf:") else os.path.basename(os.path.normpath(base))

    # ---- training (its own output goes into train.log: it names the writer)
    work = os.path.join(a.out, key)
    shutil.rmtree(work, ignore_errors=True)
    run = os.path.join(work, "run")
    os.makedirs(work)
    raw = sources.load_all(a.cache, fetch=False, writer=writer, legacy=False, lines_only=True)
    n_lines = min(len(raw), a.lines) if a.lines is not None else len(raw)
    if n_lines < MIN_LINES:
        sys.exit(f"writer {key}: {len(raw)} usable lines; a model needs at least {MIN_LINES}")
    recipe_args = train_args(a.kind, n_lines, a)
    argv_train = ["--out", run, "--base", a.base_dir, "--init", base_dir, "--cache", a.cache, "--no-fetch",
                  "--writer", writer, "--threads", str(a.threads)] + recipe_args
    print(f"writer {key}: {len(raw)} lines, training on {n_lines} | kind {a.kind} | base {base_name}", flush=True)
    print("recipe:", " ".join(recipe_args), flush=True)
    t0 = time.time()
    log_path = os.path.join(work, "train.log")
    with open(log_path, "w", encoding="utf-8") as log, contextlib.redirect_stdout(log):
        result = train.main(argv_train, hooks=Progress())
    minutes = (time.time() - t0) / 60
    model_dir = os.path.join(run, "best")
    with open(os.path.join(run, "history.json"), encoding="utf-8") as f:
        history = json.load(f)
    with open(os.path.join(model_dir, "meta.json"), encoding="utf-8") as f:
        meta = json.load(f)
    if meta.get("epoch") != history[-1]["epoch"]:
        raise RuntimeError(f"the kept model is round {meta.get('epoch')}, not the last ({history[-1]['epoch']})")
    print(f"trained in {minutes:.1f} min", flush=True)

    # ---- measurements on what the app would write (numbers and sheets)
    metrics = None
    folder = os.path.join(work, "model")
    os.makedirs(os.path.join(folder, "eval"))
    if a.eval_seeds > 0:
        import evaluate

        t1 = time.time()
        eval_out = os.path.join(work, "eval")
        with open(os.path.join(work, "eval.log"), "w", encoding="utf-8") as log, contextlib.redirect_stdout(log):
            evaluate.main([model_dir, "--out", eval_out, "--seeds", str(a.eval_seeds), "--threads", str(a.threads),
                           "--cache", a.cache, "--base", a.base_dir, "--writer", writer, "--no-fetch"])
        with open(os.path.join(eval_out, "metrics.json"), encoding="utf-8") as f:
            full = json.load(f)
        full.pop("model", None)                                # a local path
        metrics = {k: full[k] for k in METRICS if k in full}
        with open(os.path.join(folder, "eval", "metrics.json"), "w", encoding="utf-8") as f:
            json.dump(full, f, indent=1, ensure_ascii=False)
        for s in SHEETS:
            src = os.path.join(eval_out, f"{s}.png")
            if os.path.exists(src):
                shutil.copyfile(src, os.path.join(folder, "eval", f"{s}.png"))
        print(f"measured in {(time.time() - t1) / 60:.1f} min:", json.dumps(metrics), flush=True)

    # ---- the model folder
    exported = export(model_dir, folder, "float16")
    with open(os.path.join(folder, "model.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    os.makedirs(os.path.join(folder, "checkpoint"))
    for name in ("model.pt", "meta.json"):
        shutil.copyfile(os.path.join(model_dir, name), os.path.join(folder, "checkpoint", name))
    if os.path.exists(os.path.join(model_dir, "adapter.pt")):
        shutil.copyfile(os.path.join(model_dir, "adapter.pt"), os.path.join(folder, "adapter.pt"))
    shutil.copyfile(os.path.join(run, "history.json"), os.path.join(folder, "history.json"))
    shutil.copyfile(log_path, os.path.join(folder, "train.log"))
    files = {name: {"bytes": os.path.getsize(os.path.join(folder, name)), "sha256": sha256_of(os.path.join(folder, name))}
             for name in ("model.json", "model.bin")}
    counts = {"lines": n_lines, "chars": sum(len(i.text) for i in sorted(raw, key=lambda i: i.meta["created_at"])[:n_lines])}
    recipe = {"args": recipe_args, "rank": a.rank if a.kind == "lora" else None, "seed": a.seed,
              "minutes": round(minutes, 1), "final_loss": history[-1].get("train"),
              "float16_max_error": exported["max_abs_error"]}
    created = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0)
    code = git_sha()

    def make_entry(models):
        version = a.version or next_version(models, key)
        return entry(model_id(key, version, created), key=key, version=version, created=created, kind=a.kind,
                     base=base_name, stage=a.stage, tag=a.tag, note=a.note, manifest=manifest, files=files,
                     counts=counts, recipe=recipe, metrics=metrics, code=code,
                     dataset={"repo": dataset, "sha": dataset_sha})

    if a.upload:
        e = publish(api, repo, folder, make_entry)
        print(f"stored: {repo} {e['path']} (version {e['version']}, {e['bytes']} bytes)", flush=True)
    else:
        e = make_entry([])
        with open(os.path.join(folder, "info.json"), "w", encoding="utf-8") as f:
            json.dump(e, f, indent=1, ensure_ascii=False)
        check_folder(folder)
        print(f"not uploaded (give --upload); the model folder is {folder}", flush=True)
    return {"entry": e, "folder": folder, "result": result}


if __name__ == "__main__":
    main()
