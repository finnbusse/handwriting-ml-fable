"""Fixed test panels: which lines of a writer a few-shot run may train on and
which it is scored on (data/panels/, docs/SPEC.md 3.2).

A panel file holds ids only -- writer names, style labels, line ids -- never
texts or ink (BRUSH may not go into the repository):

    {"writers": [{"writer": "b12", "style": "mixed", "note": "...",
                  "pool": [ids in drawing order], "held_out": [ids]}, ...]}

A run with N lines trains on the first N ids of the pool, so N = 20 is a
subset of N = 50 and every N of a writer is scored on the same held-out lines.

    from hw import panel
    train_ids, held_ids = panel.lines("data/panels/brush12.json", "b12", 50)
"""
from __future__ import annotations

import json


def load(path: str) -> dict:
    """The panel, checked: every writer has a pool and a held-out list, no id
    is on both sides, and no writer comes twice."""
    with open(path, encoding="utf-8") as f:
        p = json.load(f)
    seen = set()
    for w in p.get("writers", []):
        name = w.get("writer")
        if not name or name in seen:
            raise ValueError(f"{path}: writer {name!r} missing or listed twice")
        seen.add(name)
        if not w.get("pool") or not w.get("held_out"):
            raise ValueError(f"{path}: writer {name} needs a pool and held-out lines")
        both = set(w["pool"]) & set(w["held_out"])
        if both:
            raise ValueError(f"{path}: writer {name} has lines in the pool and held out: {sorted(both)[:5]}")
    if not seen:
        raise ValueError(f"{path}: no writers")
    return p


def writers(path: str) -> list[str]:
    """The panel's writer names.  A shared base model must never train on any
    of them: they are the writers its adapters are tested on."""
    return [w["writer"] for w in load(path)["writers"]]


def entry(path: str, writer: str) -> dict:
    for w in load(path)["writers"]:
        if w["writer"] == writer:
            return w
    raise ValueError(f"{path} has no writer {writer!r} (it has {', '.join(writers(path))})")


def lines(path: str, writer: str, n: int, tune: int = 0) -> tuple[list[str], list[str]]:
    """(the first n ids of the writer's pool, the held-out ids).

    With `tune` k > 0 the held-out side is instead the LAST k lines of the
    pool, and n may be at most len(pool) - k: for choosing a learning rate or
    a budget without ever looking at the panel's held-out (test) lines."""
    w = entry(path, writer)
    top = len(w["pool"]) - tune
    if tune < 0 or top < 1:
        raise ValueError(f"--tune {tune}: the pool of {writer} has {len(w['pool'])} lines")
    if not 1 <= n <= top:
        raise ValueError(f"--pool {n}: the pool of {writer} has {len(w['pool'])} lines (1 to {top}"
                         + (f" with --tune {tune}" if tune else "") + ")")
    if tune:
        return list(w["pool"][:n]), list(w["pool"][-tune:])
    return list(w["pool"][:n]), list(w["held_out"])


def scoring_fit(path: str, writer: str) -> list[str]:
    """The lines a fixed scoring preparation of the writer is fitted on: the
    whole pool.  It never contains a held-out line and does not depend on N,
    so held-out scores of every N, method and base of the writer are taken on
    the same points (scripts/panel_study.py: heldout_fixed)."""
    return list(entry(path, writer)["pool"])


def writers_seen(meta: dict) -> set:
    """Every writer a model has trained on as far as its meta.json records
    it: its own writer, the writers of a shared base (mix.writers) and of the
    base it was started from (base_writers, hw/train.py --init).  A model may
    only be tested on a panel writer it has never seen except through its own
    adapter run on the pool lines."""
    seen = set(meta.get("base_writers") or [])
    seen |= set((meta.get("mix") or {}).get("writers") or {})
    if meta.get("writer") and meta.get("writer") != "mix":
        seen.add(meta["writer"])
    return seen
