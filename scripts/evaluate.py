"""How good is a model?  A fixed, repeatable set of measurements.

    python scripts/evaluate.py runs/v8/best --out runs/v8/eval

Everything is measured on free-running samples at the app's default setting,
written piece by piece exactly as the app does it (hw/page.py: split_pieces),
that is on what the writer actually sees, not on likelihood (which mostly
follows how narrow the predicted spread is, see hw/train.py):

  first_try      share of pieces that came out sound at the first attempt
  drift          share of first attempts whose pen slid below the line
  word_shift     share of words the layout has to move more than 0.3 x-heights
                 to set them on the line
  dots           dot strokes set as a share of what the texts call for
                 (i, j and two per umlaut); capital umlauts separately
  final_stop     share of sentences ending in "." whose dot was written
  delivered      after the retries of the app (up to three attempts, up to six
                 while the best one is sound and only lacks dots, best one
                 kept; hw/sampling.py: TRIES, TRIES_FOR_DOTS): share of pieces
                 still faulty, share still lacking a dot, mean attempts
  breakdown      share of first attempts that skipped a character, did not
                 finish (the stop rule never fired), or came out with an absurd
                 number of points per letter (hw/sampling.py); "drift" above
                 is the fourth reason a piece fails
  clean_stop     share of first attempts that finished and drew at most
                 CLEAN_TAIL points after the window had reached the end of the
                 text (tail_points: their median)
  speed          points per letter of the first attempts, and that over the
                 points per letter of the real lines (the preparation matches
                 these to the base model): above 1 the pen moves slower than
                 the hand it learnt
  size           stroke height and ink length per letter, generated / real;
                 height_ratio compares the height of whole lines (5 to 95 %
                 of the points), which unlike the stroke height does not
                 depend on how many letters one stroke joins
  style          ascender ratio, width per character, slant, word gap, pen
                 lifts per letter: generated minus real, same texts
  same_text      how much the ink length varies when one text is written
                 several times (pieces of a page should match in size)

Other writers (docs/SPEC.md 3.2): with --brush-cache (a BRUSH writer b<number>)
or --panel FILE --pool N the real lines are named, not split off: a model's own
held-out lines (meta held_out_line_ids), prepared with the same fit as its
training (meta few_shot.train_line_ids, or every other line), or for a model
that never saw the writer (an unadapted base) the panel's held-out lines,
prepared fitted on the first N lines of the panel's pool.  The measurements on
the German texts are the same; "style" and the two ratios then compare with
that writer's real lines.

    python scripts/evaluate.py RUN/best --brush-cache DIR --writer b12
    python scripts/evaluate.py artifacts/base --brush-cache DIR --writer b12 --panel data/panels/brush12.json --pool 50

It prints one JSON object, writes it to <out>/metrics.json and draws sheets to
look at.  Numbers of two models are comparable when both were evaluated with
the same seeds; the spread between seeds of one model is reported too.
"""
import argparse
import json
import os
import sys

import numpy as np
import torch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # the repo root, for "hw"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))                    # the other scripts

from hw import brush, dataset, page, panel, prep  # noqa: E402
from hw.config import MAIN_WRITER  # noqa: E402
from hw.ink import Ink, contact_sheet  # noqa: E402
from hw.model import BIAS_MODES  # noqa: E402
from hw.sampling import Synthesizer, expected_dots  # noqa: E402
from hw.train import load_corpus_inks  # noqa: E402
from compare import style_stats  # noqa: E402
from umlaut_check import TEXTS as UMLAUT_TEXTS, dots as count_dots  # noqa: E402

COMMON = [
    "Heute ist ein schöner Tag.", "Wir sehen uns morgen in der Schule.", "Kannst du mir bitte helfen?",
    "Das Wetter wird am Wochenende besser.", "Ich habe den Bus leider verpasst.", "Viele Grüße und bis bald!",
    "Der Kuchen steht auf dem Tisch.", "Hast du die Hausaufgaben gemacht?", "Wir treffen uns nach dem Training.",
    "Meine Schwester kommt später nach.", "Bitte denk an den Schlüssel.", "Das war wirklich eine gute Idee.",
    "Am Abend lese ich noch ein Buch.", "Die Kinder spielen draußen im Garten.", "Ruf mich an, wenn du Zeit hast.",
    "Das Fenster lässt sich nicht öffnen.",
]
RARE = [
    "Treffen um 14:30 Uhr am Bahnhof", "Zimmer 204, 3. Stock, Tür 7", "Gesamt: 126 € + 19 % Steuer",
    "Quittung Nr. 5890 vom 17.03.", "Yoga, Xylophon und Quiz am Mittwoch", "Jahr 2026: Urlaub in Venedig?",
    "Preis: 9,99 € (nur heute!)", "Clara, Emil, Nora und Otto kommen.", "Kapitel 12, Seite 348 bis 351",
    "Lies \"Der Zauberberg\" bis Freitag.", "The quick brown fox jumps over it.", "Rechne: 48 + 37 = 85",
]
CAPITAL_UMLAUTS = ["Ärger im Ölhafen", "Über Österreich nach Ägypten", "Äpfel, Öl und Ölfarbe", "Übung und Ärger",
                   "Ölkanne, Äste, Übermut", "Ärzte aus Österreich"]
REPEAT = ["Wir sehen uns morgen", "Das Wetter wird am Sonntag"]
PROSE = [
    "Im Bewusstsein seiner Verantwortung vor Gott und den Menschen, von dem Willen beseelt, als gleichberechtigtes "
    "Glied in einem vereinten Europa dem Frieden der Welt zu dienen, hat sich das Deutsche Volk kraft seiner "
    "verfassungsgebenden Gewalt dieses Grundgesetz gegeben.",
    "Der Parlamentarische Rat hat festgestellt, dass das Grundgesetz in der Woche vom 16. bis 22. Mai 1949 durch die "
    "Volksvertretungen von mehr als zwei Dritteln der beteiligten deutschen Länder angenommen worden ist.",
    "Liebe Oma, vielen Dank für das schöne Paket zum Geburtstag. Ich habe mich riesig darüber gefreut, vor allem über "
    "den Kuchen und die Bücher. In der Uni läuft es gerade ganz gut, nächste Woche schreiben wir die erste Klausur.",
    "Am Wochenende fahre ich mit Freunden an die Ostsee, hoffentlich spielt das Wetter mit. Wir wollen zelten, "
    "grillen und abends am Strand sitzen. Wie geht es dir und dem Garten? Blühen die Rosen schon?",
    "Einkaufen: Brot, Butter, Käse, sechs Eier, Äpfel, Joghurt und Zahnpasta. Termin beim Zahnarzt am Donnerstag "
    "um 15:30 Uhr nicht vergessen. Die Vorlesung über Quantenphysik fällt morgen aus.",
]


def pieces_of(texts):
    """The texts cut into the pieces the app writes, and for every text the indices of its pieces."""
    flat, index = [], []
    for t in texts:
        ps = [p for para in page.split_pieces(t) for p in para]
        index.append(list(range(len(flat), len(flat) + len(ps))))
        flat += ps
    return flat, index


# A piece "stops cleanly" when it finished and drew at most this many points
# after its window reached the sentinel: about one letter at the density the
# preparation calibrates to (26 points per letter).  First attempts of models
# that pass the check at 90 % and more draw 9 to 12 points there (median;
# 90th percentile 17 to 43), the weak cursive b102 32 (90th percentile 145).
CLEAN_TAIL = 26


def to_xh(ink, xh_model):
    """Generated ink in x-heights with the baseline at y = 0 (it starts wherever the first letter starts)."""
    pts = np.column_stack([ink.points[:, :2] / xh_model, ink.points[:, 2]])
    a, b, _ = prep.baseline(ink.copy(points=pts, kind="line"))
    pts[:, 1] -= a * pts[:, 0] + b
    return ink.copy(points=pts)


def stroke_heights(ink):
    return [float(np.ptp(ink.points[s, 1])) for s in prep.stroke_slices(ink.points) if s.stop - s.start >= 4]


def points_per_letter(ink):
    return len(ink.points) / max(len(ink.text.replace(" ", "")), 1)


def line_height(ink):
    """Height of a line in its own units: 5 to 95 % of the heights of its points."""
    y = ink.points[:, 1]
    return float(np.percentile(y, 95) - np.percentile(y, 5)) if len(y) else float("nan")


def stop_stats(inks) -> dict:
    """How the first attempts ended (hw/sampling.py: Synthesizer._finish meta)."""
    has = lambda i, reason: any(p.startswith(reason) for p in i.meta["problems"])
    tails = [i.meta.get("tail_points") for i in inks if i.meta["finished"] and i.meta.get("tail_points") is not None]
    return {"skipped": float(np.mean([has(i, "skipped") for i in inks])),
            "unfinished": float(np.mean([not i.meta["finished"] for i in inks])),
            "points_fault": float(np.mean([has(i, "points/char") for i in inks])),
            "clean_stop": float(np.mean([bool(i.meta["finished"]) and i.meta.get("tail_points") is not None
                                         and i.meta["tail_points"] <= CLEAN_TAIL for i in inks])),
            "tail_points": float(np.median(tails)) if tails else float("nan")}


def ink_per_letter(ink):
    p = ink.points
    d = np.hypot(*np.diff(p[:, :2], axis=0).T)[p[:-1, 2] < 0.5]
    return float(d.sum()) / max(len(ink.text.replace(" ", "")), 1)


DOT_LENGTH = None     # the model's own dot length (meta dot_max_length), set in main; None = the fixed rule


def dot_rate(written, texts) -> float:
    """Dots set as a share of what `texts` call for.  The expected dots are
    counted on the texts as written, not as the model's alphabet normalises
    them: a model without umlauts (the pretrained base writes 'a' for 'ä') has
    missed those dots, and counting them on its own text (10 dots instead of
    86 for the umlaut texts) would make it look better than any model that
    writes umlauts.  For a model with the full alphabet both counts are the
    same.  A piece gets credit for at most the dots its own text calls for."""
    found = (lambda i: count_dots(i, 1.0)) if DOT_LENGTH is None else (lambda i: count_dots(i, 1.0, DOT_LENGTH))
    return (sum(min(found(i), expected_dots(i.text)) for i in written)
            / sum(expected_dots(t) for t in texts))


def style_summary(per_seed: list[dict]) -> tuple[dict, dict]:
    """The style differences (generated minus real) averaged over the seeds,
    and their spread between seeds: with one seed a style difference between
    two models can be noise."""
    keys = per_seed[0]["style"]
    gone = {k for k in keys if any(m["style"][k] is None for m in per_seed)}
    mean = {k: None if k in gone else round(float(np.mean([m["style"][k] for m in per_seed])), 3) for k in keys}
    sd = {k: None if k in gone else round(float(np.std([m["style"][k] for m in per_seed])), 3) for k in keys}
    return mean, sd


def real_sheet_allowed(args) -> bool:
    """real_vs_model.png shows the writer's real lines and their texts: never
    for a BRUSH writer (they may not leave the machine, docs/SPEC.md 3.2),
    and not with --no-real-sheet."""
    return not (args.no_real_sheet or brush.is_writer(args.writer))


def named_real_lines(syn, args, base_stats, token):
    """The real lines of another writer (--brush-cache, --panel): (lines, what
    goes into metrics.json about them, the report of their preparation).

    Lines the model has trained on never count: with --panel, a model trained
    on this writer must have held out every one of the panel's held-out lines,
    and a model whose base trained on the writer (a shared base, meta mix or
    base_writers) is refused (the evaluation stops).  The preparation is the
    training's own: the same calibration and line-size modes, fitted on the
    same lines; so a model trained on the writer with --panel must be
    evaluated with its own --pool."""
    meta = syn.meta
    own = meta.get("writer") == args.writer and bool(meta.get("held_out_line_ids"))
    fs = meta.get("few_shot")
    if args.panel:
        train_ids, held = panel.lines(args.panel, args.writer, args.pool)
        seen = set(meta.get("base_writers") or []) | set((meta.get("mix") or {}).get("writers") or {})
        if not own and meta.get("writer") == args.writer:
            seen.add(args.writer)
        if args.writer in seen:
            sys.exit(f"{args.model_dir} (or the base it started from) has trained on {args.writer}: it cannot be "
                     "tested on that writer's panel lines")
        if own:
            trained = (set(fs["train_line_ids"]) if fs
                       else set(held) - set(meta["held_out_line_ids"]))        # without a limit: all but its held-out
            leak = sorted(set(held) & trained)
            if leak:
                sys.exit(f"{args.model_dir} has trained on held-out lines of the panel: {leak[:5]}")
            # the real lines must be prepared with the training's own fit: the same panel lines and the same N
            margs = meta.get("args") or {}
            if (meta.get("held_out_from") != "panel" or margs.get("pool") != args.pool
                    or set(meta["held_out_line_ids"]) != set(held)):
                sys.exit(f"{args.model_dir} was trained on {args.writer} with other lines than --panel {args.panel} "
                         f"--pool {args.pool} (held out: {meta.get('held_out_from')}, pool {margs.get('pool')}); "
                         "evaluate it with its own --pool, or without --panel")
        source = "panel"
    elif own:
        held, train_ids, source = meta["held_out_line_ids"], (fs["train_line_ids"] if fs else None), "model"
    else:
        sys.exit(f"{args.model_dir} was not trained on {args.writer}: name its lines with --panel FILE --pool N")
    # a model trained on all but its named held-out lines was fitted on every other recording it read: read
    # the same ones (for BRUSH and every limited run that is lines only, without older datasets)
    margs = (meta.get("args") or {}) if source == "model" else {}
    opts = dict(fetch=not args.no_fetch, writer=args.writer, legacy=not margs.get("no_legacy", True),
                lines_only=margs.get("lines_only", True),
                calibration=meta.get("calibration", "letters"), line_size=meta.get("line_size", "blend"),
                brush_cache=args.brush_cache)
    if meta.get("resample", "time") != "time":          # the real lines resampled as the model's training lines were
        opts["resample"] = meta["resample"]
    if source == "model" and train_ids is None and meta.get("held_out_from") is None:
        # trained without named lines: dataset.split held these out and the preparation saw every line
        inks, report = load_corpus_inks(args.cache, base_stats, token, **opts)
    else:
        inks, report = load_corpus_inks(args.cache, base_stats, token, limit_ids=train_ids, held_out_ids=held, **opts)
    real = [i for i in inks if i.kind == "line" and i.id in set(held)]
    info = {"real_lines_from": source, "fit_lines": len(train_ids) if train_ids is not None else None}
    return real, info, report


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("model_dir")
    ap.add_argument("--out", default=None, help="folder for metrics.json and the sheets (default: <model_dir>/eval)")
    ap.add_argument("--bias", type=float, default=0.4, help="the app's default legibility setting")
    ap.add_argument("--bias-mode", choices=BIAS_MODES, default="both",
                    help="both = the bias sharpens the mixture weights and narrows the spread (the app); spread = "
                         "it narrows the spread only (hw/model.py: SynthesisNetwork.sample)")
    ap.add_argument("--dot-length", type=float, default=None, metavar="XH",
                    help="check and count dots with this longest dot (x-heights) whatever the model's meta says: "
                         "scores a model trained without hw.train --dot-rule writer under that writer's own rule")
    ap.add_argument("--seeds", type=int, default=3)
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--base", default="artifacts/base")
    ap.add_argument("--writer", default=MAIN_WRITER)
    ap.add_argument("--threads", type=int, default=0)
    ap.add_argument("--no-fetch", action="store_true")
    ap.add_argument("--brush-cache", default=None, metavar="DIR",
                    help="a cache of scripts/brush_prepare.py: --writer b<number> is that BRUSH writer")
    ap.add_argument("--panel", default=None, metavar="FILE",
                    help="with --pool N: compare with the panel's held-out lines of --writer, prepared fitted on the "
                         "first N lines of its pool (for a model not trained on this writer, e.g. the base)")
    ap.add_argument("--pool", type=int, default=None, metavar="N")
    ap.add_argument("--no-real-sheet", action="store_true",
                    help="leave out real_vs_model.png, the sheet with the writer's real lines and their texts "
                         "(for output that leaves the machine: BRUSH lines may not, docs/SPEC.md 3.2)")
    args = ap.parse_args(argv)
    if args.brush_cache and not brush.is_writer(args.writer):
        ap.error(f"--brush-cache reads BRUSH writers: give --writer b<number>, not {args.writer!r}")
    if not args.brush_cache and brush.is_writer(args.writer):
        ap.error(f"--writer {args.writer} is a BRUSH writer: give --brush-cache DIR")
    if args.brush_cache and not brush.has_writer(args.brush_cache, args.writer):
        ap.error(f"--brush-cache: {args.brush_cache} has no writer {args.writer}")
    if (args.panel is None) != (args.pool is None):
        ap.error("--panel and --pool go together")
    if args.panel is not None:
        try:
            panel.lines(args.panel, args.writer, args.pool)
        except (OSError, ValueError) as e:
            ap.error(f"--panel: {e}")
    if args.threads:
        torch.set_num_threads(args.threads)
    out = args.out or os.path.join(args.model_dir, "eval")
    os.makedirs(out, exist_ok=True)

    syn = Synthesizer.load(args.model_dir)
    global DOT_LENGTH
    if args.dot_length is not None:
        syn.meta["dot_max_length"] = args.dot_length
    DOT_LENGTH = syn.meta.get("dot_max_length")
    mode_dots = {} if DOT_LENGTH is None else {"dot_max_length": DOT_LENGTH}
    # tries=None: the app's retries (Synthesizer.write's default policy)
    mode = {} if args.bias_mode == "both" else {"bias_mode": args.bias_mode}
    write = lambda texts, seed, tries=1: [to_xh(i, xh_model)
                                          for i in syn.write(texts, bias=args.bias, seed=seed, tries=tries, **mode)]

    # the writer's real lines: always the lines-only corpus, so that every model is compared with the same lines
    with open(os.path.join(args.base, "stats.json")) as f:
        base_stats = json.load(f)
    token = os.environ.get("HF_TOKEN") or os.environ.get("HUGGINGFACE_ACCESS_TOKEN")
    chosen = {}
    if args.brush_cache or args.panel or syn.meta.get("held_out_from"):
        # named lines: another writer, a panel, or a model trained with named held-out lines (--held-out-ids,
        # --panel) whose lines dataset.split below would not find
        real, chosen, fit_report = named_real_lines(syn, args, base_stats, token)
        real_trained = 0
    else:
        inks, _ = load_corpus_inks(args.cache, base_stats, token, fetch=not args.no_fetch, writer=args.writer,
                                   lines_only=True)
        _, val = dataset.split(inks)
        real = [i for i in val if i.kind == "line"]
        # A run with another split (--no-legacy, --limit-lines) has trained on some of these lines; it records the
        # lines it held out (meta held_out_line_ids), and only lines held out in both count.  Older models record
        # none: all of them count, as before.
        held = syn.meta.get("held_out_line_ids")
        real_trained = 0
        if held:                                   # (--train-all holds out nothing: then all of them, as before)
            kept = [i for i in real if i.id in set(held)]
            if kept:
                real_trained, real = len(real) - len(kept), kept
    # generated ink -> the writer's x-heights.  A model that never saw the writer (the base, or a shared base of
    # other writers, whose xh_model is a median over them) gets the one the preparation fitted on the writer's
    # lines, as an adapter run on them would start with; so every model is measured at the same scale.
    trained_on_writer = syn.meta.get("writer") == args.writer and bool(syn.meta.get("held_out_line_ids"))
    in_mix = (syn.meta.get("mix") or {}).get("writers", {}).get(args.writer)
    if in_mix:                             # a shared base that trained on this writer: the writer's own value, not the median
        xh_model = float(in_mix["xh_model"])
        chosen["xh_model_from"] = "mix"
    elif "xh_model" in syn.meta and not (chosen and not trained_on_writer):
        xh_model = float(syn.meta["xh_model"])
    else:
        xh_model = float(fit_report["xh_model"]) if chosen else float("nan")
        chosen["xh_model_from"] = "fit"
    if not np.isfinite(xh_model):
        sys.exit(f"{args.model_dir} has no xh_model (an unadapted base?): give --panel FILE --pool N")

    norm = syn.charset.normalize
    groups = {"common": COMMON, "rare": RARE, "umlauts": UMLAUT_TEXTS, "prose": PROSE}
    texts = [norm(t) for g in groups.values() for t in g]
    flat, index = pieces_of(texts)
    bounds = np.cumsum([0] + [len(g) for g in groups.values()])
    in_group = {name: [k for t in range(bounds[j], bounds[j + 1]) for k in index[t]] for j, name in enumerate(groups)}
    caps_flat, _ = pieces_of([norm(t) for t in CAPITAL_UMLAUTS])
    drifted = lambda i: any(p.startswith("drift") for p in i.meta["problems"])

    seeds = list(range(args.seeds))
    per_seed = []
    sheets = {}
    for seed in seeds:
        m = {}
        first = write(flat, 100 + seed)
        ok = np.array([i.meta["ok"] for i in first])
        m["first_try"] = float(ok.mean())
        for name in ("common", "rare", "prose"):
            m[f"first_try_{name}"] = float(ok[in_group[name]].mean())
        m["drift"] = float(np.mean([drifted(i) for i in first]))
        m.update(stop_stats(first))
        m["points_per_letter"] = float(np.median([points_per_letter(i) for i in first]))
        m["points_per_letter_ratio"] = m["points_per_letter"] / float(np.median([points_per_letter(i) for i in real]))
        shifts = []
        for i in first:
            st = page.straighten(Ink(i.points, text=norm(i.text), kind="line", source="generated"))
            shifts += [abs(level) for w, level in page.levelled_words(st) if len(w.text) >= 3]
        m["word_shift"] = float(np.mean(np.array(shifts) > 0.3))
        uml = [first[k] for k in in_group["umlauts"]]
        m["dots"] = dot_rate(uml, UMLAUT_TEXTS)                    # counted on the texts as written (dot_rate)
        caps = write(caps_flat, 200 + seed)
        m["dots_capital_umlauts"] = dot_rate(caps, CAPITAL_UMLAUTS)
        stops = [i for i in first if i.text.endswith(".")]
        m["final_stop"] = float(np.mean([dataset.has_final_period(i.copy(kind="line")) for i in stops]))
        best = write(flat, 100 + seed, tries=None)
        m["delivered_faulty"] = float(np.mean([not i.meta["ok"] for i in best]))
        m["delivered_missing_dots"] = float(np.mean([i.meta["missing_dots"] > 0 for i in best]))
        m["attempts"] = float(np.mean([i.meta["attempt"] for i in best]))
        gen = write([r.text for r in real], 300 + seed, tries=None)
        g, r = style_stats(gen), style_stats(real)
        m["style"] = {k: (None if g[k] is None or r[k] is None else round(g[k] - r[k], 3)) for k in g}
        m["stroke_height_ratio"] = float(np.median(sum(map(stroke_heights, gen), [])) /
                                         np.median(sum(map(stroke_heights, real), [])))
        m["ink_per_letter_ratio"] = float(np.median([ink_per_letter(i) for i in gen]) /
                                          np.median([ink_per_letter(i) for i in real]))
        m["height_ratio"] = float(np.median([line_height(i) for i in gen]) / np.median([line_height(i) for i in real]))
        rep = []
        for text in REPEAT:
            lengths = np.log([ink_per_letter(i) for i in write([text] * 8, 400 + seed, tries=None)])
            rep.append(float(lengths.std()))
        m["same_text_spread"] = float(np.mean(rep))
        per_seed.append(m)
        if seed == 0:
            sheets = {"common": [first[k] for k in in_group["common"]], "rare": [first[k] for k in in_group["rare"]],
                      "umlauts": uml + caps, "prose": [first[k] for k in in_group["prose"]][:40],
                      "real_vs_model": [x for pair in zip(real, gen) for x in pair]}

    keys = [k for k in per_seed[0] if k != "style"]
    result = {"model": os.path.abspath(args.model_dir), "bias": args.bias, **mode, **mode_dots, "seeds": len(seeds),
              "epoch": syn.meta.get("epoch"), "val_real": syn.meta.get("val_real"), "sd_shift": syn.meta.get("spread_fit", syn.meta.get("sd_shift")),
              "pieces": len(flat), "lines_only": syn.meta.get("lines_only"), "real_lines_compared": len(real),
              "real_lines_left_out": real_trained, "writer": args.writer, **chosen}
    for k in keys:
        v = np.array([m[k] for m in per_seed])
        result[k] = round(float(v.mean()), 4)
        result[k + "_sd"] = round(float(v.std()), 4)
        if k == "tail_points" and not np.isfinite(v).all():       # a seed with no finished piece: no median
            result[k] = result[k + "_sd"] = None
    result["style"], result["style_sd"] = style_summary(per_seed)
    with open(os.path.join(out, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, indent=1, ensure_ascii=False)
    if not real_sheet_allowed(args):
        sheets.pop("real_vs_model", None)
    for name, group in sheets.items():
        colors = None
        if name == "real_vs_model":
            colors = ["black", "tab:blue"] * (len(group) // 2)
        contact_sheet(group, os.path.join(out, f"{name}.png"), colors=colors or ["tab:blue"] * len(group),
                      row_height=0.8, titles=[i.text for i in group])
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
