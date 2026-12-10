"""BRUSH: recordings of 170 other writers, for tests of the adapters on hands
that are not the main writer's (docs/SPEC.md 3.2).

BRUSH (Kotani, Tellex, Tompkin, "Generating Handwriting via Decoupled Style
Descriptors", ECCV 2020) holds about 160 English sentences per writer, written
on a tablet or a touch screen.  It is licensed for NON-COMMERCIAL RESEARCH
ONLY: no part of it (ink, texts, the cache built here, pictures of it) may go
into this repository, a commit, a model upload or a published page.  Only code,
writer numbers and line ids live here.

The data is one zip of Python pickles.  A pickle can run any code while it is
read, so the zip is never unpickled with `pickle.load`: `loads` below accepts
only the few opcodes and the three numpy names a pickled list of
(text, points, labels) needs, and refuses everything else before and while
reading.  `prepare` turns the zip into a cache that is read without pickle at
all (numpy with allow_pickle=False and JSON):

    <cache>/b<w>.npz   points float32 (P,3) x, y, eos of all lines one after the
                       other, offsets int64 (L+1,), char int16 (P,): index into
                       the raw text of the character each point belongs to
                       (BRUSH's own labels)
    <cache>/b<w>.json  one entry per line: id, sid, order, text (raw),
                       text_norm, decision (keep | keep-new | drop), reason,
                       n_points, n_strokes
    <cache>/index.json all writers, counts, a report of the characters

Nothing is rescaled or resampled: like hw.sources, the ink keeps the
recording's own coordinates (y down) and hw.prep does the rest.  BRUSH has no
timestamps, so an Ink has no meta "t" and hw.prep.resample_time uses the point
index as time.

    python scripts/brush_prepare.py --download --dir <folder outside the repo>
"""
from __future__ import annotations

import collections
import datetime as _dt
import hashlib
import io
import json
import os
import pickle
import pickletools
import re
import time
import unicodedata
import zipfile

import numpy as np

from .charset import BASE_CHARSET, DEFAULT_CHARSET, EXTRA_CHARS, Charset
from .ink import Ink

SOURCE = "brush"
ZIP_NAME = "refined_BRUSH.zip"
# The public Google Drive file of the authors' "refined" release, and what it
# has to be: a download of anything else is refused (a changed file would
# silently change every result built on it).
DRIVE_ID = "1NIIXDfmpUhI6i80Dg2363PIdllY7FRVQ"
URL = f"https://drive.usercontent.google.com/download?id={DRIVE_ID}&export=download&confirm=t"
ZIP_SIZE = 566_630_781
ZIP_SHA256 = "a4e35bcfc65e3e1218b7c6d7d204f2e7479d1fb73cd4974d7c67a9a491ccff81"

# BRUSH has no recording time.  The sentence ids follow the order in which the
# prompts were shown (shared prompts sit at nearly the same id for every
# writer, shifted by the few lines removed in the "refined" release), so the id
# is taken as drawing order; created_at is a synthetic timestamp that sorts the
# same way (one minute per line) and is marked as synthetic.
EPOCH = _dt.datetime(2020, 1, 1, tzinfo=_dt.timezone.utc)
WRITER = re.compile(r"^b(\d+)$")

CHARSET = Charset(DEFAULT_CHARSET)
NEW_CHARS = set(EXTRA_CHARS)            # in the project's alphabet, but unknown to the base model


# ------------------------------------------------------------ safe unpickling
_ALLOWED = {
    ("numpy.core.multiarray", "_reconstruct"),
    ("numpy._core.multiarray", "_reconstruct"),
    ("numpy", "ndarray"),
    ("numpy", "dtype"),
}
# Every opcode a pickled [str, ndarray, ndarray] of protocol 4 (BRUSH's) uses.  Opcodes
# that build arbitrary objects (OBJ, INST, NEWOBJ ...), read global names by
# text (GLOBAL) or touch persistent ids are not on the list, so a file with
# them is refused before a single object is made.
_OK_OPS = {"PROTO", "FRAME", "EMPTY_LIST", "MEMOIZE", "MARK", "SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8",
           "STACK_GLOBAL", "BININT1", "BININT2", "BININT", "TUPLE1", "TUPLE2", "TUPLE3", "TUPLE",
           "SHORT_BINBYTES", "BINBYTES", "BINBYTES8", "REDUCE", "BINGET", "LONG_BINGET", "NONE",
           "NEWFALSE", "NEWTRUE", "BUILD", "APPENDS", "APPEND", "STOP"}


def _resolve(module: str, name: str):
    if name == "_reconstruct":
        try:
            from numpy._core.multiarray import _reconstruct
        except ImportError:                                  # numpy < 2
            from numpy.core.multiarray import _reconstruct
        return _reconstruct
    return {"ndarray": np.ndarray, "dtype": np.dtype}[name]


class SafeUnpickler(pickle.Unpickler):
    """Knows four names (numpy's array reconstruction) and nothing else."""

    def find_class(self, module, name):
        if (module, name) not in _ALLOWED:
            raise pickle.UnpicklingError(f"forbidden global {module}.{name}")
        return _resolve(module, name)

    def persistent_load(self, pid):
        raise pickle.UnpicklingError("persistent ids not allowed")


def check_ops(data: bytes):
    """Static check before anything is read: every opcode must be on the list."""
    for op, _arg, pos in pickletools.genops(data):
        if op.name not in _OK_OPS:
            raise pickle.UnpicklingError(f"unexpected opcode {op.name} at {pos}")


def loads(data: bytes) -> list:
    """One BRUSH line: [text, points (N,3), labels (N,K)].  Anything else --
    another structure, another name, another opcode -- raises."""
    check_ops(data)
    obj = SafeUnpickler(io.BytesIO(data)).load()
    if not (isinstance(obj, list) and len(obj) == 3 and isinstance(obj[0], str)
            and all(isinstance(a, np.ndarray) and a.dtype.kind == "f" for a in obj[1:])):
        raise ValueError("unexpected structure")
    return obj


# ------------------------------------------------------------------- download
def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def download(dest: str, url: str = URL, size: int = ZIP_SIZE, sha256: str = ZIP_SHA256, tries: int = 4,
             wait: float = 5.0, timeout: float = 60.0) -> str:
    """Fetch the zip to `dest` and check it; returns `dest`.

    A file already at `dest` with the right size and hash is kept.  The data
    goes to `dest`.part first and is renamed only once size and sha256 match,
    so an interrupted or wrong download never looks like a finished one.  A
    failed attempt (network error, wrong size: Google Drive answers an HTML
    page when it refuses) is retried `tries` times with a growing pause; a
    complete file with the wrong hash is refused at once."""
    import urllib.request

    if os.path.exists(dest) and os.path.getsize(dest) == size and sha256_of(dest) == sha256:
        return dest
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    part = dest + ".part"
    last = None
    for attempt in range(1, tries + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "handwriting-brush-prepare"})
            with urllib.request.urlopen(req, timeout=timeout) as r, open(part, "wb") as f:
                got = 0
                while True:
                    block = r.read(1 << 20)
                    if not block:
                        break
                    got += len(block)
                    if got > size:
                        raise OSError(f"more than the expected {size:,} bytes")
                    f.write(block)
            if got != size:
                raise OSError(f"got {got:,} bytes, expected {size:,}")
        except OSError as e:                       # urllib's errors are OSErrors too
            last = e
            if os.path.exists(part):
                os.remove(part)
            print(f"download attempt {attempt}/{tries} failed: {e}", flush=True)
            if attempt < tries:
                time.sleep(wait * attempt)
            continue
        digest = sha256_of(part)
        if digest != sha256:
            os.remove(part)
            raise ValueError(f"downloaded file has sha256 {digest}, expected {sha256}; refusing it")
        os.replace(part, dest)
        return dest
    raise OSError(f"download failed after {tries} attempts: {last}")


# ------------------------------------------------------------------ the cache
def char_decision(text: str) -> tuple[str, str, str]:
    """(decision, reason, normalized text) for one line.

    keep      every character is in the base model's alphabet
    keep-new  also characters appended for German (& = * ] _ @): in the
              project's alphabet, but the base model has never written them
    drop      Charset.normalize would change what the text says the ink shows
              ($ -> S, < -> (, > -> ) ...) or lose a character
    'map' (a fold to a character that looks the same, e.g. curly quotes)
    would be counted as keep after normalising; BRUSH has none."""
    norm = CHARSET.normalize(text)
    plain = " ".join(unicodedata.normalize("NFC", text).split())
    if norm != plain:
        bad = sorted({c for c in plain if c not in CHARSET})
        return "drop", "changes:" + "".join(bad), norm
    if not norm:
        return "drop", "empty", norm
    if any(c in NEW_CHARS for c in norm):
        return "keep-new", "new:" + "".join(sorted({c for c in norm if c in NEW_CHARS})), norm
    return "keep", "", norm


def read_zip(zip_path: str):
    """Yield (writer, sentence id, text, points (N,3), labels (N,K)) of every
    line's ORIGINAL variant (BRUSH/<writer>/<sentence id>; the *_resample20,
    *_resample25 and *_inter variants are skipped)."""
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            parts = info.filename.split("/")
            if len(parts) != 3 or parts[0] != "BRUSH" or not parts[1].isdigit() or not parts[2].isdigit():
                continue                                   # variants, .DS_Store, folders
            text, pts, lab = loads(z.read(info))
            yield int(parts[1]), int(parts[2]), text, pts, lab


def _save_npz(path: str, **arrays):
    """np.savez_compressed with a fixed date in the zip entries, so that the
    same data always gives the same bytes (numpy stamps the current time)."""
    tmp = path + ".tmp"
    with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name, a in arrays.items():
            info = zipfile.ZipInfo(name + ".npy", date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            buf = io.BytesIO()
            np.lib.format.write_array(buf, np.asanyarray(a), allow_pickle=False)
            z.writestr(info, buf.getvalue())
    os.replace(tmp, path)


def prepare(zip_path: str, out: str, lines=None) -> dict:
    """zip -> per-writer cache in `out` (see the module docstring); returns the
    summary that also goes to index.json.  `lines` (an iterable like
    read_zip's) replaces reading the zip, for tests."""
    os.makedirs(out, exist_ok=True)
    per_writer: dict[int, list] = collections.defaultdict(list)
    problems = collections.Counter()
    for w, sid, text, pts, lab in (read_zip(zip_path) if lines is None else lines):
        if pts.ndim != 2 or pts.shape[1] != 3 or lab.shape[0] != pts.shape[0] or lab.shape[1] != len(text):
            problems["shape"] += 1
            continue
        if not np.isfinite(pts).all():
            problems["non-finite"] += 1
            continue
        per_writer[w].append((sid, text, pts.astype(np.float32), lab.argmax(axis=1).astype(np.int16)))

    chars = collections.Counter()
    decisions = collections.Counter()
    reasons = collections.Counter()
    index = {}
    for w in sorted(per_writer):
        rows = sorted(per_writer[w], key=lambda r: r[0])
        pts_all, char_all, offsets, entries = [], [], [0], []
        for order, (sid, text, pts, ch) in enumerate(rows):
            chars.update(text)
            dec, why, norm = char_decision(text)
            eos = pts[:, 2] > 0.5
            if len(pts) < 2:
                dec, why = "drop", "too-few-points"
            decisions[dec] += 1
            reasons[why.split(":")[0] if dec == "drop" else dec] += 1
            p = pts.copy()
            p[-1, 2] = 1.0
            pts_all.append(p)
            char_all.append(ch)
            offsets.append(offsets[-1] + len(p))
            entries.append(dict(id=f"brush-b{w}-{sid:03d}", sid=sid, order=order, text=text, text_norm=norm,
                                decision=dec, reason=why, n_points=int(len(p)), n_strokes=int(eos.sum())))
        _save_npz(os.path.join(out, f"b{w}.npz"), points=np.vstack(pts_all),
                  offsets=np.asarray(offsets, dtype=np.int64), char=np.concatenate(char_all))
        with open(os.path.join(out, f"b{w}.json"), "w", encoding="utf-8") as f:
            json.dump({"writer": f"b{w}", "lines": entries}, f, ensure_ascii=False, indent=0)
        index[f"b{w}"] = {"lines": len(entries), "usable": sum(e["decision"] != "drop" for e in entries)}

    outside_base = {c: n for c, n in chars.items() if c not in BASE_CHARSET}
    char_report = {
        "all": "".join(sorted(chars)),
        "outside_base_charset": outside_base,
        "outside_project_charset": {c: n for c, n in chars.items() if c not in CHARSET and not c.isspace()},
        "normalize": {c: CHARSET.normalize(c) for c in sorted(chars) if c not in CHARSET and not c.isspace()},
    }
    summary = {"writers": len(index), "lines": sum(v["lines"] for v in index.values()),
               "decisions": dict(decisions), "reasons": dict(reasons), "problems": dict(problems),
               "characters": char_report, "per_writer": index}
    with open(os.path.join(out, "index.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, ensure_ascii=False, indent=1)
    return summary


# -------------------------------------------------------------------- reading
_DRILL_WORD = re.compile(r"^(\S)\1\1")          # a word of (at least) three equal characters


def is_drill(text: str) -> bool:
    """A symbol or letter drill ('&&& +++ ===', 'ddd eee fff ggg'; BRUSH prompts
    of about sentence 134-157).  Their labels are unreliable: writers often
    wrote a different number of repeats than the text says, and the
    character a drill drills is mostly one the base model never wrote.  They
    teach nothing about running text, so they are left out (see load_writer)."""
    words = text.split()
    return sum(bool(_DRILL_WORD.match(w)) for w in words) >= max(2, len(words) // 2)


def is_writer(writer) -> bool:
    """True for a BRUSH writer name: 'b' and a number ('b12')."""
    return bool(WRITER.match(str(writer or "")))


def writer_name(writer) -> str:
    """'b12' for 12, '12' or 'b12'."""
    w = str(writer)
    return w if w.startswith("b") else f"b{w}"


def has_writer(cache: str, writer) -> bool:
    w = writer_name(writer)
    return all(os.path.exists(os.path.join(cache, f"{w}.{ext}")) for ext in ("json", "npz"))


def load_writer(cache: str, writer, usable_only: bool = True, drills: bool = False,
                with_labels: bool = False) -> list[Ink]:
    """Raw Ink lines of one BRUSH writer ("b12" or 12) in drawing order, as
    hw.sources builds them for the capture app (kind "line", y down, no
    rescaling).  `usable_only` leaves out the lines marked "drop" (characters
    the alphabet would have to change); `drills` False leaves out the symbol
    and letter drills (is_drill).  The text is whitespace-normalised (the same
    as Charset.normalize for every usable line).  Ids are
    'brush-b<w>-<sid:03d>'; meta created_at is synthetic (drawing order, one
    minute per line, created_at_synthetic True)."""
    w = writer_name(writer)
    with open(os.path.join(cache, f"{w}.json"), encoding="utf-8") as f:
        info = json.load(f)
    with np.load(os.path.join(cache, f"{w}.npz"), allow_pickle=False) as z:
        pts, off, ch = z["points"], z["offsets"], z["char"]
    inks = []
    for k, e in enumerate(info["lines"]):
        if usable_only and e["decision"] == "drop":
            continue
        text = " ".join(e["text"].split())
        if not drills and is_drill(text):
            continue
        lo, hi = int(off[k]), int(off[k + 1])
        meta = {"session": w, "writer": w, "order": e["order"], "sid": e["sid"],
                "created_at": (EPOCH + _dt.timedelta(minutes=e["sid"])).isoformat().replace("+00:00", "Z"),
                "created_at_synthetic": True, "prompt_id": f"brush-{e['sid']}", "flags": [], "edits": {},
                "char_decision": e["decision"]}
        if with_labels:
            meta["char_labels"] = ch[lo:hi].copy()
        inks.append(Ink(pts[lo:hi].copy(), text=text, id=e["id"], source=SOURCE, kind="line", meta=meta))
    return inks


def writers(cache: str) -> list[str]:
    """Every writer of the cache, in number order."""
    with open(os.path.join(cache, "index.json"), encoding="utf-8") as f:
        return sorted(json.load(f)["per_writer"], key=lambda s: int(s[1:]))
