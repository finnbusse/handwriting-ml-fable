"""Train one variant of the recipe, measure it, and store the result.

    python scripts/experiment.py e16 -- --lines-only --epochs 16

Runs hw.train with the given arguments into runs/exp/<name>, evaluates the
result with scripts/evaluate.py and, with --upload, stores model, history,
metrics and sheets in the model repo under experiments/<name>/ (private; the
published model is not touched).  Used by .github/workflows/experiments.yml to
try several variants side by side on free runners.

    python scripts/experiment.py old-s1 --code-ref 5c53252 -- --epochs 30 --seed 1

trains with hw/ as it was at that commit (or, with --code-paths, with single
files from it); the evaluation always uses the current code, so that recipes
of different dates are measured alike.

    python scripts/experiment.py from-mix -- --init hf:experiments/mixb/best --adapter lora

starts from a model stored in the model repo (a shared base of mix.py, an
earlier experiment): hw.train's --init may name its folder there as "hf:<path>".
"""
import argparse
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from hw import brush  # noqa: E402


def brush_pictures(out: str) -> list[str]:
    """Pictures in a run folder that show a BRUSH writer's real lines (the
    evaluation's real_vs_model sheet).  evaluate.py and hw.train no longer
    draw them for a BRUSH writer; this is the last check before an upload,
    because BRUSH ink and texts may not leave the machine (docs/SPEC.md 3.2)."""
    meta = os.path.join(out, "best", "meta.json")
    if not os.path.exists(meta):
        return []
    with open(meta, encoding="utf-8") as f:
        if not brush.is_writer(json.load(f).get("writer")):
            return []
    return sorted(os.path.relpath(os.path.join(d, f), out) for d, _, files in os.walk(out) for f in files
                  if f == "real_vs_model.png")


def fetch_init(extra: list[str], store: str) -> list[str]:
    """hw.train's options with an --init of the model repo ("hf:experiments/mixb/best", written as a base of
    panel_study.py) downloaded into `store` and named by its local folder.  Anything else: as given."""
    k = extra.index("--init") + 1 if "--init" in extra else len(extra)
    if k >= len(extra) or not extra[k].startswith("hf:"):
        return extra
    import panel_study

    api = panel_study.hf_api()
    local = panel_study.resolve_base(extra[k], store, lambda: (api, panel_study.model_repo(api, None)))
    return extra[:k] + [local] + extra[k + 1:]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("name")
    ap.add_argument("--upload", action="store_true")
    ap.add_argument("--seeds", type=int, default=3)
    ap.add_argument("--root", default=os.path.join("runs", "exp"), help="the run goes into <root>/<name>")
    ap.add_argument("--code-ref", default=None, help="train with hw/ as it was at this commit")
    ap.add_argument("--keep-raw", action="store_true",
                    help="upload last/raw.pt too (the raw training weights; needed to continue the run elsewhere "
                         "with --resume)")
    ap.add_argument("--resume", action="store_true",
                    help="continue experiments/<name>/ of the model repo (an earlier job that stopped at "
                         "--max-minutes): it is downloaded and handed to hw.train as --resume-from; the result "
                         "replaces it.  Give the same hw.train options as the first job")
    ap.add_argument("--code-paths", nargs="+", default=["hw"],
                    help="take only these paths from --code-ref (e.g. hw/dataset.py: the old data preparation with "
                         "the current training loop)")
    # everything after "--" belongs to hw.train (argparse's REMAINDER would also swallow our own options)
    argv = sys.argv[1:]
    cut = argv.index("--") if "--" in argv else len(argv)
    args, extra = ap.parse_args(argv[:cut]), argv[cut + 1:]
    out = os.path.join(args.root, args.name)
    # the evaluation reads the same recordings as the training: hand on the data options given to hw.train
    eval_data = []
    # a shared base of many writers (--mix) is measured on the main writer; its BRUSH options name no writer
    handed = ("--cache", "--base") if "--mix" in extra else ("--cache", "--base", "--writer", "--brush-cache", "--panel",
                                                             "--pool")
    for k, opt in enumerate(extra):
        if opt == "--no-fetch":
            eval_data.append(opt)
        elif opt in handed and k + 1 < len(extra):
            # (the held-out lines of --held-out-ids and the lines a run trained on are in the model's meta.json)
            eval_data += [opt, extra[k + 1]]
    env = dict(os.environ, PYTHONPATH=ROOT)
    threads = str(os.cpu_count() or 2)
    git = lambda *a: subprocess.run(["git", *a], check=True, cwd=ROOT)
    if args.code_ref:
        have = subprocess.run(["git", "cat-file", "-e", args.code_ref + "^{commit}"], cwd=ROOT, capture_output=True).returncode == 0
        if not have:                                # a runner's checkout holds the newest commit only
            shallow = subprocess.run(["git", "rev-parse", "--is-shallow-repository"], cwd=ROOT, capture_output=True,
                                     text=True).stdout.strip() == "true"
            git("fetch", *(["--depth", "1"] if shallow else []), "origin", args.code_ref)
        git("checkout", args.code_ref, "--", *args.code_paths)
    resume = []
    if args.resume:
        from huggingface_hub import HfApi, snapshot_download

        api = HfApi(token=os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN"))
        repo = f"{api.whoami()['name']}/handwriting-fable-model"
        prev = os.path.join(args.root, "_resume", args.name)
        snapshot_download(repo_id=repo, repo_type="model", allow_patterns=[f"experiments/{args.name}/*"],
                          local_dir=prev, token=api.token)
        prev = os.path.join(prev, "experiments", args.name)
        if not os.path.exists(os.path.join(prev, "train_state.json")):
            sys.exit(f"--resume: experiments/{args.name}/ of the model repo holds no train_state.json")
        if not os.path.exists(os.path.join(prev, "last", "raw.pt")):
            print("note: the stored run has no last/raw.pt (uploaded without --keep-raw); it continues from the "
                  "averaged weights", flush=True)
        resume = ["--resume-from", prev]
    try:
        # (args.json below keeps `extra` as given: the stored model's name, not a folder of this machine)
        subprocess.run([sys.executable, "-m", "hw.train", "--out", out, "--threads", threads, "--sample-every", "0"]
                       + fetch_init(extra, os.path.join(args.root, "_init")) + resume, check=True, env=env, cwd=ROOT)
    finally:
        if args.code_ref:
            git("checkout", "HEAD", "--", *args.code_paths)

    def epoch_of(which):
        with open(os.path.join(out, which, "meta.json"), encoding="utf-8") as f:
            return json.load(f).get("epoch")

    def evaluate(which, folder):
        subprocess.run([sys.executable, "scripts/evaluate.py", os.path.join(out, which), "--out", os.path.join(out, folder),
                        "--seeds", str(args.seeds), "--threads", threads] + eval_data, check=True, env=env, cwd=ROOT)

    evaluate("best", "eval")
    if os.path.exists(os.path.join(out, "last", "meta.json")) and epoch_of("last") != epoch_of("best"):
        evaluate("last", "eval_last")              # the end of the budget, when an earlier epoch was kept
    with open(os.path.join(out, "args.json"), "w") as f:
        json.dump({"name": args.name, "train_args": extra, "code_ref": args.code_ref,
                   "code_paths": args.code_paths if args.code_ref else None}, f)
    if args.upload:
        from huggingface_hub import HfApi

        bad = brush_pictures(out)
        if bad:
            sys.exit(f"refusing to upload {out}: {bad} show a BRUSH writer's real lines")

        token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")
        api = HfApi(token=token)
        repo = f"{api.whoami()['name']}/handwriting-fable-model"
        raw = os.path.join(out, "last", "raw.pt")
        if os.path.exists(raw) and not args.keep_raw:
            os.remove(raw)                      # only needed to continue a run (--keep-raw, --resume)
        api.upload_folder(folder_path=out, repo_id=repo, repo_type="model", path_in_repo=f"experiments/{args.name}",
                          commit_message=f"Versuch {args.name}", delete_patterns=["*"])
        print(f"stored in {repo}/experiments/{args.name}")
    with open(os.path.join(out, "eval", "metrics.json")) as f:
        m = json.load(f)
    line = (f"**{args.name}** `{' '.join(extra)}`{' @ ' + args.code_ref if args.code_ref else ''}: Runde {m['epoch']}, "
            f"erste Versuche sauber {m['first_try']:.0%}, abgedriftet {m['drift']:.1%}, Punkte {m['dots']:.0%} "
            f"(große Umlaute {m['dots_capital_umlauts']:.0%}), nach Neuversuchen fehlerhaft {m['delivered_faulty']:.1%}, "
            f"ohne Punkt {m['delivered_missing_dots']:.0%}")
    print(line)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(line + "\n")


if __name__ == "__main__":
    main()
