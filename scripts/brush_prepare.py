"""Build the BRUSH cache: one npz + json per writer (hw/brush.py).

    python scripts/brush_prepare.py --download --dir ~/brush
    python scripts/brush_prepare.py --zip refined_BRUSH.zip --dir ~/brush

BRUSH (Kotani et al. 2020, 170 writers) is licensed for non-commercial research
only: keep the zip and the cache OUTSIDE the repository (or in the git-ignored
data_cache/), never commit, upload or publish them.

--download fetches the authors' public Google Drive file into <dir>/refined_BRUSH.zip
(retries; the size and sha256 must be exactly those in hw/brush.py, anything else
is refused).  Without it the zip is taken from --zip or <dir>/refined_BRUSH.zip and
checked the same way.  The cache is written to <dir>/cache (or --out); train on it
with  python -m hw.train --brush-cache <dir>/cache --writer b12 ...
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # the repo root, for "hw"

from hw import brush  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default=os.path.join("data_cache", "brush"),
                    help="folder for the zip and the cache (default: data_cache/brush, which git ignores)")
    ap.add_argument("--zip", default=None, help="a local copy of refined_BRUSH.zip (default: <dir>/refined_BRUSH.zip)")
    ap.add_argument("--out", default=None, help="folder for the cache (default: <dir>/cache)")
    ap.add_argument("--download", action="store_true", help="fetch the zip from the public Google Drive file first")
    ap.add_argument("--url", default=brush.URL, help=argparse.SUPPRESS)          # tests serve a small file
    ap.add_argument("--unchecked", action="store_true",
                    help="convert a zip whose size or sha256 differs from the release (another copy, a test file)")
    args = ap.parse_args(argv)
    if args.download and args.zip:
        ap.error("give --download or --zip, not both")
    if args.download and args.unchecked:
        ap.error("--unchecked is for a local zip; a download is always checked")
    zip_path = args.zip or os.path.join(args.dir, brush.ZIP_NAME)
    out = args.out or os.path.join(args.dir, "cache")
    inside = lambda p: os.path.commonpath([os.path.abspath(p), ROOT]) == ROOT
    for p, is_dir in ((zip_path, False), (out, True)):
        if inside(p) and not inside_ignored(p, is_dir):
            ap.error(f"{p} is inside the repository and not git-ignored; BRUSH data must never be committed")
    if not args.download and not os.path.exists(zip_path):
        ap.error(f"{zip_path} does not exist; give --download or --zip")

    t0 = time.time()
    if args.download:
        print(f"downloading {brush.ZIP_SIZE / 1e6:.0f} MB to {zip_path} ...", flush=True)
        brush.download(zip_path, url=args.url, size=brush.ZIP_SIZE, sha256=brush.ZIP_SHA256)
        print(f"downloaded and checked in {time.time() - t0:.0f} s", flush=True)
    elif not args.unchecked:
        size = os.path.getsize(zip_path)
        if size != brush.ZIP_SIZE or brush.sha256_of(zip_path) != brush.ZIP_SHA256:
            sys.exit(f"{zip_path} is not the BRUSH release (size {size:,}, expected {brush.ZIP_SIZE:,} and "
                     f"sha256 {brush.ZIP_SHA256}); --unchecked converts it anyway")
    summary = brush.prepare(zip_path, out)
    print(json.dumps({k: v for k, v in summary.items() if k not in ("per_writer", "characters")}, ensure_ascii=False))
    print(f"cache of {summary['writers']} writers in {out} ({time.time() - t0:.0f} s)")


def inside_ignored(path: str, is_dir: bool) -> bool:
    """True when git ignores `path` (checked with git itself, so .gitignore
    stays the one place that says what is ignored)."""
    import subprocess

    rel = os.path.relpath(os.path.abspath(path), ROOT) + ("/" if is_dir else "")
    r = subprocess.run(["git", "check-ignore", "-q", "--no-index", rel], cwd=ROOT, capture_output=True)
    return r.returncode == 0


if __name__ == "__main__":
    main()
