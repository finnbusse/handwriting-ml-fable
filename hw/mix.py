"""A shared base trained on many writers at once (hw/train.py --mix FILE,
docs/SPEC.md 3.3).

A mix file names groups of writers and the share of every epoch each group
gets; within a group the writers take turns, so each gets about the same
number of items:

    {"groups": [
       {"name": "brush", "writers": "brush-all-but-panel", "panel": "data/panels/brush12.json",
        "exclude": ["b5"], "share": 0.7},
       {"name": "finn", "writers": ["finn"], "share": 0.3}]}

  writers   a list of names (b<number> for a BRUSH writer, otherwise a writer
            of the capture app), or "brush-all-but-panel": every writer of the
            BRUSH cache except the writers of `panel` (required then) and
            except `exclude`
  share     share of an epoch's items drawn from the group (> 0; the shares
            are scaled to add up to 1)
  special_share   optional, see hw/train.py --special-share; default: the
            option's value for writers of the capture app and 0 for BRUSH
            writers (BRUSH has no umlauts; its few lines with characters the
            base never wrote are symbols, and drawing them in 30 % of the
            composed words would teach symbols, not hands)
  val_real_items, val_composed_items   optional (default 240 and 80): how
            many held-out real pieces and composed lines of the group are
            scored after every epoch, taken from its writers in turn.  All 158
            BRUSH writers' held-out lines would be about 5,000 pieces, which
            would cost more time to score than the epoch takes to train.

This module only reads and checks the file; the data is prepared and drawn in
hw/train.py (load_mix, MixCorpus).  Nothing here reads BRUSH data except the
list of writers of the cache.
"""
from __future__ import annotations

import glob
import json
import os

from . import brush, panel

ALL_BUT_PANEL = "brush-all-but-panel"
VAL_REAL_ITEMS = 240
VAL_COMPOSED_ITEMS = 80
KEYS = {"name", "writers", "panel", "exclude", "share", "special_share", "val_real_items", "val_composed_items"}
PANEL_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "panels")


def load(path: str) -> dict:
    """The mix file, checked for its form (not yet against a cache)."""
    with open(path, encoding="utf-8") as f:
        mix = json.load(f)
    groups = mix.get("groups") if isinstance(mix, dict) else None
    if not groups or not isinstance(groups, list):
        raise ValueError(f"{path}: needs a non-empty list \"groups\"")
    names = set()
    for g in groups:
        if not isinstance(g, dict):
            raise ValueError(f"{path}: every group is an object")
        unknown = set(g) - KEYS
        if unknown:
            raise ValueError(f"{path}: group {g.get('name')!r} has unknown keys {sorted(unknown)}")
        name = g.get("name")
        if not name or not isinstance(name, str) or name in names:
            raise ValueError(f"{path}: group name {name!r} missing or used twice")
        names.add(name)
        share = g.get("share")
        if not isinstance(share, (int, float)) or not share > 0:
            raise ValueError(f"{path}: group {name} needs a share > 0")
        w = g.get("writers")
        if w == ALL_BUT_PANEL:
            if not g.get("panel"):
                raise ValueError(f"{path}: group {name}: \"{ALL_BUT_PANEL}\" needs \"panel\"")
        elif not (isinstance(w, list) and w and all(isinstance(x, str) and x for x in w)):
            raise ValueError(f"{path}: group {name}: writers is a list of names or \"{ALL_BUT_PANEL}\"")
        if not isinstance(g.get("exclude", []), list):
            raise ValueError(f"{path}: group {name}: exclude is a list of names")
        for k in ("val_real_items", "val_composed_items"):
            if k in g and not (isinstance(g[k], int) and g[k] >= 0):
                raise ValueError(f"{path}: group {name}: {k} is a whole number >= 0")
        if "special_share" in g and not (isinstance(g["special_share"], (int, float)) and 0 <= g["special_share"] < 1):
            raise ValueError(f"{path}: group {name}: special_share is between 0 and 1")
    return mix


def panel_writers(extra: list[str] = ()) -> dict:
    """writer -> panel file, for every panel in data/panels/ and the panels
    named in `extra`: the writers a shared base must not train on (their
    adapters are tested on it)."""
    out = {}
    for p in sorted(glob.glob(os.path.join(PANEL_DIR, "*.json"))) + list(extra):
        for w in panel.writers(p):
            out.setdefault(w, p)
    return out


def resolve(mix: dict, brush_cache: str | None) -> list[dict]:
    """The groups with their writers spelt out: [{name, share (scaled to add
    up to 1), writers, special_share, val_real_items, val_composed_items}].
    Raises ValueError for a writer that is in two groups, a BRUSH writer
    without a cache or one the cache lacks, or a group left empty."""
    total = sum(float(g["share"]) for g in mix["groups"])
    out, seen = [], {}
    for g in mix["groups"]:
        if g["writers"] == ALL_BUT_PANEL:
            if not brush_cache:
                raise ValueError(f"group {g['name']}: \"{ALL_BUT_PANEL}\" needs --brush-cache")
            gone = set(panel.writers(g["panel"])) | set(g.get("exclude", []))
            writers = [w for w in brush.writers(brush_cache) if w not in gone]
        else:
            gone = set(g.get("exclude", []))
            writers = [w for w in dict.fromkeys(g["writers"]) if w not in gone]
        for w in writers:
            if brush.is_writer(w):
                if not brush_cache:
                    raise ValueError(f"group {g['name']}: {w} is a BRUSH writer: give --brush-cache DIR")
                if not brush.has_writer(brush_cache, w):
                    raise ValueError(f"group {g['name']}: the BRUSH cache has no writer {w}")
            if w in seen:
                raise ValueError(f"writer {w} is in group {seen[w]} and in group {g['name']}")
            seen[w] = g["name"]
        if not writers:
            raise ValueError(f"group {g['name']} has no writers left")
        out.append({"name": g["name"], "share": float(g["share"]) / total, "writers": writers,
                    "special_share": g.get("special_share"),
                    "val_real_items": g.get("val_real_items", VAL_REAL_ITEMS),
                    "val_composed_items": g.get("val_composed_items", VAL_COMPOSED_ITEMS)})
    return out


def text_key(text: str) -> str:
    """How two line texts are compared: lower case, single spaces."""
    return " ".join(text.lower().split())


def panel_texts(panels, brush_cache: str | None) -> set[str]:
    """The texts (text_key) of the held-out lines of every BRUSH writer of
    these panel files.  BRUSH writers copied one shared list of prompts, so
    the panel's 360 test lines are only 66 different sentences, and about 22 %
    of the other writers' lines say exactly one of them.  A shared base that
    trained on those sentences would know the test texts (other hands, same
    words), while the pretrained base never saw them; so they are left out of
    every mix (hw/train.py load_mix).  Nothing of the texts is stored: only
    how many lines were left out."""
    if not brush_cache:
        return set()
    out = set()
    for path in dict.fromkeys(panels):
        for w in panel.load(path)["writers"]:
            if not (brush.is_writer(w["writer"]) and brush.has_writer(brush_cache, w["writer"])):
                continue
            text = {i.id: i.text for i in brush.load_writer(brush_cache, w["writer"], drills=True)}
            out |= {text_key(text[i]) for i in w["held_out"] if i in text}
    return out


def panels_named(mix: dict) -> list[str]:
    return [g["panel"] for g in mix["groups"] if g.get("panel")]


def allocate(n: int, shares: list[float]) -> list[int]:
    """n items split by shares (largest remainders; adds up to n exactly)."""
    raw = [n * s for s in shares]
    out = [int(r) for r in raw]
    for k in sorted(range(len(raw)), key=lambda k: (out[k] - raw[k], k))[:n - sum(out)]:
        out[k] += 1
    return out
