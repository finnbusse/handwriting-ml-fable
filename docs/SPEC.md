# Handschrift – technical specification

One writer's handwriting as a model: type text, get pen strokes in that hand.
This file is the contract between the parts of the system. German is the UI
language; code, comments and docs are English.

## 1. Parts

```
recordings (Hugging Face datasets)
   legacy sets (words, digits, 17 lines)  +  finnbusse/handwriting-fable (new, hwline/v1)
        │  hw.sources -> hw.prep -> hw.dataset      (clean, size-normalise, resample, compose lines)
        ▼
fine-tuning (hw.train)   pretrained Graves network (MIT weights) -> the writer's hand
        │  hw.export                                 (model.bin float16 + model.json)
        ▼
web app (web/, static, no backend)
   Erfassen  : record lines with the pen -> upload to handwriting-fable
   Schreiben : text -> strokes, entirely in the browser -> SVG / PNG
```

## 2. Web app

Static files only, no build step, no framework, ES modules, no runtime CDN
imports (everything vendored; the app must work offline once installed).
Target: Chrome and Samsung Internet on an Android tablet with S Pen (landscape),
also usable on phones and desktop. Installable PWA.

```
web/
  index.html  styles.css  manifest.webmanifest  sw.js  icons/
  config.js                 repo names, app version
  js/main.js                boot, view switching (hash routes: #/schreiben #/erfassen #/training #/einstellungen)
  js/hf.js                  Hugging Face: sign-in, whoami, commit, private file download
  js/store.js               IndexedDB: outbox of recorded lines, settings, progress
  js/capture/recorder.js    raw pointer capture (no rendering, no policy)
  js/capture/hwline.js      build / validate an hwline/v1 record
  js/capture/qa.js          automatic checks on a finished line
  js/capture/view.js        the Erfassen screen
  js/generate/…             the Schreiben screen
  js/training/…             the Training screen (status from the model repo, runs on GitHub Actions via .github/workflows/retrain.yml; hw/progress.py has the format)
  js/engine/…               the network: JavaScript, or WebAssembly with SIMD (2.6)
  prompts/de-core.json      what the writer is asked to write
  model/                    model.json + model.bin (not in git; fetched from the model repo)
```

### 2.1 Hugging Face

| Thing | Repo | Visibility |
|---|---|---|
| new recordings | dataset `<user>/handwriting-fable` | public (the writer's choice; the app also works with a private one) |
| trained model  | model `<user>/handwriting-fable-model` (every version under `models/<id>/`, listed in `models/index.json`; the root is a copy of the newest; research versions are listed apart, offered in the app's model list and never the newest: with no other version the app uses the root model, and a research version only when the root holds none; see `hw/models.py`) | private |
| app            | static Space (app shell only: no data, no weights) | public |

`<user>` is the signed-in account (`/api/whoami-v2`), never hard-coded.

Sign-in, two ways behind one interface (`hf.js`):

1. **"Mit Hugging Face anmelden"** – OAuth with PKCE as a full-page redirect.
   Only available when the app runs on a Space with `hf_oauth: true`
   (`window.huggingface.variables.OAUTH_CLIENT_ID` is injected there);
   scopes `openid profile write-repos`.
2. **Token einfügen** – a fine-grained token pasted once (works everywhere,
   including localhost).

The token lives in `localStorage` with its expiry; a 401 clears it and asks
the user to sign in again without losing queued recordings.

Upload = one NDJSON POST per batch, plain `fetch`:

```
POST https://huggingface.co/api/datasets/<user>/handwriting-fable/commit/main
Authorization: Bearer <token>          Content-Type: application/x-ndjson
{"key":"header","value":{"summary":"Erfassung: 12 Zeilen"}}
{"key":"file","value":{"path":"raw/v1/<writer_id>/<session_id>/<prompt_id>__<id>.json","content":"<json text>","encoding":"utf-8"}}
…
```

One file per line; the path contains the line id, so a retried upload
overwrites instead of duplicating, the prompt id, so progress can be
restored from a file listing alone, and the writer id (the folder), so that
progress is told apart per writer. Several people may record on one device: a writer types a short
name once, `writer_id` is its slug (lowercase, ä/ö/ü/ß as ae/oe/ue/ss, other characters reduced to
`a-z 0-9 -`, at most 24 characters) and `writer_name` the name as typed; both are set on every record and a stored
line keeps its writer. No writer is built into the app. At most 25 lines per commit. Lines are
written to IndexedDB *before* any upload attempt and are never deleted from
the device. A line is `queued` until its commit answers 2xx (`sent`), and
counts as safe (`verified`) only once it shows up in a complete listing of
`raw/v1`; a line that a complete listing does not contain goes back to
`queued` and is uploaded again (same path, so nothing is duplicated). A
listing that fails or is cut off changes nothing. The settings screen says
how many lines are safe ("Alle 47 Zeilen sind sicher gespeichert.") and has
"Jetzt prüfen".

After the raw lines, in a separate best-effort commit, the app writes what
the Dataset Viewer shows: `preview/<writer>/<session>/<prompt>__<id>.png`
and that session's `metadata.jsonl` (columns as in
`scripts/rebuild_preview.py`, which can rebuild all of it at any time). A
failed preview never affects the raw lines. The outbox is flushed after every accepted line (debounced:
when 5 lines are waiting, when the session ends, when the app starts, when the
browser comes back online). If the dataset repo does not exist the app offers
to create it (`POST /api/repos/create`, `{"type":"dataset","name":"handwriting-fable","private":true}`).

**Meine Zeilen** (`#/zeilen`, `js/library.js`; reached from "N Zeilen geschrieben" on the
capture screen and from Einstellungen) lists the current writer's lines: a listing of
`raw/v1/<writer>` merged with the lines waiting on the device, newest first, in portions of
30 with lazily loaded images (the preview PNG, else drawn from the record). Every request
carries the token (the dataset may be private). Two actions, each one commit that touches
only that line's session:

- *Text korrigieren*: `text` changes, `prompt.text` stays, `text_edit {at, original, count}`
  is set; the raw JSON is overwritten at its path and that one row of the session's
  `metadata.jsonl` is replaced (other rows stay byte for byte). A line still waiting is
  only changed on the device.
- *Löschen* (after a confirmation): `deletedFile` for the raw JSON and the preview PNG
  (those a listing of the session shows), and `metadata.jsonl` without the row (deleted
  when it was the last row). On the device the line becomes a tombstone (state `deleted`):
  never uploaded again, not missing, waiting or safe, not written (its prompt comes back),
  not in the backup. Needs the network; a failure changes nothing.

Both run between upload/preview commits (`outbox.exclusive`); uploads re-read their lines
inside that lock and previews built before it are rebuilt. A failed listing keeps the
last complete one on screen. Only this confirmed delete ever sends a `deletedFile`.

### 2.2 Recording format: `hwline/v1`

Schema: `docs/schema/hwline_v1.schema.json` (+ example). One JSON object per
recorded line, columnar strokes (`x[] y[] t[] p[] tiltX[] tiltY[]`), raw and
unprocessed: unrounded CSS-px coordinates relative to the canvas, per-sample
`event.timeStamp`, pressure and tilt as delivered (0 is a legal value), the
pointer-up sample kept outside the arrays. All later processing happens in
Python and can be redone at any time, so the recorder never smooths, thins,
rescales or reorders anything.

### 2.3 Erfassen (capture)

Rules that come from measurements on this writer's earlier recordings:

- Pointer Events only: `pointerdown`, `pointerrawupdate` **and** `pointermove`,
  always iterating `getCoalescedEvents()`, de-duplicating by strictly
  increasing `timeStamp`. Never store predicted events.
- Pen only (`pointerType === "pen"`); finger touches are ignored and counted.
  A settings switch allows finger/mouse for testing; such lines are marked in
  `pointer.type` and are not used for training by default.
- `touch-action: none` on the canvas, `overscroll-behavior: none` on the page,
  no text selection, no context menu, no text inputs on the capture screen.
- One line per screen. The prompt is shown above the writing band in a neutral
  typeface. The baseline always sits at the same place (its y is stored).
- "Stift & Papier" (a button next to the toolbar, the same options in the
  settings; remembered per writer on the device): pen Fineliner (constant
  width), Füller (width follows smoothed pressure) or Bleistift (grey graphite,
  tone follows pressure); five ink widths 0.75–3 CSS px (default 1); paper with
  one baseline (default), ruled or squared at 28 CSS px; dark ink on a light
  sheet (default) or light on dark, independent of the app theme. A change
  mid-line redraws the strokes, never discards them. These options change only
  what is shown: the samples stay raw and identical (`js/capture/ink.js` draws,
  the recorder never sees the options); `guides` reports what was shown (`pen`,
  `ink_width_css`, `pressure_width`, `paper`, `spacing_css`, `scheme`,
  `extra_lines_y`/`extra_lines_x`, `display_changed`).
- Buttons sit outside the canvas and are ignored for 300 ms after a stroke
  (or an eraser contact) ends, so a resting pen never becomes a "stroke" or a
  click; during that time they do not look pressed either. A button pressed
  by a touch while another touch rests on the screen (a palm) is ignored, and
  only that contact's click. Instant actions (Rückgängig, Wiederholen,
  Radieren and its bar) have no double-activation lock: every tap does
  exactly one step.
- Flow: write → **Fertig** → confirm screen shows prompt and ink side by side
  ("Genau so geschrieben?") → **Ja, weiter** / **Nochmal** / **Zurück zum
  Blatt** (back to writing with the line and its history kept, e.g. to erase
  a flagged stroke). No auto-advance. Skip prompt (comes back later).
- The toolbar is one row of fixed height at every width, every button at least
  48x48. `view.js fitTools()` measures it and, only as far as needed, tightens
  the spacing, drops the labels of the rarer buttons, then all tool labels, and
  on a phone puts Überspringen, Stift & Papier and Vollbild behind **Mehr**.
- Removing writing. Rule: **removing never reorders, new strokes always go at
  the end.** The model learns strokes in the order they were written, and that
  order must follow the text; so a stroke can never be rewritten in place.
  - **Rückgängig** takes back the newest step, **Wiederholen** (icon only)
    does it again. One history per line covers every stroke, every erase and
    **Löschen** (whole line); writing a new stroke empties Wiederholen. It
    lives in memory only and ends with the line (new prompt, Nochmal, skip,
    pause, writer switch), or when the sheet moved while the line was empty.
  - **Radieren** ("back to here"): the toolbar row turns into
    [Abbrechen] status [Entfernen] at the same height. A pen tap (or slide)
    on a stroke chooses it and everything written after it; those strokes are
    marked red and the status says how many. Nothing goes before **Entfernen**;
    Abbrechen changes nothing; Rückgängig brings an erase back. A stroke that
    `qa.js` calls a stray mark (tiny, far from all ink) goes on its own.
    Eraser contacts are never recorded or counted. A miss while nothing is
    chosen says so and that Abbrechen goes back to writing. Holding the S Pen
    side button (or using the eraser end) while touching the writing opens a
    temporary eraser there; held over empty paper it does nothing special (the
    stroke is recorded and flagged `button_pressed`), and the next contact
    without the button closes the temporary eraser and writes. In finger mode a
    pen contact takes the eraser over from a resting palm, as when writing.
  - Removing only takes strokes out of the array: what stays keeps every
    sample and timestamp, `t` stays strictly increasing, and new strokes come
    after the last stored `t`. Timestamps are never shifted, so after a stray
    first stroke was removed on its own, `t = 0` (and `t0_epoch_ms`) belongs
    to that removed stroke: the first stored `t` is then above 0 and
    `removed_t` starts at 0. When the line becomes empty its time base and
    the recorder's anomaly counters start over (both come back with the
    strokes on Rückgängig); the counters `touch_ignored`, `non_monotonic`,
    `same_t_dropped` cover everything since the line was last empty, removed
    writing included, while `cancelled`, `button_strokes` and `pointer.api`
    come from the stored strokes. Removed strokes never reach the record;
    `edits` counts what happened (`undo`, `redo`, `clear`, `erase`,
    `erased_strokes`, `spot`) and `removed_t` holds the time spans of removed
    writing in the record's time base (strokes from an earlier time base,
    after a Löschen that was taken back, are moved into it).
  - Drawing: live ink goes straight onto the low-latency canvas; any other
    change of the sheet is composed off screen and shown with one
    `drawImage`, so no wiped or half-drawn sheet reaches the screen.
    Pictures of the sheet after every 8th stroke (the newest 3 and bare paper)
    keep undo short; an erase keeps the newest picture it made untrue, so
    taking the erase back does not redraw the whole line.
- Automatic checks before accepting (`qa.js`); a failed check shows a short
  German hint and suggests "Nochmal", but the writer may still accept (the line
  is then stored with `status: "flagged"` and the flags): stroke count outside
  0.4–2.0 per non-space character, a tiny stroke far from everything else,
  samples outside the canvas, `pointercancel`, pen button pressed, sample rate
  below 200 Hz (this writer's S Pen delivers about 480 Hz; 120 Hz means the
  browser is not passing on the intermediate samples), layout change during the line,
  a stroke added later well left of the ink before it (`late_stroke`: right
  edge more than max(30 px, 4 median stroke heights) left of the rightmost ink
  so far; dots and crosses right after a word stay well inside that).
- Sessions of 20 lines with a progress display; the writer can stop at any
  time and continue later on any device (progress = which prompt ids already
  exist in the dataset under this writer's folder + this writer's lines in the
  local outbox). Recording needs a current writer, asked for ("Wer schreibt?")
  on the start screen and changeable in the settings, never on the capture
  screen; switching starts a new session id. The capture screen shows the
  writer's name next to the progress, and the number of lines written
  instead of a total.
- Screen wake lock where available. Fullscreen only on request (a "Vollbild"
  button; the app never switches or locks the orientation by itself), and
  everything fits with the browser bar visible. Entering or leaving fullscreen
  during a line pauses it like any other layout change. Failures of these must
  never block recording.

### 2.4 Prompts

`web/prompts/de-core.json`, set `de-core@6`, 3302 prompts: 3252 in 163 blocks
(the last block has 12 lines), then 50 starter sentences in block 0:

```json
{"set": "de-core@6", "streams": {"eszett": [["de-core-2808", "de-core-2880"]], "rows": [["de-core-2881", "de-core-3252"]], "starter": [["de-core-3253", "de-core-3302"]]},
 "prompts": [{"id": "de-core-0001", "text": "…", "lang": "de", "block": 1}, …]}
```

The app shows prompts block by block, lowest block first and in file order
inside a block, and tracks progress by prompt id, so an id keeps its text for
ever. `block` is the position in the file, (position − 1) // 20 + 1, except
for the starter sentences, which have block 0.

- Only characters of the model alphabet (`hw/charset.py`, `DEFAULT_CHARSET`).
- 18–40 characters per line (the tablet shows one line; training cuts lines
  into word groups of at most ~27 characters, so longer lines are fine).
- Natural everyday German the writer would really jot down (notes, lists,
  dates, times, short messages, school, free time, food, weather, little
  thoughts, direct speech), some English lines, no real persons, no personal
  data, nothing awkward to write.
- History: ids 0001–0800 are de-core@2 with unchanged texts (snapshot
  `data/prompts/de-core@2.json`, checked against git). Positions 1–160
  (blocks 1–8) are exactly those of de-core@2 and stay frozen (all written).
  Ids 0801–2807 are the lines of
  `data/prompts/additions.txt` (grouped by category) in file order, minus the
  ones that duplicate or nearly duplicate an earlier prompt (same text ignoring
  case and punctuation, nearly the same words, or nearly the same characters).
  Ids 0001–2807 in the order of de-core@4 (snapshot `data/prompts/de-core@4.json`,
  checked against git) are the main sequence.
- Two streams are woven into the main sequence from position 161 on (ids in
  `streams`, so training can tell rows from sentences):
  - ß sentences, ids 2808–2880: the 73 lines of `data/prompts/eszett.txt`
    (ordinary sentences with ß; the recordings held 29 ß in all), in file order.
  - Word rows, ids 2881–3252: the 372 lines of `data/prompts/rows.txt`, 3–6
    unrelated words or numbers each, in file order. Training cuts a row into its
    words; they replace about 1,400 older single-word recordings in an older
    hand. The first rows pack capital umlauts and ß densely.

  In every block after the frozen ones, slots 3, 7, 11, 15 and 19 hold the next
  rows and slots 5 and 13 the next ß sentences while each stream lasts (rows up
  to position 1647, ß sentences to 885); all other slots hold the main sequence
  in its order. Removing the stream entries gives de-core@4 exactly. Stream
  lines are checked for alphabet, length and exact duplicates; ß sentences also
  for near-duplicates. Published ids keep their text, so no stream line is
  moved, changed or removed (de-core@5 checked against its snapshot and git
  commit, de-core@6 against its git commit once published); a new line goes at
  the end of its file and takes the next free id (3303 on), added as a further
  range of that stream in `streams`. The variety rules below apply to the main sequence;
  per block (number rows count as digit-heavy) at most four digit-heavy lines,
  six lines with digits and two English lines hold in the woven blocks too.
- Starter sentences (de-core@6), ids 3253–3302: the 50 lines of
  `data/prompts/starter.txt` in file order, appended after position 3252 with
  block 0, so a new writer starts with them and a writer in the main sequence
  gets them next. Positions 1–3252 are de-core@5 exactly (snapshot
  `data/prompts/de-core@5.json`, checked against git). Ordinary sentences of
  35–40 characters, checked like ß sentences (also against the word rows). The
  first 20 lines hold each capital umlaut 2 times, each of ä ö ü ß 4 times,
  j q x y 2 times, every digit 2 times, every other capital once, `. ,` 4 times,
  `? !` 2 times and `: ; - ( ) " '` once; all 50 hold Ä Ö Ü, j q x y and every
  digit 6 times, ä ö ü ß 12 times, every capital 3 times, `. ,` 4 times, `? ! :` 5 times,
  `; - ( ) " '` 3 times and `€ % & + = / @ #` once; ß stands in at least 8
  lines, Ä, Ö and Ü each in at least 5, a digit in at least 15
  (`STARTER_MIN`, `STARTER_LINES` in `check_prompts.py`). The capture screen
  calls block 0 "Startsätze" (progress, block-done screen and its own first dot);
  it does not count towards the goal of 5 blocks. Every per-block rule and
  statistic below ignores block 0.
- Blocks 1–2 alone contain every lowercase and uppercase letter incl. ä ö ü ß
  Ä Ö Ü, every digit at least 3 times, and `. , ! ? : - ( ) " '`.
- From position 161 on the main sequence (de-core@4) serves three goals:
  - Focus: its positions 161–220 are rich in what the trained model writes
    worst (Ä Ö Ü T at a word start, the 'über' family, Q X Y C J j, ä ü, every
    digit, the scarce signs; minimums `FOCUS` in `build_prompts.py`), 221–420
    at half that rate, and neither below what de-core@3 offered there.
  - Coverage: rare character pairs come early, and the rarest characters
    (Ä Ö Ü % € C E L N O Q V X Y) follow a schedule: two more per block until
    each has been offered 30 times (counted from position 1; by about position
    440 in the main sequence, 570 in de-core@5, where Ä Ö Ü get there by 261),
    then the rest spread evenly. While Ä, Ö or Ü is below 30 every block
    contains it and at least 3 capital umlauts; afterwards no two blocks in a
    row are without one (this holds in the woven blocks too).
  - Variety: never two neighbours of the same category (additions carry
    one; for de-core@2 lines: English, digit-heavy, direct speech, list-like,
    plain sentence) or with the same first word; at most one digit-heavy line
    (3+ digits) among any four neighbours and at most four per block; at most
    two English lines per block; every block of the main sequence has at least
    two lines of ≤ 28 and two of ≥ 37 characters (rows are mostly long: 10 woven
    blocks miss it, block 9, the writer's next after the starter sentences, has no short line).
- Positions 161–220, the writer's next 60 prompts after the starter sentences (39 of the main
  sequence, 15 rows, 6 ß sentences) hold ß in 18 lines, Ä/Ö/Ü at a word start in
  16/16/17, Q 6, X 5, Y 6, C 7, J 7. The 21 stream slots cost signs that rows do
  not carry: `# & ' * €` 2 times, `/ @` once, `%` not at all (de-core@4 had 3
  each there); X has only two rows.
- `scripts/build_prompts.py` rebuilds the main sequence deterministically from
  the snapshots and `additions.txt`, compares it with `de-core@4.json`, weaves
  in the ß sentences and rows, compares the result with `de-core@5.json` and
  appends the starter sentences; `scripts/check_prompts.py` verifies all of the above
  and prints a coverage table per 100 prompts (`--reproduce` also rebuilds and
  compares byte for byte).

### 2.5 Schreiben (generate)

Two things on the screen: the sheet, and below it the line where the text is
typed. The sheet is always there and fills the height; without a model it
says why and what to do. Between the two sits one quiet row: what is going on
(left) and three tools (right): **Nochmal** (same text, new random sample),
**Stil** (opens in place, so the sheet stays in view while it changes) and
**Speichern**. "Schreiben" turns into "Abbrechen"
while the pen is running. Ctrl/Cmd + Enter writes.

**Stil** holds the look of the page, with the same words and the same pens
as the capture sheet (`capture/ink.js`: samples, pressure, widths, tones,
grain; a finished word is stroked as one path per tone or width, not piece by
piece: 1 311 instead of 101 799 calls for an A4 page in Bleistift): Stift
(Fineliner, Füller, Bleistift), Strichstärke (five steps, relative to the x-height),
Größe, Papier (Blanko, Liniert, Kariert; the text baselines sit on the
lines) and Farben (dark on light, light on dark); "Erweitert" adds
Lesbarkeit, Zeilenabstand and Tinte. Generated strokes carry no pressure, so
Füller and Bleistift take it from the pen's speed. Until the writer changes
something here, the page looks like their capture sheet. None of these
options runs the network again. Speichern exports what is shown (PNG, SVG,
copy) or the ink alone on a transparent background ("Ohne Papier").

Long text is wrapped into lines; each line is generated in word groups of at
most ~27 characters that are placed on a common baseline with the writer's own
word spacing (`gap_xh` in `model.json`). Lesbarkeit (bias) regenerates;
size and line spacing only lay the finished pieces out again; ink only redraws.
The sheet and the pages are drawn by a worker (`paint-worker.js`, the canvases
handed over with `transferControlToOffscreen`; without it on the main thread):
the writing animation redraws only the box of the word being written. The
sheet's ink is a stack of strips 512 device px tall, so a frame hands the
compositor the strip or two the pen is in, not the whole sheet; the paper
canvas grows by half at a time. Ink and paper hold at most 16 Mpx each; past
that the ink is drawn again at a lower resolution.

The paint worker proves itself before any canvas is handed over (a canvas once
handed over can never be drawn on by the page again): it answers a probe (its own
small OffscreenCanvas, a 2d context, a drawing) within 8 s (+1 s grace; 3 s was too
short for a freshly started Firefox on a slow machine, seen once on a runner), and until
then every call waits in order. No answer, an `error` or `messageerror` event or a
"not ok" ends it: everything is drawn on the main thread. While it draws, the same
events, a drawing step that throws inside the worker (caught there and reported) or
a flush or check not answered within 5 s (+1 s; each list it reports drawn starts
the wait anew) mean it is lost: it is ended, every
canvas it had is replaced in the page by a fresh one (same class, style,
attributes), and both views draw everything again from their own state (`onLost`),
so what is written stays, a running pen goes on, pause and Fortsetzen still work and
open flushes resolve. Once a visit, after the first text in each mode is written out
(and the pen is done), an arrival check asks the worker what it drew (its canvases
drawn down to at most 256 px) and draws the page's canvas elements down the same
way: a part the worker clearly drew on (8 px or more) that the page reads back as
empty, also on two more looks 0.6 s and 2 s later and with the worker asked again
whether it still has that ink, means the frames do not reach the page;
it falls back as above and is remembered on the device (`localStorage
hw.paintLost`), so the next visit draws directly from the start. Neither side judges
where a 4 × 4 test canvas does not read back exactly (Firefox resistFingerprinting
adds noise or blanks), an empty text never gets there, and a hidden tab is not
judged; nor is a drawing cleared, resized or dropped between the worker's look and
the page's (a new text started): then the next text is checked. Later texts, and a
text stopped with Abbrechen or Anhalten, only flush (still answering?). Firefox 155
(Playwright's build) reads a handed-over canvas back through `drawImage` as drawn
(once, after the page had stalled for 10 s, one read came back blank between reads
with ink: hence the three looks);
with resistFingerprinting or fingerprinting protection the 4 × 4 test fails and
nothing is judged (`browser_check.cjs` checks in every browser and Firefox setting
that a healthy worker is kept). Tested in Chromium with a worker script that cannot
load, one that never answers, one that dies while the pen writes (Zettel and Seite),
while paused and before Abbrechen, one whose drawing step throws, and one that
answers but draws nothing; after each fallback the sheet equals the sheet drawn
whole (`tests/web/test_hardening.cjs`).

A text with no piece finished and no word from its engines for 60 s
(`engine-client.js: STALL_MS`; an engine reports every 100 ms while it computes, so a
long piece of up to 6 attempts on a slow device does not count) says "Das Schreiben kommt nicht voran.
Brich ab und versuch es noch einmal." (Seite: "Halte an …"); the engines that hung
are replaced after that run, so the next text or "Fortsetzen" starts with new ones.
An engine whose worker died is replaced before the next text on the quick sheet.

When the engine cannot start, the card says "Das Modell konnte nicht gestartet
werden." with "Nochmal versuchen"; where the browser has no module workers (probed
with a one-line module in a worker: the constructor does not throw in Firefox before
114, the script fails afterwards) it says instead "Dieser Browser ist zu alt zum
Schreiben. Bitte aktualisiere Firefox auf Version 114 oder neuer oder nimm einen
aktuellen Chrome oder Edge." without a retry. There is no engine on the main thread.
The UI typeface (Instrument Sans, OFL) is bundled in `web/fonts/`.

### 2.5.1 Seite: layout and PDF (`js/generate/document.js`, `pdf.js`)

The page mode writes a typed text onto A4 pages (210 × 297 mm, portrait). All
geometry is in millimetres, y down, from the top left corner.

- Paper: **Liniert** – a line every 8 mm from 24 mm down, the last one at least
  12 mm above the edge (33 lines), across the full width. **Kariert** – a 5 mm
  grid centred on the page (lines at y = 1, 6, …), writing on every second grid
  line (10 mm, 26 lines from 26 mm); the margin x = 20 mm is a grid line.
  **Blanko** – no ruling, the lines of Liniert. Margins 20 mm left, 15 mm right.
- Letter size: x-height = 0.16 / 0.18 / 0.21 × the line distance (Klein /
  Mittel / Groß; 1.44 mm on lines, 1.8 mm on squares for Mittel). Chosen by
  looking at pages and counting neighbouring lines whose ink touches: this
  hand's tops reach a median 3.5 x-heights above the baseline within a piece and
  its descenders 1.5. On a lined page of prose 0.25 touched on 16 of 36 line
  pairs, 0.21 on 12 of 31, 0.18 on 4 of 28 (three lined pages: 12 of 75).
- Text: one newline = a new line, an empty line = one empty line, trailing empty
  lines dropped. Paragraphs are cut into pieces (`layout.js: splitPieces`); piece
  i is written with seed `pieceSeed(seed, i, version)`, so the result does not
  depend on how many workers write or in which order; `version` counts rewrites.
- Layout: each written piece is straightened and cut into levelled words
  (`layout.js`); if its gaps are unclear, a looser cut is tried and kept only if
  the word widths fit their texts. Words flow greedily, ragged right; gaps inside
  a piece as written (clamped as on the quick sheet), between pieces the writer's
  gap (`gap_xh`) drawn per piece. Words `wordLevel` leaves alone (1–2
  characters, or bottoms more than 1.5 xh off) are set on the line by their own
  letter bottoms (`sitLine`, up to 2.5 xh); a piece with a word still more than
  0.5 xh off the line, a word reaching above 5 xh, or a long stroke lying more
  than 1 xh above the line is flagged (`flags`; 3 of ~200 test pieces) and the
  page mode writes it once more. A line starts at the margin ± at most 0.5 mm
  (sd 0.2 mm). A word wider than a line is scaled down onto a line of its own.
  Pages break when their lines are used up; an empty line never opens a page.
  Layout random numbers come from the document seed and the piece index only.
- Even letter size: every piece gets an estimate of its log letter size,
  0.85 × log(pen-down ink length / expected length of its characters) + 0.15 ×
  (log stroke size − what its text explains). On 322 real pieces scaled by a
  known factor (4-fold by line) its error is 0.136 (stroke size alone 0.220,
  ink alone 0.140), of which most is the real lines' own size (two pieces of one
  line: 0.085). A piece is pulled towards the median estimate of the first 12
  pieces (so nothing shown moves while the rest is written; the page mode takes the
  first 4, `pen.js: FIRST_PIECES`, so that its pen can start after one round of four
  engines: with the real model that puts the size within 2.8 % rms, at most 5.5 %, of
  what the whole text's median gives, 12 pieces within 1.9 %, at most 5.1 %) by
  0.7 of its deviation (cov with an independent x-height fit / variance, measured
  on 117 generated pieces), clamped to ×0.8–1.25; words of 4+ characters
  additionally towards their piece by 0.46 (clamped ×0.85–1.18). A rewrite keeps
  the document's median, so nothing before the rewritten piece moves. The
  effect is modest: an independent x-height fit per piece spreads by sd 0.133
  (log) without evening and 0.112 with it; letter size still varies by about
  ×1.5 between the 5th and 95th percentile of pieces.
- The layout is a plain object (a structured document adds to it, 2.5.3) `{ settings, page, geometry, typical, pages:
  [{ strokes: Float32Array[x, y, penUp…] per word in mm, words: [{ text, piece,
  word, line, x, width, baseline, box }] }], pieces }`. The screen
  (`render.js: drawDocumentPage`) and the PDF read the same object; pens, widths
  and colours are those of the quick sheet with the page's x-height as unit.
- PDF (`pdf.js`, written by hand, PDF 1.4): one page per document page, the
  paper colour on dark paper, the ruling (0.16 mm, the scheme's rule / faint
  colour), the ink as stroked paths with round caps and joins (Fineliner: the
  screen's curves as Béziers; Füller: 13 width steps; Bleistift: 8 tones as
  opacity with Darken / Lighten blending, no grain). Coordinates in pt, 2
  decimals; content streams deflated where `CompressionStream` exists. Title
  (UTF-16) and creation date in the info dictionary. An invisible text layer
  (render mode 3, Helvetica, WinAnsi with umlauts, ß, €, „ “ –, other
  characters `?`) holds the words as typed (`planDocument` keeps them beside the
  model's folded text) and puts every word on its baseline stretched to its width, with its space widened
  to the next word so text tools read whole lines; it can be switched off.
  The file is made a page at a time (`pdfParts`): a page's content is written, encoded and
  deflated before the next, the browser gets a turn between pages (`scheduler.yield`, else a
  message to the page itself: a background tab holds back timers), and the page objects
  are filled in at the end, so the objects keep the numbers and bytes of the whole-file
  writer before it (`pdf.test.mjs` pins the hashes of its files). The ink is converted for
  the file without being kept (`render.js`: `docWordXh` / `penGroups` with `cache: false`).
  In the browser the file is a Blob of these pieces, never one array; `pdfBytes` joins them
  (Node, `server/pages.mjs`).
  A text of 400 000 characters (about 415 pages, 133-197 MB) took 12-43 s in one block and
  up to 4 GB before; now its longest step is a page (Node: 0.1-0.2 s).

### 2.5.2 Seite: interface and workers (`js/generate/page-view.js`)

A switch above the sheet chooses **Zettel** (the quick sheet above, unchanged)
or **Seite**. Seite shows A4 pages fitted to the column, one under the other and
scrollable, and its own multi-line text field (typed, pasted or opened from a text
file; no length limit, see "Long texts" below). Stil is shared; in Seite it shows **Schrift** (Klein / Mittel /
Groß) instead of Größe, Papier is the page's own, Zeilenabstand is hidden;
Lesbarkeit is read when writing starts. "Erweitert" adds a switch for the PDF's
text layer. Mode, text, paper, letter size and the text-layer switch are stored
(`kv: generateMode`, `kv: page`); the written pages live until the tab is
reloaded.

- Layout (`styles.css`, `editor-tools.js`). From 900 CSS px wide (a tablet in
  landscape, a desktop) the page mode fills the window under the tab bar in two
  columns: the text field on the left over the full height (40 % of the width, 320–560
  px), scrolling inside itself; the pages on the right (at most 880 px wide, centred),
  scrolling inside their column; the page itself does not scroll. One bar runs under
  both: under the text a switch that hides it, Formatierung, the detected format (it
  wraps out of sight where the half is too narrow) and Schreiben / Anhalten at its right
  end; under the pages the status line, Stil, Teilen, PDF herunterladen. Formatierung
  and Stil open over their own half, above the bar, without moving anything, and scroll
  inside themselves; Stil there puts one option under the other where its half is
  narrower than 760 px. With the text hidden the pages are centred in the window and the
  bar keeps the switch and Schreiben; hidden or not is kept on the device (`localStorage
  hw.pageEditor`). Narrower (a tablet in portrait, a phone) the pages stay above and
  the text below; a switch at the end of the Formatierung row makes the field half the
  visible height over the whole width, Schreiben under it, and small again (kept too;
  while Stil or Formatierung is open the field is small, so Schreiben stays on screen), and a paste that overflows the small field
  while it has the focus makes it large by itself. Away from the keyboard the small
  field shows its first two lines.
- On-screen keyboard: it shortens the visual viewport, not the layout, so
  `editor-tools.js` reads `visualViewport` and sets `--pg-kb` (the height below what is
  visible) and `--pg-vh` (what is visible); the page mode ends above the keyboard, the
  large field is half of what is visible, the caret's line is scrolled back into the
  field, and on a phone and in the wide layout the Zettel/Seite switch steps aside while
  the keyboard is open.  A pinch zoom (`visualViewport.scale` above 1) is not taken for
  a keyboard.
  Schreiben stays on screen in both layouts (tested with a visual viewport of 420 px at
  1280 × 800 and 360 × 740, 960 px at 800 × 1280).  Only a change of the visible height
  counts (a pan of the visual viewport scrolls nothing); the caret's line is measured
  once per text, caret and field width, and in a text of more than 20 000 characters
  only from the start of its paragraph (the whole lines before it are measured in
  stretches of about 4 000 characters, each once, and kept while the field's width and
  font stay and no font has come in since).
- Long texts (`page-view.js`, `editor-tools.js`, `format-worker.js`): the field has no
  length limit (a paste of 400 000 characters is tested: taken whole, kept in `kv: page`
  and whole again after a reload). Above 20 000 characters the detected format is read
  in a module worker (`format-worker.js`, the same reading as `source()`, the two held
  together by `tests/engine/format-worker.test.mjs`; without a worker on the page once
  it is idle), one question at a time, of those asked meanwhile only the newest, and an
  answer for a text or settings that changed since is not shown; every answer is kept
  with its text and settings, so the same again is not read again; a stored long text
  is not read on the page at start. Shorter texts are read on the page as before. The
  field is not laid out whole to size it once it holds more than 20 000 characters (it
  stands at its highest), nor in the wide layout (it fills its column there). Spell
  checking is off above 100 000 characters and on again below. One edit can fire many
  input events in one task (Chromium: one per line of a keyboard's multi-line text);
  the field is sized and the buttons set at the first and once after the last.
  "Textdatei öffnen" (a file icon; wide: at the right end of the Zettel/Seite row over
  the text, gone while the keyboard is open; narrow: after Formatierung; hidden with the
  text) opens `.txt`, `.md`, `.tex` or any `text/plain` file and puts its text in place
  of the field's, as one input event (`insertFromPaste`), the caret at the start: UTF-8
  (a BOM dropped), UTF-16 with its BOM, otherwise Windows-1252; a file with a NUL byte
  (not text) or of more than 2 MB (a log picked by mistake would be kept and hold every
  start) is refused with a sentence in the note line. Over a text in the field it asks
  first ("Text ersetzen?", Behalten focused, Escape keeps), and Strg+Z takes the file's
  text back (the editor's own undo, below).
- Mark tools: one slim row of quiet words that scrolls sideways, the end that runs on
  out of sight fading out (wide: under the field;
  narrow: in the status row's place while the text has the focus, so it takes no line
  from the text). Überschrift, Liste, Kästchen, Merkkasten and Mitte act on every line
  the selection touches; kräftig, unterstreichen, markieren and Farbe on the selection
  (spaces at its ends left out, each line on its own, a list marker or heading never
  inside) or, at a caret, on its word (none: an empty pair with the caret inside); in
  Markdown a selection that starts or ends inside a word takes the whole word, because
  markup.js reads a mark only at a word's edge. `*` and `**` are read together (`***…***`
  is both) and written out flat again, so a tap never nests or cuts one star mark in
  another; in LaTeX a group is found by counting its braces. Pfeil and Datum are put in
  after the selection, with a space either side. A second tap takes a mark
  off (a pair just put in at the caret too); Kästchen goes empty → ticked → none, Farbe
  rot → blau → grün → none. Markdown (and Automatisch on a text read as Markdown) gets
  `# `, `- `, `- [ ] `, `> `, `{mitte} `, `**…**`, `*…*`, `==…==`, `[…]{rot}`, `->`,
  `{datum}`; LaTeX gets `\section{…}`, `\item `, `\item[$\square$] ` /
  `\item[$\checkmark$] `, `\begin{framed}`, `\begin{center}`, `\textbf{…}`,
  `\underline{…}`, `\hl{…}`, `\textcolor{red}{…}`, `$\rightarrow$`, `\today{}`; "Nur
  Text" has no row. Every change goes in through the browser's own editing
  (`execCommand('insertText')` on the part that changed), so it fires the same input
  event typing does and Strg+Z takes it back; the focus and the on-screen keyboard stay
  in the text. Only a change whose lines times the field's characters exceed 30 million
  (a tool over many lines of a long text: Chromium fires an input event per line of an
  inserted text, each costing about as much as the whole field, so that is about a second
  on a desktop) goes in with `setRangeText` and one input event instead. That leaves the
  browser's undo of no use, for this change and all before it (Chromium keeps its steps,
  where an undo does nothing and a redo puts old text in again), so the editor keeps the
  last ten such changes itself: Strg+Z takes one back, Strg+Umschalt+Z or Strg+Y puts it
  in again, while the text is as it left it; the browser's own undo and redo are let
  through only while the text is as the browser's editing left it, and not back past a
  script's change. The text operations are pure functions (`applyTool`, `listKey`), tested
  in Node.
- Keys: on a list or check-list line Tab and Shift+Tab move it one level in or out (two
  spaces, at most two levels in; a line that cannot move leaves Tab its meaning); Enter goes on with the list (the next number or
  letter, an empty box after a ticked one, the same indent and box) and on an empty item
  ends it; Enter on a row of a box goes on with the box the same way. Shift+Enter is a
  plain line break; Strg+Enter writes. Enter is taken as an edit (`beforeinput`), so
  on-screen keyboards behave the same.

- Workers: `engine-client.js: createEnginePool`, hardwareConcurrency − 1, at
  most 4, 2 with deviceMemory ≤ 4 and 1 with ≤ 2; each worker holds its own
  copy of the model, read on its own thread from one Blob of `model.bin`.
  With Rechenkern Schnell each worker also holds the kernel's 14.8 MB (2.6), so
  the pool sized this way needs 15 MB more at 2 GB of deviceMemory (one engine),
  30 MB at 4 GB (two) and at most 59 MB above that (four).
  Pieces are handed out in text order (the pen writes in that order, so the
  engines work ahead of it); piece i always gets
  `pieceSeed(seed, i, version)`, so one worker and several write identical pages
  (tested). A rewrite goes ahead of the queue. A piece that fails is tried once
  more; an engine whose worker died is replaced by a fresh one (at most
  `size` + 1 times within 5 minutes, `RENEW_WINDOW_MS`, and `size` + 1 times
  since a piece last came out, then dropped: over a run of hours a death now and
  then is always made good, and a worker that dies on every piece, however
  slowly, stops the run), so one crash does not end the text (tested with a
  worker that dies). A piece that fails twice goes back once into the queue with
  its seed (the same ink when it comes), 2 × `size` pieces on and not at the end,
  as the pages stop at the first piece missing; the note says so at once ("Ein
  paar Wörter haben nicht geklappt. Ich versuche sie gleich noch einmal."). If
  it fails again the run stops at once (paused, as with "Anhalten") and the next
  one starts with new engines (tested).
- While writing, the pages show every piece from the start of the text up to
  the first unfinished one (`layoutDocument` stops there); the view follows the
  last line until the writer scrolls, and again once that line is back in view
  and the hand is off the page (see the pen below). Pages within one screen height of the
  viewport are drawn (each at most 8 Mpx), a page only with its new words while
  the text grows; a drawn page keeps its canvas when it scrolls away (three in
  all), so scrolling draws nothing; any other gives its memory back (its canvas made
  1 × 1: at 0 × 0 its last frame stayed). A page's canvas goes to the painter when it
  is first drawn, and the paint worker is sent at most two whole pages at a time, the
  next when it has drawn one, the nearest first, so a fling through a long text does
  not queue them up (tested on 62 000 characters). The piece picked for rewriting is a box
  laid over the page (CSS `mix-blend-mode`), not drawn. The status reads
  "schreibt … 26 von 79 · Seite 2 · noch etwa 2 Min." with a bar; the time left
  is (time so far / pieces done) × pieces left, shown once every worker has
  finished one piece; from 75 minutes on in hours, in the words of the
  training's time left ("noch etwa eineinhalb Stunden", "noch etwa 7 Stunden").
  While the workers write, the screen is kept on where the browser has a wake
  lock (asked for again when the page is shown again; let go once nothing is
  written). "Anhalten" stops all workers; what is written stays (below).
  Anything that throws on the way (the parse or the plan of an odd text, a
  worker that does not take the plan) says "Beim Schreiben ist etwas
  schiefgegangen. Bitte versuch es noch einmal." and goes to Diagnose; the
  button works again (tested).
- The pen ("Schreiben zeigen", a switch in Erweitert, stored with the page settings
  as `animate`; on by default, off while the system asks for reduced motion and the
  writer has not switched it on). The pages show only what the pen has written, in
  reading order (`pen.js: penOrder`): row by row, the words of a row left to right, a
  bullet or check box before its item, the tick after its box, an arrow in its place,
  an underline, strike or highlighter after the last of its words on the row, the
  heading's lines after the heading, a frame after the last row it holds, a rule in one
  stroke, a table's grid line by line before its cells, then the cells one after the
  other, row by row; a band is swept over its words and then drawn under them (a
  clipped region, as below). The stroke on its way is drawn up to the pen (the quick
  sheet's hold / unhold: its box kept and put back every frame); a finished stroke is
  drawn exactly as without the pen. Pace: at least 260 points a second (the quick
  sheet's); while the engines write, as fast as it must be to finish 1.8 s after the
  last piece at the rate measured in this run (what waits plus the pieces still to
  come at the points per piece laid out so far, over the time left), so it writes
  evenly instead of racing after each round of the engines; it gathers speed over
  about a second and slows down at once; once the last piece is written, the rest is
  on the page within 1.8 s. The pen rests where the next entry's pieces can still
  move (`settledPieces`): until the first 4 pieces have fixed the letter size
  (`FIRST_PIECES`; a text of fewer pieces: until all are written), before a box, a
  numbered list, a centred or right-aligned line, a line in parts or a table until all
  of it is written, and before a heading within four rows of a page's end (or before a
  table, a box or another heading) until the row after it is written: anywhere else
  that row fits on the page whatever it holds, so the heading cannot move to the next
  one. A mark before its text (a bullet, a check box, an arrow) waits for the first
  word after it. So nothing the pen wrote moves, and no place the pen stood at names
  other strokes in a later layout (checked in Node for pieces arriving in order and in
  shuffled rounds: a five-page document of 218 pieces, the format example, a table
  document, a three-page one and one with underline and highlighter runs across
  pieces: 0 of about 178 000
  places; a check box taken over by the next piece once its text came was the one case
  before the rule for marks); tested in the browser with one engine and pieces 250 ms
  apart. Its place is
  the piece of the entry and how many entries of that piece came before, so it survives
  a new layout. The entries are kept from one layout to the next from the first page
  that changed, and the pen keeps its place in them (`pen-entries.js`): a frame looks at
  the pages it draws and the entries around the pen, however long the text, and what it
  writes and shows is entry for entry what the earlier app's walk over all of them gave
  (checked in Node, also on 400 000 characters). The view follows the pen (also
  upwards, after an update) until the
  writer scrolls (a wheel, a finger moved on the page). It takes the following up again
  once the line being written is back in view, no finger is on the page and the
  scrolling has rested for 250 ms: whoever scrolls to the pen, or waits for it further
  down, is carried along from there, and the view never jumps to a pen that is out of
  it. Meanwhile a small round arrow sits in the middle of the view's lower edge (as a
  chat leads back to its newest line): it is there only while something is written
  live, the view has let go of the pen and the pen is out of view, points up or down
  to the pen, and a tap brings the view to the pen and follows it again; paused, it is
  gone. "Sofort zeigen" (beside Stil while the pen writes) shows the rest at
  once for this run; switching the pen off does the same. A page the pen left with
  strokes drawn out of their order is drawn whole once more when the pen is done, so
  the finished canvas is the page drawn whole, pixel for pixel (a page drawn whole is
  cleared first: the paper ends inside the last device row, 937.7 of 938 rows at
  663 px, and paper drawn over paper left that row darker); with the pen off the
  pages are drawn as before. A tap-rewrite with the pen on: the new ink of the piece is
  written by the pen; what moved with it is there at once. The PDF can be saved as soon
  as everything is written, also while the pen is on its way (the same bytes).
- Zoom: two fingers on the pages zoom them, from 50 % to 400 % (near 100 %: 100 %), and
  move them with the fingers; a trackpad's pinch or Ctrl + wheel does the same, and
  Safari's own pinch gestures zoom the pages, never the whole app. While the gesture
  lasts the pages are only scaled on the screen (a CSS transform, nothing drawn); when it
  ends they take the new width, the point under the fingers stays where it is, and the
  pages are drawn anew at the new size (sharp, within the page canvas's pixel limit). A
  pinch is no tap, and neither is a finger lifted just after one; a tap on a zoomed page
  picks its word as before. Wider than the view the pages scroll sideways too, and the
  view following the pen keeps the stroke's side in view as well (a new line brings it
  back to the line's start). Zoomed, a button with the zoom ("250 %") at the lower right
  of the view goes back to 100 %. Works while the pages are written and afterwards
  (tested in the browser with synthetic touches and Ctrl + wheel).
- Aktualisieren: once a document is shown and its text (or the format choice) has
  changed, the button says "Aktualisieren". The new plan's pieces are matched with the
  old one's by their text and their place among equal texts (the n-th "die Reise" to
  the n-th), and those written by the same model with the same Lesbarkeit keep their
  ink and their document seed; only the others go to the engines, and the document is
  laid out from kept and new ink together, exactly as one written anew from those inks
  (tested). The document before stays on the screen until the new one's letter size is
  fixed; with the pen, the kept ink is there at once and the pen writes the new pieces.
  An update stopped before anything of it is shown leaves the document before as it was;
  once shown, the new document stays and is paused. The same text again ("Schreiben")
  writes everything anew with a new seed. Kept ink is the previous
  document only: about 300 bytes of points per character (about 12 MB for 40 000
  characters, 120 MB for 400 000), on the page and again in the layout worker.
- Anhalten / Fortsetzen: while a run writes, the stop button says "Anhalten". It stops
  the engines (a piece on its way, also its second attempt in `writeChecked`, counts as
  not written) and the pen, which finishes the stroke it is on and rests; what is on the
  page stays as it is, and what the engines wrote ahead of the pen stays unshown. An
  engine that fails for good pauses the run too (its message stays). Paused, the status
  says "Angehalten · 12 von 21", the main button "Fortsetzen", and beside it "Neu
  schreiben" (everything anew, a new seed) is there only now. "Fortsetzen" goes on with
  the same run: its seed, its layout (letter size fixed from the first pieces) and its pen;
  only the missing pieces go to the engines, in text order. Since a piece's ink depends
  only on its seed and the letter size only on the first `FIRST_PIECES` pieces, a run
  paused at any moment, also several times or before its first piece, and continued gives
  the document of the same run never paused: the same canvas pixels and PDF bytes (tested,
  a plain text and a document with a list, a box, a line in parts and a table, pen on and
  off). With the pen, nothing appears on continue that the pen did not write. The text or
  the format edited while paused: "Aktualisieren"; another model or Lesbarkeit:
  "Schreiben", all anew, without "Neu schreiben" beside it. A paused document is a
  document: a tap rewrites a piece (by the pen, at once, also the piece it stopped in),
  the look and paper change, the PDF holds what is written (with the pen, also what
  it has not shown yet). The view does not move by itself while paused, not for a
  rewritten word either; "Fortsetzen" follows the pen again.
- Layout off the main thread (`pen.js: createLayouts`, a module worker; without one the
  same code runs on the page, and so does every layout once the worker fails, sends an
  unreadable message or leaves a layout unanswered past its deadline: 15 s, ten times
  the run's last answered round or 2 ms a piece, whichever is longest, since a layout
  costs what the document holds: 40 000 characters with lists, boxes and tables, 2 218
  pieces, 280-350 ms in Node; 400 000, 22 149 pieces, 1.4-2 s). After a failure of a worker
  that has answered, a document of more than 3 000 pieces is not laid out on the page while it
  is written: a new worker gets the runs again (plan, every piece the page holds, letter size),
  up to twice in a row (one that answers starts the count again); after that it is laid out on
  the page only while it is not written (every piece in, stopped, an engine failed), the pages
  shown while it is written staying as they are. A worker that fails before it ever answered
  (one that does not load) counts as none: every layout on the page, as before. The plan goes over once per run, each piece as it is written; the
  layout (at most one at a time, again afterwards if pieces came meanwhile) returns the
  document, the pen's order and the settled count; a page that came out as before is
  not sent again (the page keeps its object, so nothing about it is worked out again;
  the worker keeps two 32-bit hashes of each page sent to tell, not a copy), the strokes
  of the others are handed over; so are only the orders that changed, `doc.pieces` from
  its first changed entry, and none of what the page has in its plan. Measured on the five-page document with
  lists, boxes and a table (218 pieces): one layout takes 14-23 ms in Node and 85-90 ms
  on the page with the CPU slowed 4x. Written with one engine at CPU / 4 (a 4-core
  machine shared with other jobs), the app before had 40 tasks over 50 ms (longest
  119 ms, `layoutRich` and the hand-drawn lines on top); with the layout in the worker,
  the parse and the plan in tasks of their own and the pen on, no task over 50 ms and
  every frame within 34 ms while writing, updating and scrolling, Bleistift
  (`perf_write.cjs`).
- Tap to rewrite: a tap (pointer moving less than 10 px) within 3 mm (finger),
  2 mm (pen) or 1.5 mm (mouse) of a word marks its piece and shows
  "Neu schreiben" next to it, under or over the piece where it hides the
  fewest other words (opening Stil drops the mark); only that piece is written again with the next
  version of its seed, the typical size is kept, so nothing before it moves. A
  tap on empty paper or Escape drops the mark. A rewrite lost to "Anhalten"
  is named in the note.
- Paper and letter size lay the written pieces out again; pen, width, ink and
  colours redraw; a new text or Lesbarkeit needs "Schreiben". A newer model
  waits until nothing is being written.
- Drawn by keys: every stroke and highlighter band of a page has a key (its style and
  its exact first, middle and last points) and a box. A page draws its new strokes; where
  a stroke went or a band came (a frame growing with its box, an underline run getting
  longer, a rewritten piece and its neighbours) each such box (joined where they overlap)
  is drawn anew on its own, clipped to it: paper, ruling, bands, then every stroke that
  meets it. More than 40 % of the page: the whole page. A plain text (no `rich`) draws
  the whole page whenever anything on it went, as before: same pixels, tested against
  the earlier app in two looks. A document is laid out again at most once per frame
  while pieces arrive, not once per piece, and a round starts no sooner than the last
  one took after it ended (a long document's rounds no longer keep a core busy beside
  the engines; the round after the last piece is not held back, tested); with or without the pen, a plain text, a
  document with marks and a table give the same canvas and PDF bytes as the earlier
  app (the document with marks compared drawn whole, tested).
- Formatierung (`js/generate/format-help.js`): a quiet button under the Seite text field
  opens a panel in the style of Stil (one of the two at a time) that scrolls inside
  itself; Escape, a tap outside or the button close it, and focus goes in on opening and
  back to the button on closing. It shows `CHEAT_SHEET` of `markup.js` as a two-column
  list (what to type in monospace, what it gives; one column on a phone), the choice of
  format (Automatisch, Markdown, LaTeX, Nur Text; stored with the page settings,
  `format`, default auto; beside the button the detected format is named, nothing for
  plain text) and "Beispiel einsetzen", which puts a short page of school notes into the
  field and sets "Nur Text" back to Automatisch. On a filled field it first asks
  ("Text ersetzen" / "Behalten"); the replaced text comes back once with "Rückgängig" in
  the panel as long as the example is unedited (setting the field clears the browser's
  undo, and Android keyboards have none).
- "PDF herunterladen" (phone: "PDF") saves `handschrift-YYYY-MM-DD.pdf` from the
  same document object; "Teilen" appears only where the browser can share files.
  One PDF at a time: while it is made, the tool tapped counts the pages ("PDF … 12 / 300",
  phone: "12 / 300") and both tools wait; the file is kept for its document, look, text
  layer and title, so the other tool or a later tap uses it. Sharing needs the tap's
  activation (Chromium: about 5 s); when the PDF took longer (or a browser without
  `navigator.userActivation` refused the share after more than 1 s), "Teilen" becomes
  "PDF teilen", with a toast, and shares it at the next tap. Only while the file is the
  page's: when the document, look or text layer changed while it was made, the toast says
  so and "Teilen" stays; a later change, or writing, turns "PDF teilen" back. Chromium
  shares at most 50 MB of files (about 100-150 pages): a larger PDF is not shared, the note
  says so and points to the download.

### 2.5.3 Seite: documents with structure (`document.js`, `decor.js`, `pdf.js`)

Copied line breaks (`js/generate/unwrap.js`): a text copied from a web page, a
PDF or an e-mail keeps the line breaks of its source column (a law from
gesetze-im-internet.de: 70 characters), and a page row of this hand holds
about 55 characters, so every such line ran over by a word or two that stood
alone on a row. Before the text is parsed, `unwrapLines` joins such lines. A
break typed on purpose weighs more than a copied one: where the two look
alike, the break stays. Never joined to the line before: a line that starts
a block of its own (heading, list item, table row, fence, rule, alignment
mark, an enumerator like "(1)" or "a)", a change of quote marks), a numbered
line only as "1." or after the number before it ("3. Oktober 1990" is
running text), an entry ("Lisa: ...", "[18:02] Max: ...", "18:02 Max: ...",
"– Kommst du?") next to another entry; a line indented deeper than the text
of the line before. Never joined to the line after: a line ending in two
spaces, a backslash or `<br>`; a line indented more than the next one unless
it begins its block (the end of code or verse set in). The column is the
ninth decile of the lengths of the lines of at least 35 characters that have
a line after them and are no longer than 1.35 times their median, so that
neither a paragraph typed in one line nor a list of short lines hides it; a
line longer than 1.2 times the column was never wrapped. A line is full when
the first word of the next line would not have fitted behind it; in a column
of 50 or more also when it would not have fitted into 0.8 of the column and
the line does not end a sentence (a source in a proportional font wraps by
width). Below 50 only the first counts: verse of 35 to 46 characters a line
(Rilke's "Der Panther", "Herbsttag") passes 0.8 of its own column, and a line
under 50 fits a page row anyway. A line ending in a word split by a hyphen
before a small letter is always full. Not full: a line that does not end a
sentence before a line that starts one with a capitalised word such as
"Die", "Wir" or "The" (a heading, an entry); a greeting ("Liebe Anna, ...,")
as the first line of a block; a line that ends a sentence before a line
starting with a capital or a digit, unless that line goes on itself (a
paragraph, a heading, a page number, "Mit freundlichen Grüßen"). The text
counts as wrapped when the column is at least 35 characters, at least 3
lines are full, at least two thirds of the lines at least half the column
wide are, not more than half of the lines end a sentence (one sentence a
line, typed so), and some line after a full one starts with a small letter.
Then each run of full lines is joined only if one of its lines has a
sentence end inside it (not behind a number, a single letter as in "z. Hd.",
another dot as in the dot leaders of a table of contents, or a title like
"Dr."), its last line ends one, or it is a list item: a poem, a list or a
table typed one a line mostly has none of these. A run of two lines next to
a line typed in one go (longer than 1.2 times the column) stays too: that
block was typed line by line. A joined break becomes one space; a word split
by a hyphen is joined whole ("veran-kert": "verankert"), but the hyphen stays
before a capital or behind a capital or a single letter ("E-Mail",
"US-amerikanisch", "e-mail"), and so do hyphen and space before a link word
("Haus- und Gartenarbeit"); the quote marks of a joined quoted line go. The
text is joined again until nothing changes, so that a second call changes
nothing. Still wrong: a compound split at its own hyphen after two small
letters loses it ("well-known": "wellknown", "Ich-bezogen" after a small
letter); a paste with fewer than 3 full lines (one paragraph of three lines)
stays as typed; still joined are a paragraph whose last line is full and
ends a sentence to a following paragraph without an empty line between them,
a run of long lines whose only full stop is at its end, free verse in small
letters at a column of 46, and, beside a wrapped paragraph that makes the
text count as wrapped, a block of three long lines typed one a line (notes,
a to-do list), verse of 40 to 48 characters next to a column of 60, and a
verse or a quote that runs on over two lines ("bei mir,"/"dein Stecken").
LaTeX texts are not touched (a line break is a space there already). The
note line says "Kopierte Zeilenumbrüche zusammengeführt."; the switch
"Kopierte Zeilenumbrüche zusammenführen" in the Formatierung panel (on by
default, stored) turns it off.

`planDocument` also takes the document model of `markup.js` (`{ format, blocks:
[{ type, level, marker, align, box, lines: [[span]] }], notes }`); a string
behaves as before, and a document of plain paragraphs gives the same pieces,
seeds, positions and PDF bytes as its text (tested).

- Pieces: as for text, per typed line; a piece never crosses a block or a line.
  An arrow is a piece border unless a side of it has 3 characters or fewer:
  then both sides are one piece ("A -> B" is the piece "A B", "CO2 -> O2 und
  Wasser" one piece) and the layout places the written piece in two parts
  with the arrow between them (`piece.cuts`, the word indices where it is cut,
  and `piece.ats`; a line's items are `{ piece, from, to }` word ranges and
  `{ arrow }`). A run of words in one style (bold, underline, strike, highlighter,
  colour) of 4 or more characters gets piece borders of its own, so its
  decoration lands exactly even where the network's word gaps are unclear; a
  plain stretch of 3 characters or fewer between such runs joins the next piece
  (pieces that short write badly), so that border then relies on the word cut.
  Shorter runs stay inside a piece. Where a border falls inside a piece written
  as one (the cut failed), it is put at the clearest gap in the ink within 3 x-heights
  of where its letters should be (letter widths weighted: narrow i, l, t …,
  wide m, w); inside a word (`**Wort**.`) by the letter widths alone.
  `plan.stats` and `doc.stats` count runs, runs on piece borders, short runs
  inside pieces, and borders placed by `guessed` (gap) / `inWord`, and pieces
  written as one that had to be `cut` for an arrow or a label (`uncut` where
  one side would have held no ink: the arrow then follows the whole piece). On the
  proof documents (5 runs of 4+ characters out of 7 on borders in the lecture
  notes, 12 of 12 in the two-page text; one short run, cut cleanly) nothing
  had to be guessed.
- Blocks: heading 1 is written 1.45× larger, headings have a firmer stroke;
  heading 1 gets a double underline, heading 2 a single one, heading 3 none.
  A heading 1 that wraps puts an empty line between its rows (at 1.45× on
  8 mm ruling the rows' ink overlapped by up to 5 mm) and draws one line under
  each row, the double one under the last.
  An empty line before heading 1, before heading 2 unless it follows another
  heading, and after heading 1 (none at the top of a page). List items: level k indented (k − 1) × 4.2 x-heights;
  the bullet (dot, level 2 a dash) or check box sits at the indent, the text of
  every row of the item starts 3.6 / 6.0 x-heights after it (this hand's letters
  stand about 1.5 x-heights tall: 2.6 / 4.8 read as touching). A numbered item's
  label (it stays text) is written with the item's first words but placed on
  its own: at the indent, set on the line by the lowest point of its digits
  (`sitLine` reads the inner turns of a 3 or 5 as letter bottoms), and the
  text of every item of the list at that level, and of every later row, starts
  in one column, a word gap after the widest label. Where the label could not
  be cut off, the item hangs after it as written. Boxes (blocks with the same
  `box`): text 1.6 x-heights inside the frame, an empty line before and after;
  the frame runs 0.65 line pitches above the first row's and below the last
  row's middle of the writing (0.7 x-heights over the baseline), at least 0.6
  x-heights from the ink, with as much room above the ink as below, but never
  more than 1.25 pitches from those baselines. Centred and right-aligned rows are
  shifted after they are filled (±0.25 mm by eye). Rules take a row and are
  drawn at mid-letter height. Baselines stay on the ruling.
- Lines in parts (the school notebook's header: date left, title centred;
  name left, date right; subject, topic, class). Typed: `{mitte}` and
  `{rechts}` inside a paragraph or heading line split it into parts (at the
  start of a line they still align the whole line; a mark that would go back
  to the left, a repeated one, one after `\` or in code, and any in a list item
  stay as typed); `{datum}` anywhere is the date as written in a notebook,
  `26.11.2026` (`parseMarkup` option `today`); LaTeX: `a \hfill b` left and
  right, `a \hfill b \hfill c` left, centre, right (a third `\hfill` and any
  in a list item is a space). Model: spans with `part: 'center' | 'right'`
  (none = left) in that order; in a heading the centred part is the heading,
  else the left one, and the other parts' spans carry `body: true`. A line
  left with one part is an ordinary line (a leading mark: the block's `align`).
  Plan: a part border is a word and piece border; a part of 3 characters or
  fewer is written with its neighbour ("Erörterung 7b") and cut there again,
  as for arrows; the plan's line has `parts: true` and its items `part` /
  `body`. Layout: every part is first laid out as a line of its own alignment
  (left at the block's left edge, centre on the text width, right ending at
  the right edge, ±0.25 mm by eye); when each took one row and 3 letter widths
  of the writing (`PART_GAP`, measured on the parts' own words at body size)
  stay clear between them, they share one row and one baseline. A centred
  part is never moved off the middle to make room. A level-1 title that does
  not fit at its full size (1.45) is tried at 1.3, 1.15 and body size
  (`TITLE_FIT`) before the row is given up, the way a long title is written
  less large in a notebook: this hand writes "Die Weimarer Republik" 112 mm
  wide at full size and the date 32 mm, so on liniert (175 mm of text width)
  it shares the row at 1.15. Parts that fit at none of these sizes go onto
  rows of their own in reading order, each keeping its alignment, the title
  at full size, an empty line between a large title row and its neighbours. Body parts in a heading row are written
  at body size and stroke; the heading's underline (double for level 1) spans
  its part only; marks, highlighter and strike runs end at a part border. A
  line in parts is shown only once all its pieces are written. Text layer:
  the parts of a shared row on one line in reading order (`pdftotext -raw`,
  pypdf; `pdftotext` without `-raw` reads the wide gap as a column break).
- Tables. Typed: Markdown pipe tables (a header row, the delimiter row of
  `---` per column with `:` for left / centre / right, body rows; leading and
  trailing pipes optional; `\|` a pipe inside a cell; `<br>` a line break inside a
  cell; inline marks work in cells, block marks do not; the table ends at an empty
  line or a line without a pipe; a row with fewer cells is filled with empty ones,
  one with more adds columns, so nothing typed is lost). A line with pipes but no
  delimiter row, or one whose delimiter row has another number of cells, is text;
  a second delimiter row is dropped; past 64 columns the rest of a row goes into the
  last column, with a note.
  LaTeX: `tabular` (`tabular*`, `tabularx`, `tabulary`, `longtable`) with
  `l c r` (`p{…}`, `m{…}`, `b{…}`, `X` as `l`; `|`, `@{…}`, `>{…}` dropped; `*{n}{…}`
  repeated), rows split at `\\`, cells at `&`; `\hline`, `\toprule`, `\midrule`,
  `\bottomrule`, `\cline` … are read and dropped (the grid is always drawn in full),
  and a rule after the first row makes it the header; `\newline` breaks a cell's
  line; `\caption` inside a `\begin{table}` that holds a tabular is the table's
  caption wherever it stands (without one it stays text where it is typed, as
  before tables). What a table cannot show is written as lines of text, with a note: a table
  inside a list item or a box, merged cells (`\multicolumn`, `\multirow`), a table
  in a table; `array` (mathematics) stays text as before. Model: `{ type: 'table',
  columns: ['left' | 'center' | 'right'], rows: [{ head?: true, cells: [[span]] }],
  caption?: [span], lines }`, a cell a list of spans like a line, a break in it the
  span `{ text: '', br: true }`; `lines` are the rows' words (cells one space apart,
  then the caption) for code that reads only lines. Plan: one line per row (and one
  for the caption, `caption: true`), `head: true` on the header row, whose spans are
  written with the firmer stroke; every span, word and item carries its `cell` and
  `sub` (its text row inside the cell); a cell border and a break are piece and
  item borders. A cell of 3 characters or fewer is written with a longer neighbour
  and cut apart again by the layout (`cuts`, "1 Mathe"); between short neighbours
  (a timetable, a row of numbers, a row "| Ja |") it is written followed by a
  spare word, `Haus`, whose ink the layout drops (`spare: 1`, "Mo Haus"). Measured
  with the real model on 27 timetable cells × 10 seeds: the cell border lay in no
  real gap of the ink in 1 of 270 pieces with the spare word against 9 of 270
  pairs ("Mo Di"), and by eye 3-4 of 81 cells were misspelt against about 10 (the
  pairs wrote "3" as "ɔ", "En" as "tn", "Ek" as "Gh"); a whole run of short cells
  as one piece garbled the header on three of three seeds. A cut between cells
  must lie in a real gap (`CELL_GAP`, 1.5 x-heights: inside words 95 % of the gaps
  between strokes are under 1.15 and 99 % under 1.68, at word borders 95 % over
  1.89; every misplaced border seen, "D" | "iMi", "5M" | "Ma", "Fr1" | "0 C", lay
  under 1.45): `preparePiece` flags a table piece whose border gap is smaller or
  whose words do not come apart (`Zellgrenze …`), and the page writes it once more
  as it does any flagged piece. Only the table pieces of the document planned last
  are checked, so plain text and other documents are written as before. On 880
  short-cell pieces with the real model 52 were flagged and 1 of 890 borders stayed
  without a real gap after the retry (before: 15 of 570, unflagged). Layout (`TABLE_*`, `GRID_*`):
  a table is shown once all of it is written. Cells are written at 0.8 of body size
  (`TABLE_SIZE`), and the whole table at 0.9, 0.8 or 0.7 of that (`TABLE_FIT`)
  where its ink leaves too few rows room for a clear grid line: a row with no
  clear place for its line gets an empty ruled line more, and one such line in
  every fifth row weighs as much as writing 20 % smaller. at full size this hand's tall capitals and descenders fill the
  8 mm pitch (a piece reaches a median 3.5 x-heights up and 1.5 down), and on the
  liniert proof tables 23 of 56 grid lines came within 0.3 x-heights of the ink
  (21 words touched a line), at 0.85 14 (10), at 0.8 9 (5) – a person writes
  smaller in a table too. A number ("3", "12,50", "9,8") and a short word without
  a descender ("Mi", "mm", "C") sit on the line by the median of the lowest points
  of their strokes at least 0.5 x-heights tall: a comma's tail reaches below the
  line, and the letter-bottom reading of plain text took a hook at the top of an M
  or a C for a bottom and hung "Mi" and a unit 2 x-heights low. A
  column is as wide as its widest cell written on one row plus `TABLE_PAD` (one
  letter width of the table's own writing) at each side; the table starts at the
  left edge of the text and is never wider than it: then the columns narrower than
  an even share keep their width and the others share the rest evenly, by their
  width or its square root, whichever writes the table in the fewest rows (a word
  written smaller counts half a row), their words wrapping inside them (whole words;
  a word wider than its column is written smaller). Every text row of a cell is a
  row of the page on its ruling; a table row is as high as its tallest cell. Cells
  align as their column says: left a little after the line (±0.2 mm), right ending
  within 0.1 mm of the padding, centred ±0.15 mm. A horizontal grid line lies
  0.34 of the pitch under the baseline of the row above it (`GRID_SPLIT`), moved to
  where the fewest points of the two rows' ink come within 0.3 x-heights
  (`GRID_CLEAR`) or cross it, between 0.1 of the pitch under the upper row's last
  baseline and 0.4 above the lower row's first (`GRID_FROM`, `GRID_TO`), the
  nearest such place to 0.34; the top and bottom lines alike against their row;
  `doc.stats` counts the lines that could not keep that distance (`gridTouching`),
  the empty ruled lines added (`gridRoom`) and the tables written smaller
  (`gridFit`). On 16 proof documents with the real model no ink came closer than
  0.31 mm to a row line. The line under the header is drawn twice, 0.45 x-heights
  apart (`HEAD_GAP`): next to each other on proof pages the doubled line read as
  the header's line, a single firmer one (1.5× in Fineliner) was hardly told apart;
  where the header's ink leaves room for one line only, it is drawn once, firmer. Vertical lines run at the
  column borders from the top to the bottom line. An empty line above and below a
  table; a LaTeX caption is written centred under the table on the next row. A
  table row never splits across pages and the header row keeps the row after it;
  a table that does not fit goes on with its next row on the next page, the grid
  closed at the bottom of the first part and the top of the second; the header is
  not repeated. Drawn (`decor.js: rulerLine`): along a ruler, one stroke a line,
  straight (held within 0.12 x-heights of its course, the turn 0.05° sd), each end
  0.1 ± 0.14 x-heights past its mark (−0.12 … 0.45: more often over the crossing
  than short of it), seeded by the table's block, page and line, so no two lines
  are alike; drawn as ink of the chosen pen like every decoration (stroke kind
  `grid`; nothing new for the screen or the PDF). Words in cells are ordinary
  words: a tap rewrites their piece (`wordAt`, `pieceBoxes`; the columns follow the
  new ink), and the text layer holds the cells row by row in reading order, a
  wrapped cell's rows together before the next cell (words carry `trow` and `cell`).
  Per page `tables: [{ block, xs, ys, rows, head? }]` gives the column lines, the
  row lines and the ruled lines of every table row on that page, and how the
  header line is drawn (`'double'` or `'firm'`; only on pages with a table).
- Pages: as before (an empty line never opens a page), plus explicit page
  breaks; a heading moves on with the next row rather than stand alone at the
  bottom; a box that fits on a page is not split. While pieces are missing a
  box is paginated by its rows so far, so it can still move once it is complete.
- Drawn by hand (`decor.js`): one generator for every line – a slow wobble
  (one wave about as long as the line, one of a few letters), a small turn and
  bow, ends that overshoot or stop short (sd 0.22 x-heights), and the speed of a
  hand (points close at the ends, about twice the writing speed in the middle),
  so that Füller and Bleistift draw it firmer where it starts and stops. It
  makes underlines (0.42 x-heights under the baseline, through the descenders),
  the double underline, strike-throughs, rules, frames (four lines whose corners
  do not close, the first set down with a small hook), bullets, check boxes
  (2.8 x-heights, about a capital of the writing; two strokes, left side and
  bottom, then top and right side, crossing at the corners by 0.25–0.55
  x-heights, sides ±8 %,
  turned up to 3°), ticks (from inside the box up and out past its top right
  corner), arrows (shaft 4.4
  x-heights at mid-height, two head strokes; `=>` two shafts; `<->` two heads).
  All of them are ordinary ink strokes of the document seed and their block,
  never of what comes before. A turn given in degrees moves the far end of a
  long line a lot (0.9° over 150 mm is 2.4 mm, through the letters), so an
  underline may leave its straight course by at most 0.16 x-heights and a
  strike by 0.25 (over 1000 seeds up to 150 mm the underline stays 0.26
  x-heights under the baseline; tested). Highlighter: per row of a run a filled outline
  from 0.5 x-heights under the baseline to 1.8 above, with a chisel's slanted
  ends and slightly uneven edges.
- Colours (`decor.js: INK_COLORS`, `MARKER_COLORS`): rot, blau, gruen,
  schwarz, orange, lila, grau, each with a light-paper and a dark-paper value;
  a span without colour keeps the document's ink. Highlighters gelb, gruen,
  rosa, blau, orange: multiplied at opacity 0.5–0.55 on light paper, screened at
  0.4–0.48 on dark paper. On the dark paper a band bright enough to glow takes
  the light ink's contrast away; the values keep the ink #C9D4FF at a contrast
  of 3.2 (gelb, leaning to gold, where a paler yellow read as olive) to 5
  (rosa).
- The document object additionally carries `rich: true`, `blocks`, `styles`,
  `notes`, `stats`, and per page `styles` (one `{ color, bold, kind }` per entry
  of `strokes`; kind word / underline / strike / rule / frame / bullet / check /
  tick / arrow / grid), `bands` (`{ color, points: [x, y, …] mm, line, block }`),
  `arrows` (`{ text: '->', line, x, width, baseline }`), `markers` (the list
  markers for the text layer: `{ text: '-' | '[ ]' | '[x]', line, x, width,
  baseline }`) and `frames` (`{ box, rect }`). Words keep their fields and add `block`, `frame`, `size`, `style`
  and `strokes: [from, to)` (a word whose ink changes colour or weight is split
  into several stroke entries); the drawn strokes follow the words.
- PDF: bands first, filled with their opacity and blend (ExtGState `/ca`, `/BM
  /Multiply` or `/Screen`), then the ink grouped by colour and weight. Bold:
  the line 1.5× (Fineliner), 1.4× (Füller), 1.3× and two tone levels darker
  (Bleistift) – chosen by looking: firmer, still the same pen. Transparency and
  extra colours appear only when used. The text layer holds the words,
  arrows (as `->`, `=>`, `<-`, `<->`) and list markers (`-`, `[ ]`, `[x]`)
  row by row; struck words stay in it as typed.
- In the page mode (`page-view.js`): the text is read with `parseMarkup` in the stored
  format (`kv: page.format`: auto, markdown, latex, text; the "Formatierung" panel,
  `format-help.js`, chooses it); a text that comes out as plain paragraphs, or the choice
  "Nur Text", is written as the text itself, exactly as before marks. `{datum}` and
  `\today` are the day "Schreiben" was pressed. The detected format ("Markdown",
  "LaTeX") stands beside the field. What the marks could not do (`notes`, each shown as a sentence without the format's
  name; a Markdown table row is written as a line of its cells) follows the
  note line's message. The text has no length limit, marks included; the characters
  the model cannot write are looked for in the words only, not in the marks. The PDF is written from the same document; its title (and the
  share title) is the first heading (in a header line its title, not the date), the file
  name stays `handschrift-YYYY-MM-DD.pdf`. The
  screen draws what the PDF holds: bands under the ink (multiply / screen at the
  marker's opacity), named inks in the scheme's value, bold 1.5 / 1.4 / 1.3 × wider
  and, in Bleistift, two tones darker, decorations as ink of the chosen pen.

### 2.6 Engine

`js/engine/` loads `model.json` + `model.bin` (see `hw/export.py`) and
reproduces `hw.model.SynthesisNetwork.sample` exactly. Reference vectors for a
numerical comparison come from `scripts/make_engine_fixture.py`.

Two kernels compute the network step of `engine.js: Run`: JavaScript
(`Run._forward`, "Bisher", the default) and WebAssembly with SIMD (`kernel.js`
+ `kernel.wasm`, "Schnell"). A kernel computes the three layers, the window and
the head before its activations; everything that decides stays in one place for
both: the random numbers, the softmax and the draw of the component, the pen
offsets, the stop rule (`Run.step`), trimming and judging (`Run.finish`,
`layout.js: judgePiece`), the attempts (`worker.js`), the retries and the layout
(`page-view.js`, `document.js`).

- `kernel.wasm` (10 KB) is built by `tools/wasm-kernel/build.sh` from
  `hwsyn_kernel.c` with the system clang (wasm32, `-msimd128`, no libc), float32
  weights, and committed (the app has no build step);
  `tests/engine/kernel-build.test.mjs` rebuilds it and compares the bytes. The
  kernel is C rather than Rust because both reach WebAssembly through the same LLVM
  back end, so the language changes nothing that can be measured.
- No files of its own for a model: at load the worker repacks the weights it has
  just decoded into the kernel's memory (14.8 MB per worker, on top of the
  JavaScript weights, which stay for the self-check, "Tempo messen" and the
  fallback). Any alphabet of up to 256 characters; a model with another network
  size (not 400 / 10 / 20) is computed in JavaScript. A text of more than 512
  characters (never: pieces are at most 22) too.
- Self-check at load (`kernel.js: checkKernel`): 12 steps of a fixed text with both
  kernels and the same draws; the pen offsets must agree to 1e-3 (they agree to
  3.6e-6 on the test model, 1.6e-6 on a trained one). Where it fails, or WebAssembly
  SIMD is missing, or `kernel.wasm` cannot be fetched or compiled, the worker
  computes in JavaScript and says why (`simd`, `file`, `model`, `memory`, `check`;
  `memory` also for an instantiate that fails with a RangeError or RuntimeError).
- `kernel.wasm` computes the head only up to `y`, before its activations; the
  softmax, exp and tanh of the head are applied in JavaScript (`Run.step`). The
  bench builds (`hwsyn_f32.wasm`, `hwsyn_i16.wasm`, `-DHW_OUT`) also write them to
  `out` for `bench.mjs`. Dropping them from the app's build changed no bit: y, the
  whole recurrent state and phi were byte-identical to the build before over 5 426
  and 5 331 steps of prompt pieces on the trained model at bias 0 and 0.8.
- One run at a time per kernel: it holds the run's state (h, c, kappa, the window)
  in its own memory and the run's arrays are views of it; a run whose kernel has
  started another one throws instead of computing nonsense.
- Equality (`tests/engine/engine.test.mjs --kernel`, `kernel.test.mjs`): the kernel
  passes the reference checks of the JavaScript engine with the same tolerances,
  except kappa, which runs into the hundreds for components far off the text: for
  the kernel it is compared relative to its size above 1 (float32 steps there are
  3e-5; absolute, the kernel is off by 3.1e-4 at a kappa of 618 against 1.1e-4 for
  JavaScript), for JavaScript absolutely, as before the kernel. On the
  trained model at bias 1 the JavaScript engine itself parts from the reference in
  one of 29 pieces (a rounding flip; the kernel does not). Free-running, 330 pieces
  of the prompts at bias 0.8 and 330 at bias 0 with the app's attempts and fixed
  seeds: all 660 the same with both kernels, point for point to 0.04 model units
  (a letter is about 100), the same number of points, pen lifts, attempts, flags,
  dots and size estimates; no random choice flipped by rounding in 254 000 steps.
- Speed (a shared 4-core server; the README of `tools/wasm-kernel` has the tables):
  steps a second in one Chromium worker JavaScript 182–194, the kernel 1 294–1 953;
  four workers at once 89–92 and 873–1 006 each (7 to 11 times). In the app (Seite,
  3 workers) the example of Formatierung took 29–50 s with Bisher and 3.3–6.9 s with
  Schnell, a page of plain text (76 pieces) 95–282 s and 9.5–31 s; the pen started
  after 12–49 s and 2.3–5.8 s.
  int16 weights would be 1.8 times faster again but part from the reference in 1 to
  3 of 18 to 29 pieces per fixture; not used.

**Rechenkern** (Einstellungen, between Zum Testen and Technische Werte): "Bisher
(JavaScript)" and "Schnell (WebAssembly)", kept on the device (`localStorage
hw.kernel`, read by `engine-client.js` before the first engine starts). Where
Schnell cannot run it is shown as not available with the reason ("dieser Browser
kann kein WebAssembly SIMD", "die Datei lässt sich nicht laden", "passt nicht zu
diesem Modell", "zu wenig Speicher", "die Selbstprüfung ist fehlgeschlagen") and
the app writes with JavaScript. The choice lives in the engine client: engines
and pools start their workers with it and, after a change, start them anew once
no piece is queued or running for a whole task (the model is read again), so a
text being written finishes with the kernel it started with. A choice made in
another tab of the app is followed at once (a `storage` event): its settings show
it and its next text is written with it. Where only some of a pool's engines fell
back, Schnell stays chosen and the note says so ("Schnell rechnet nur auf 3 von 4
Kernen, die übrigen mit Bisher: zu wenig Speicher."); "nicht verfügbar" only when
every engine that asked for the kernel fell back. **Tempo messen** runs, in a
worker of its own with the loaded model, a fixed piece and seed with both kernels
in turns: 40 steps each to warm up, then 5 turns of 250 ms each; it shows the
median turn of each and the median of the turns' ratios, e.g. "Bisher 176 ·
Schnell 1 523 Schritte/s (8,7-mal)"; about 3 s on a server core. It fails after
30 s without an answer, or at once when its worker fails, with "Das Messen hat
nicht geklappt."
Technische Werte show the choice and how many pieces each kernel wrote.

**Zeichnen** (Einstellungen, after Rechenkern, the same look): "Automatisch" (the
paint worker where it proves itself, 2.5) and "Direkt" (always the main thread), with
one line: "Direkt hilft, wenn das Blatt leer bleibt oder flackert." Kept on the device
(`localStorage hw.paint`). Direkt takes effect at once (as a lost worker does);
Automatisch at the next load, so the row "Gilt, sobald die Seite neu geladen ist."
with **Neu laden** appears where the page draws directly now. Choosing Automatisch
also forgets `hw.paintLost`; while that holds, a line says the app draws directly
because the frames did not arrive, with **Nochmal versuchen** (forgets it, then Neu
laden). Where the page draws directly for another reason this visit, one plain line
says so; the technical reason is only in Diagnose. The lines are in a polite live
region.

**Diagnose** (the last section of Einstellungen): plain facts and the last 30 notes,
kept in memory only (`js/diag.js`): app version, browser, window size and scaling,
Zeichnen (im Hintergrund / direkt and why), Layout, Modell (ready and its kernel, or
why it did not start), Rechenkern and the Seite workers, storage (IndexedDB as the
start found it, localStorage probed), offline copy, in the copied text also whether the
page runs embedded in another page, the graphics card with its largest surface (WebGL,
asked once) and the number and largest size of the sheets' canvases, and under
"Meldungen" the notes:
page errors and unhandled rejections (message, file name without query, line), worker
failures and the decisions above, named as the rows are. Einstellungen lists only
Zeichnen, Layout, Modell, Speicher and Meldungen (the rest is in Technische Werte);
**Kopieren** copies every row as plain text, and where the clipboard is not allowed
puts the text in a field, marked, for the person to copy. `window.__hw.diag()`
returns the same text for tests. Every line is scrubbed: tokens (`hf_…`, a key-like
value after "Bearer" or "token"), addresses (only their file name) and the account
and writer names, whole and each word of three letters or more, never appear, and the
typed text and the handwriting are never read into it (tested after writing in both
modes).
`kernel.js` and `kernel.wasm` are in the service worker's shell (offline tested).

## 3. Python package `hw`

| Module | Role |
|---|---|
| `charset.py` | alphabet (pretrained English set + appended German characters), text normalisation |
| `model.py` | the network; loads the pretrained weights unchanged |
| `sources.py` | loaders for every recording format, raw pixel coordinates |
| `prep.py` | baseline, x-height, time resampling |
| `dataset.py` | exclusions, calibration against the base model, composing lines |
| `train.py` | fine-tuning (full, or an adapter; few-shot) |
| `lora.py` | adapters: LoRA and bias-only, merge, save/load (3.1) |
| `brush.py` | other writers (BRUSH, research only): safe reading, download, cache (3.2) |
| `panel.py` | fixed test panels of writers: pool and held-out ids (3.2) |
| `mix.py` | mix files: groups of writers for a shared base (3.3) |
| `sampling.py` | text → ink |
| `export.py` | checkpoint → browser files |

Units: recordings are converted to **xh units** (1.0 = the writer's x-height,
baseline at y = 0, y down). The network works in the units of its pretraining
data; `xh_model` (model units per x-height) in `meta.json` / `model.json`
connects the two.

### 3.1 Adapters and few-shot training (`lora.py`, `train.py`)

Research tool: can a small per-writer adapter on a frozen base replace full
fine-tuning, and with how few lines? The recipe (data, schedule, running
average, last epoch kept, measurements) is the same as for full fine-tuning;
only what is trained changes.

| `--adapter` | What is trained | The rest |
|---|---|---|
| `none` (default) | every weight, as before (bit for bit the same run) | – |
| `lora` | per targeted matrix W: W0 + scale · low-rank product, plus the extras | frozen, bitwise unchanged |
| `bias` | the extras only (control) | frozen, bitwise unchanged |

- `--lora-rank R` (8), `--lora-targets` any of `lstm` (the three `W_xh`),
  `window` (alpha, beta, k), `head` (pi, mu, sd, ro, eos); default all three.
  The rank is capped at the smaller side of a matrix (eos: 1, window: 10);
  where the two factors then hold at least as many numbers as the matrix
  (eos at any rank, window from rank 10, pi/ro from 20, mu/sd from 39, the
  W_xh from 380/575) the run prints a note
  and `meta.json` → `adapter.no_saving` names them. The factor on the input
  side starts random (seeded by `--seed`), the other at zero: training starts
  exactly at the base.
- The scale: `--lora-scaling sqrt` (default) = `--lora-alpha` / sqrt(r),
  `rank` = alpha / r, with r the matrix's own (capped) rank; alpha defaults to
  8. With Adam the merged update after a few steps grows like sqrt(r) at
  alpha / r with alpha = r and shrinks like 1 / sqrt(r) at a fixed alpha;
  alpha / sqrt(r) keeps it the same for every rank (measured on lstm2 after 3
  steps at lr 2e-4: 0.109 / 0.110 / 0.110 / 0.115 at r 2 / 8 / 32 / 128), so a
  rank sweep changes the capacity only. The step size still depends on alpha
  and `--lr`: the default lr 2e-4 is tuned for full fine-tuning, and at it
  LoRA moves its low-rank part an order of magnitude less than full
  fine-tuning moves the weights; sweep the lr per arm. The scale of every
  matrix is stored in the adapter header and `meta.json` → `adapter.scales`.
- Options that do not apply are checked before the data is prepared:
  `--adapter bias` with an empty `--adapter-extra` and `--lora-rank` below 1
  stop the run; `--lora-*` options given with `--adapter bias` are reported
  as without effect.
- `--adapter-extra` any of `bias` (every 1-D parameter: LSTM biases and
  peepholes, Linear biases) and `newchars` (the rows of the three `W_xh` that
  read the characters after the pretrained alphabet, as a full-rank row delta;
  `--new-char-boost` acts on these rows); default both, the option alone for
  none.
- The adapter holds differences only (factors, row deltas, bias deltas), and
  the running average is kept over them, so what is judged and saved is
  exactly base + adapter. For LoRA that is scale · avg(A) · avg(B), which
  stays of rank r, not the average of the products used in training (full
  fine-tuning saves the average of its weights); the two differ by how A and
  B moved together within the averaging horizon. The network runs on the
  merged weights, built once per step (`torch.func.functional_call`); a LoRA
  step costs about as much as a full one.
- `--new-char-boost` multiplies the step of the `newchars` row deltas only;
  under LoRA on `lstm` those rows also move through the low-rank part, which
  is not boosted. Without the `newchars` extra it has no effect (a note says
  so).
- `--clip` acts on the gradient norm of what is trained. An adapter's
  gradient is far smaller than the whole network's (adapters about 1-2, full
  fine-tuning about 3-7 at the start), so the same `--clip 5` clips most full
  steps and practically no adapter step. `history.json` logs per epoch the
  median norm before clipping (`grad_norm`) and the share of clipped steps
  (`clipped`).
- **No step may turn the weights into NaN** (all runs, with or without an
  adapter). Three adapter runs once did, after 3 to 5 good epochs. The
  cause: a window component that has moved past the end of the text adds
  exactly zero to the window, so the loss holds none of its numbers in
  place. Training the layers below moves them (the base has one such
  component that jumps 200 characters at the first step; an adapter run at
  `--lr 4e-3` reached a step of e^31.7 characters), and once a step exceeds
  e^44 characters, `(kappa - u) ** 2` leaves float32: the loss is as finite
  as before, its gradient is `0 * inf`. Two things stand in the way:
  - the teacher-forced pass (`SynthesisNetwork.forward`: training and
    validation) caps what the window's three layers hand to `exp()` at
    `model.WINDOW_LIMIT` = 10. Healthy runs stay far below it (largest
    value in fine-tuning and adapter runs: about 5.4), where the cap returns
    its input bit for bit. Sampling computes the plain formula, as the
    browser engines do; without a gradient it stays finite up to e^88. At
    and above the cap no gradient passes through it, so the loss cannot pull
    such a value back, and what is sampled then differs from what was
    scored.
  - the mixture head has the same weak spot: a component that gets no
    weight for a point is held by nothing, and with a `log_sd` below about
    -44 the square of `(x - mu) / sd` leaves float32. The likelihood
    (`MixtureParams.log_prob`) reads no `log_sd` below
    `model.LOG_SD_FLOOR` = -20 (healthy runs: down to about -6.5).
  - a training step whose loss or gradient norm is not finite is left out:
    weights, optimiser state and running average stay as they are, only the
    learning-rate curve moves on (`skipped_steps` per epoch in
    `history.json`, one printed line per step). `train.BAD_STEPS` = 10 such
    steps in a row end the run with `train.TrainingStopped`, an ordinary
    error: `scripts/retrain.py` reports a failed run and stores the
    checkpoint, the command line exits with the message. `last/` then holds
    the last complete epoch, if there was one.
  `history.json` → `window_peak` logs per epoch the largest value each of
  the three layers put out in training, before the cap, and `log_sd_low`
  the smallest `log_sd`, before the floor; a note is printed when one gets
  there. A held-out score that is not a number is kept as the
  best epoch only in a run without held-out lines (`train.keeps`); a run
  with held-out lines in which no epoch has a finite score ends with the
  same error, and its last epoch never replaces the best one unless its
  score is finite. `--step-log` writes one line per training step to
  `<out>/steps.jsonl` (loss, gradient norm, sequence length, the window's
  values, the smallest `log_sd`): numbers only; a continued run appends.
- Output: `best/` and `last/` as always, `model.pt` with the **merged**
  weights (everything that reads a model directory works unchanged), plus
  `adapter.pt` (`{"header", "tensors"}`, loads with `weights_only=True`).
  `meta.json` → `adapter`: kind, rank, alpha, scaling, scales, targets,
  extras, parameter count, bytes as float32/float16, and the base it sits on
  (its directory as given, sha256 of the starting `model.pt`, its charset). `last/raw.pt` holds the adapter's raw (not
  averaged) values. `lora.merge_files(base_dir, adapter.pt)` rebuilds
  `model.pt` bit for bit. `--init <checkpoint>` puts the adapter on that
  checkpoint; `--resume-from` refuses adapter runs.
- Size with all targets and both extras: rank 2/4/8/16/32 → 103/130/183/281/444 k
  parameters (404/507/714/1099/1736 kB as float32); without `newchars`
  (67 k of them) 36/63/116/214/377 k; `bias` alone 8.6 k (33 kB). The full
  model is 3.83 M (15 MB).

**Few-shot** (`--limit-lines N [--limit-order first|random]`, needs
`--lines-only --no-legacy`): imitates a writer who has written N lines in the
capture app.

- The held-out lines are those of the same run without the limit
  (`dataset.split` on the full set), so every N is scored on the same lines;
  the N lines come from the training side only: `first` = the N earliest by
  `created_at`, `random` = seeded by `--seed`.
- `--limit-ids FILE` instead of `--limit-lines` trains on exactly the lines
  the file lists (one id per line, `#` starts a comment), for the question
  which sentences a new writer should write; `data/selections/` holds such
  lists (first / random / best character coverage / no umlauts, for N = 20,
  50, 100). A listed line that is held out or unknown stops the run.
- Everything measured on the writer comes from the N lines alone and is then
  applied to the held-out lines: tall-letter ratio, session and source letter
  sizes, the resampling step, points per character (hence `step_xh`,
  `xh_model`), the word gaps; the words for composed lines are cut from the N
  lines. The prepared set is cached under a key that includes the N ids.
- Not from the N lines alone: *which* lines are held out (the split looks at
  the full set's texts) and which lines are candidates at all (exclusion
  lists, the full preparation's sanity filter). Validation scores of
  different N are on the same lines, but each run prepares them with its own
  calibration.
- With few lines the epoch changes character: real pieces are capped at 6
  draws per piece (`Corpus.epoch`), so at N = 20 about 180 of 960 items are
  real (19 %) and the rest are lines composed of about 100 words, at N = 50
  47 %, from N = 100 the full 70 %; the number of steps stays the same.
  `history.json` → `real_items` logs the real items of every epoch.
- If the preparation fitted on the N lines drops a held-out line (on the
  current data: N = 5 or 6), the run stops: every N must be scored on the
  same lines.
- Held-out NLL compares methods at one N only: across N (and against the
  run without the limit) the held-out ink is prepared with each run's own
  `xh_model` and resampling, which alone shifts the per-point NLL by up to
  about 0.07 nats. Compare across N with `scripts/evaluate.py` and the reader.
- `meta.json` → `few_shot`: limit, order, the ids of the lines trained on,
  the number held out.

Every run (with or without adapter or limit) also writes into `meta.json`
`args` (every option), `data_snapshot` (number and sha256 of the sorted ids
of the recordings after the exclusions: runs compare only when these agree,
since new recordings move the held-out 8 % and with it the first N) and
`held_out_line_ids`. `scripts/evaluate.py` compares generated with real lines
on the held-out lines of its own lines-only split; when the model records
`held_out_line_ids` only lines held out in both count (`--no-legacy` runs:
16 of 18), and `metrics.json` → `real_lines_left_out` says how many were
left out. `scripts/experiment.py` hands `--no-fetch`, `--cache`, `--base`,
`--writer`, `--brush-cache`, `--panel` and `--pool` given to `hw.train` on to
the evaluation, and `--root` sets where the run goes.

### 3.2 Other writers: BRUSH, named held-out lines, panels (`brush.py`, `panel.py`)

Research tool for the question whether one shared base plus a small adapter
per writer works for people other than the main writer. The other writers
come from **BRUSH** (Kotani, Tellex, Tompkin, ECCV 2020: 170 writers, about
160 English sentences each, tablet or touch screen, no timestamps).

**Licence: non-commercial research only.** No BRUSH data (ink, texts, the
cache, prepared sets, pictures of the writers' real lines) may go into the
repository, a commit, an upload or a published page. The repository holds
code, writer numbers and line ids only. `.gitignore` covers
`refined_BRUSH.zip*` and `brush_cache/`; `scripts/brush_prepare.py` refuses
to write inside the repository unless git ignores the place (default
`data_cache/brush/`). A run's `--cache` receives the prepared set
(`prepared_*.pkl`): keep it outside the repository as well.

What the code does upload to the **private** model repo (only with
`--upload`; the owner has decided that models trained with BRUSH writers may
be kept there and offered in the owner's own app as selectable research
models, for non-commercial research only): numbers (`metrics.json`, `history.json`, `meta.json` with line ids
and per-writer measurements), weights trained on BRUSH writers (`adapter.pt`,
a shared base, merged models with `--keep-models`) and pictures of
**generated** ink of the evaluation's German texts. Never uploaded or drawn
for a BRUSH writer: the writer's real lines or their texts. `scripts/evaluate.py`
never draws `real_vs_model.png` for a BRUSH writer (with or without
`--no-real-sheet`), the sample sheets of `hw.train` leave out every BRUSH
piece (`train.shown`), `scripts/experiment.py --upload` refuses a run of a
BRUSH writer that holds a `real_vs_model.png`, and `scripts/panel_study.py`
checks every file of a cell folder against a list before an upload.

**Cache.** `python scripts/brush_prepare.py --download --dir DIR` fetches the
authors' public Google Drive file (`hw/brush.py`: `URL`, 566,630,781 bytes,
sha256 `a4e35bcf…cff81`) into `DIR/refined_BRUSH.zip` and converts it to
`DIR/cache` (about 10 s, 50 MB). The download goes to a `.part` file, is
retried with growing pauses (a wrong size, e.g. Google's HTML page, counts as
a failed attempt) and is renamed only when size and sha256 match; a complete
file with another hash is refused at once. `--zip FILE` converts a local copy
(checked the same way; `--unchecked` for other files). The zip holds Python
pickles, which can run code while they are read: they are only ever read by
`brush.loads`, which first checks every opcode against a short list and then
unpickles with a class lookup that knows numpy's array reconstruction and
nothing else; anything else stops the conversion. The cache is read without
pickle (`np.load(allow_pickle=False)`, JSON):

- `b<w>.npz`: `points` float32 (P, 3) x, y, eos of all lines one after the
  other (the recording's own coordinates, y down, no rescaling), `offsets`
  (L + 1), `char` int16 (P): BRUSH's label of each point (index into the raw
  text). Written with a fixed zip date, so a conversion is byte-for-byte
  repeatable.
- `b<w>.json`: per line `id` (`brush-b<w>-<sid:03d>`), `sid`, `order`,
  `text`, `text_norm`, `decision`, `reason`, `n_points`, `n_strokes`.
- `index.json`: counts and a character report.

Decisions per line: `keep` (base alphabet), `keep-new` (also `& = * ] _ @`,
which the project's alphabet has and the base model never wrote), `drop`
(`Charset.normalize` would change what the text says the ink shows, such as
`$` → `S`; 375 of 27,649 lines). Only the original variant of each line is
read (not BRUSH's resampled or interpolated copies). The conversion of the
release gives the same arrays and JSON as the verified research cache for all
170 writers.

**Reading a writer.** `--brush-cache DIR` with `--writer b<number>` (in
`hw.train` and `scripts/evaluate.py`) reads that BRUSH writer instead of the
capture app's recordings (`sources.load_all(brush_cache=)` →
`brush.load_writer`): lines only, no older datasets, nothing fetched
(`--lines-only --no-legacy` are implied and recorded in `meta.json` → `args`).
Kind `line`, source `brush`, one session per writer. BRUSH has no time: the
sentence id is taken as drawing order, `created_at` is synthetic (2020-01-01
plus one minute per sentence id, `created_at_synthetic` true), and
`hw.prep.resample_time` uses the point index as time. Left out: the `drop`
lines and the **symbol and letter drills** (`brush.is_drill`: at least half
of the words, and at least two, are three equal characters, e.g.
`&&& +++ ===`, `ddd eee fff ggg`; BRUSH prompts around 134-157). Their labels
are unreliable (writers wrote other numbers of repeats than the text says)
and they teach nothing about running text, so they are neither trained on nor
held out. `--writer b<n>` without `--brush-cache`, or `--brush-cache` with
another writer or one the cache does not have, stops before the data is read.

**Named held-out lines.** `hw.train --held-out-ids FILE` (one id per line,
`#` starts a comment, as `--limit-ids`) holds out exactly those lines instead
of `dataset.split`'s choice (`train.load_with_held_out`). Nothing measured on
the writer may come from them, so the preparation is always fitted on the
training side (`dataset.calibrate` `fit=`; calibrating on all of a writer's
lines moved BRUSH writers' `xh_model` by up to 11 %):

| with | training lines | preparation fitted on |
|---|---|---|
| nothing else | every other recording | every other recording |
| `--limit-ids` | exactly those (both sides given; no other recording is read into the preparation, so the run does not depend on which others exist) | the listed lines |
| `--limit-lines N` | the first (or random) N of the lines that survive a preparation fitted on everything but the held-out lines | the N lines |

Unchanged rules: a held-out line may never be trained on (a listed training
line that is held out stops the run before the data is prepared), a held-out
id that is not a line of the recordings stops the run, and if the fitted
preparation drops a held-out line the run stops. Dropped training lines are
recorded (`meta.json` → `dropped_ids`, and `few_shot.dropped_ids`). It does
not go with `--train-all`. `meta.json` → `held_out_from`: `file` or `panel`
(absent: `dataset.split`).

**Panels.** `data/panels/brush12.json` is the fixed test panel: 12 BRUSH
writers (5 cursive, 3 mixed, 4 print; style labels and a short note by eye),
per writer `pool` = the first 100 usable lines in drawing order and
`held_out` = the next 30 usable non-drill lines (ids only). `hw/panel.py`:
`panel.lines(path, writer, n)` → (first n pool ids, held-out ids);
`panel.writers(path)` → the names, which **a shared base model must never
train on**. `hw.train --panel FILE --pool N` is short for `--limit-ids` (the
first N pool ids of `--writer`) plus `--held-out-ids` (its held-out ids); it
does not go with `--limit-lines`, `--limit-ids` or `--held-out-ids`. So N =
20 is part of N = 50, and every N of a writer is scored on the same 30 lines.
`--tune K` (with `--panel`) holds out the **last K lines of the pool**
instead of the test lines (N at most 100 − K; `held_out_from: panel-tune`):
for choosing a learning rate or a budget without ever looking at the test
lines (`panel.lines(path, writer, n, tune)`).

**Evaluation of other writers** (`scripts/evaluate.py --brush-cache DIR
--writer b<n>`, or `--panel FILE --pool N` for any writer). The real lines are
named, not split off (`named_real_lines`):

- a model trained on this writer: its own held-out lines (`meta.json` →
  `held_out_line_ids`), prepared exactly as in its training: same
  `calibration` and `line_size`, fitted on `few_shot.train_line_ids` (or on
  every other line for a run with `--held-out-ids` and no limit; a run with
  `dataset.split`'s held-out side is prepared on all lines, as it was trained);
- `--panel FILE --pool N`: the panel's held-out lines, prepared fitted on the
  first N pool lines; this is how a model that never saw the writer (an
  unadapted base) is compared. For a model trained on the writer the
  evaluation stops if it trained on one of the panel's held-out lines, and
  also unless it was trained with this panel and this N (`meta.json` →
  `held_out_from: panel`, `args.pool`): otherwise its real lines would be
  prepared with another fit than its training's. A model whose base trained
  on the writer (`meta.json` → `mix.writers`, or `base_writers`, which
  `hw.train --init` copies from the starting model: its `mix` writers, its
  own writer and its `base_writers`) is refused with `--panel`: it is no
  test of an unseen writer.
- a model of the main writer trained with named held-out lines
  (`held_out_from` in `meta.json`, e.g. `--held-out-ids`) takes the same
  route: its own held-out lines, prepared fitted on the recordings its
  training read (its `--lines-only` / `--no-legacy`), instead of
  `dataset.split`'s lines.
  A model that was not trained on this writer (the pretrained base, or a
  shared base of other writers, whose `xh_model` is a median over them) gets
  the `xh_model` of that fit to turn its ink into the writer's x-heights,
  the value an adapter run on those lines starts with (`metrics.json` →
  `xh_model_from: fit`). A shared base evaluated on a writer it trained on
  uses that writer's own value from `meta.json` → `mix.writers`
  (`xh_model_from: mix`).
- `--no-real-sheet` leaves out `real_vs_model.png` (the writer's real lines
  and their texts); for a BRUSH writer it is never drawn.

The German text measurements (`first_try`, `drift`, `dots`, …) are the same
as for the main writer; `style`, `stroke_height_ratio` and
`ink_per_letter_ratio` then compare with that writer's real lines (English
sentences). `metrics.json` adds `writer`, `real_lines_from` (`model` or
`panel`), `fit_lines` and `style_sd` (the spread of every style value between
the seeds: with one seed a style difference between two models can be
noise). As before, the real lines are compared without `level_words`.

`dots` and `dots_capital_umlauts` count the dots the texts call for on the
texts **as written** (`evaluate.dot_rate`), not as the model's alphabet
normalises them. The pretrained base has no umlauts and writes `Apfel` for
`Äpfel`; counted on its own text it was asked for 10 dots instead of 86 and
scored 0.90 against 0.08-0.22 for adapted models, which write umlauts. For
every model with the full alphabet the numbers are unchanged. Whether an
umlaut looks like the writer's own hand is not measured (see 3.4, open).

Cost on this machine (2 threads, b12, LoRA rank 8, N = 50): preparation a few
seconds; one epoch of 48 items 26 s, of 960 items 260 s (a 20-epoch run about
90 minutes). `LineComposer.sample` now falls back to the letter words when
the pool it drew is empty (BRUSH's held-out lines have no digit words; every
case that drew from a filled pool is unchanged).

### 3.3 A shared base of many writers (`mix.py`, `train.py --mix`)

Research tool: a base fine-tuned on many writers at once, so that a new
writer needs only a small adapter and few lines. `hw.train --mix FILE` trains
on the groups of writers the file names; it replaces `--writer` and does not
go with `--panel`, `--pool`, `--limit-lines`, `--limit-ids`, `--held-out-ids`
or `--train-all` (argparse errors, before any data is read). Everything else
(adapters, `--epochs`, `--max-minutes`, `--resume-from`, ...) works as for one
writer. `data/mixes/brush-finn.json` (writer names only):

```json
{"groups": [
  {"name": "brush", "writers": "brush-all-but-panel", "panel": "data/panels/brush12.json", "share": 0.7},
  {"name": "finn", "writers": ["finn"], "share": 0.3}]}
```

| Key of a group | Meaning |
|---|---|
| `name` | for `history.json` and `meta.json` |
| `writers` | a list of names (`b<n>`: BRUSH, read with `--brush-cache`; otherwise a writer of the capture app), or `"brush-all-but-panel"`: every writer of the BRUSH cache except the writers of `panel` (required then) and of `exclude` |
| `exclude` | names left out |
| `share` | share of an epoch's items drawn from the group (> 0; the shares are scaled to add up to 1, `mix.allocate` by largest remainders) |
| `special_share` | `--special-share` of the group's writers; default the option's value for capture-app writers and **0 for BRUSH writers** (BRUSH has no umlauts; its few lines with characters the base never wrote are symbols, and 30 % of the composed words drawn from them would teach symbols, not hands) |
| `val_real_items`, `val_composed_items` | how many held-out real pieces and composed lines of the group are scored after every epoch (240 and 80), taken from the writers in turn |

- **Test panel writers are refused.** A writer of any panel in
  `data/panels/` or named in the mix stops the run with an error that names
  them (`b1, b12 are writers of a test panel ...`), unless
  `--allow-panel-writers` is given: a base meant for testing adapters on
  them must never have seen them.
- **The test panel's sentences are left out, whoever wrote them.** BRUSH
  writers copied one shared list of prompts: the 360 held-out lines of the
  12 panel writers are only 66 different sentences, and 4,921 of the 22,282
  lines of the other 158 writers say one of them (about 22 %). A base that
  trained on them would know the test texts in other hands, while the
  pretrained base never saw them. So every line whose text (lower case,
  single spaces, `mix.text_key`) is a held-out text of a panel in
  `data/panels/` or named in the mix is dropped before a writer is prepared
  (`mix.panel_texts`, `prepare_writer(exclude_texts=)`); `meta.json` →
  `mix.panel_texts` (how many sentences) and `panel_texts_left_out` (how
  many lines, also per writer). Pool sentences stay: the adapter trains on
  them anyway.
- **Every writer is prepared on their own lines**, as a single-writer run
  with `--lines-only --no-legacy` and named held-out lines would be
  (`train.prepare_writer`): the held-out side is what a single-writer run
  holds out (`dataset.split` on the writer's full preparation: 8 %, at least 4,
  chosen by a hash of the text, never a line with a rare character; for a
  BRUSH writer about 11 of 140 lines; since the hash depends on the text, a
  sentence BRUSH gave every writer is held out for all who wrote it); then
  the preparation the writer is trained on is fitted on the other lines only
  (`dataset.calibrate fit=`). Nothing measured on one writer is applied to
  another. Held-out lines the fitted preparation loses are recorded
  (`meta.json` → `mix.writers.<w>.dropped_held_out`) and not scored.
  Both preparations are cached in `--cache` (`prepared_*.pkl`).
- **One Corpus per writer** (`MixCorpus`): the writer's own words for the
  composed lines (a composed line never mixes writers), own word gaps and own
  `xh_model` when the items are encoded. An epoch draws each group's share of
  `--epoch-items`; within a group the writers take turns in a shuffled order,
  so over the epochs each gets the same number of items (± 1); a writer's
  items are made by that writer's `Corpus.epoch` (composed lines, dot weight,
  special share). The **real share is kept per group**: round(items ×
  `--real-share`) real items for the whole group, spread over its writers by
  their items (largest remainders in a shuffled order, `Corpus.epoch(n_real=)`);
  rounding 4 or 5 items per writer one by one had given the BRUSH group 76.5 %
  real items instead of 70 %. The capture-app writer inside a mix therefore
  keeps the single-writer recipe; only the number of items per epoch is the
  group's share.
- **Validation per group**: `history.json` → `groups.<name>`: `val_real`,
  `val_composed` (at the spread correction chosen for the whole mix),
  `val_items`, and per epoch `items`, `real_items`. The values used for the
  spread correction, the score and the top-level `val_real` /
  `val_composed` are the groups' values weighted by their shares (groups
  without held-out lines left out). The score uses the real held-out lines
  as for one writer. Scoring all held-out pieces of 158 BRUSH writers (about
  1,800) would take longer than the epoch itself; 240 per group take about
  10 % of an epoch.
- **Pictures**: sample sheets show the capture-app writers' lines only
  (`MixCorpus.val_real`); BRUSH ink is never drawn into a run's output.
- `meta.json`: `writer: "mix"`, `held_out_line_ids` (all writers), and
  `mix`: the file, per group `share`, `writers`, `n_writers`, `counts`,
  `data_snapshot` (number and hash of the ids of its recordings), the median
  `xh_model`, and per writer `xh_model`, `step_xh`, `tall_ratio`, `gap_xh`,
  line counts and dropped ids. `xh_model`, `step_xh`, `gap_xh` and
  `tall_ratio` at the top are **medians over the writers** (each writer once,
  whatever the share): the base has no hand of its own, and the median is
  that of a typical writer of the mix; it is only used to sample from the
  base itself (sheets, `size_by_bias`). An adapter on the base measures its
  writer's own values, and `scripts/evaluate.py` gives a base the writer's
  own fit (3.2).
- **Adapters on a shared base**: `hw.train --init <base>/best --writer b<n>
  --brush-cache DIR --panel ... --pool N --adapter lora`; a base that already
  knows the German characters can leave out the `newchars` extra:
  `--adapter-extra bias --new-char-boost 1` (tested end to end).
- **Continuing**: `scripts/experiment.py NAME --upload --keep-raw ... -- --mix
  FILE --max-minutes M ...` stores the run (with `last/raw.pt`) under
  `experiments/NAME/`; `scripts/experiment.py NAME --resume --upload
  --keep-raw -- <the same options>` downloads it, continues it with
  `--resume-from` (the learning-rate curve goes on where it stopped; the
  optimiser state is not stored, as for every resumed run) and replaces it.
  With `--mix` the evaluation of `experiment.py` measures the main writer
  (the BRUSH options are not handed on).

Cost on this machine (2 threads; `data/mixes/brush-finn.json`: 158 BRUSH
writers and the main writer, 20,715 training and 1,771 held-out lines):

| | |
|---|---|
| preparation of 159 writers, not cached | 277 s (about 1.7 s per writer: two preparations each) |
| the same, cached | 22 s |
| memory of the prepared set (159 Corpus objects) | about 610 MB (850 MB resident against 240 MB before); the whole run peaked at 2.0 GB |
| one epoch of 960 items (with the scoring of 240 + 27 real and 160 composed held-out items) | 301 s |
| a tiny mix (6 BRUSH writers + the main writer), 48 items | 29 s per epoch, 84 s in all |

(These were measured before the panel's sentences were left out.) Without
them about 17,300 BRUSH lines remain, about 15,900 training lines after each
writer's held-out side. One pass over them takes, with 70 % real items:

| base | mix file | BRUSH real items per epoch of 960 | epochs per pass | hours per pass here |
|---|---|---|---|---|
| B2 (BRUSH only) | `data/mixes/brush.json` | 672 | about 24 | about 2 |
| B3 (BRUSH + main writer 30 %) | `data/mixes/brush-finn.json` | 470 | about 34 | about 2.9 |

Sensible defaults: about two passes (B2 `--epochs 48`, B3 `--epochs 68`),
in jobs of `--max-minutes 270` continued with `--resume` (3.4). A free
4-core runner was not measured; the training uses all its cores, which
helps an LSTM of this size little. B3's share of 30 % for the main writer is
not tuned (open, 3.4).

### 3.4 Panel study and its workflow (`scripts/panel_study.py`, `.github/workflows/panel.yml`)

Runs study cells one after another on one machine and stores one result row
per cell. A cell is `{writer, base, method, pool, seed, train_args}` plus the
optional `lr` and `tune` (`name` is made from them: `b12-base-lora8-n20-s0`,
`b12-b0-full-lr0.0002-n20-s0-t10`, or given):

| Key | Meaning |
|---|---|
| `writer` | a writer of the panel (`--panel`, default `data/panels/brush12.json`) |
| `base` | a local model directory, or `hf:<path>` in the private model repo (e.g. `hf:experiments/mixb/best`), downloaded with `HF_TOKEN` (never printed). A base whose `meta.json` shows it trained on the writer (`panel.writers_seen`: `mix.writers`, `base_writers`, its own writer) is refused |
| `method` | `none` (no training: the base as it is), `full`, `lora` (`rank`, default 8), `bias` |
| `pool` | N: train on the first N lines of the writer's pool |
| `lr` | `--lr lr --lr-final lr/10` |
| `tune` | K: a **tuning cell**, see below |
| `seed`, `train_args` | `hw.train --seed`; further `hw.train` options. Refused: options the cell sets itself (`--out`, `--init`, `--writer`, `--panel`, `--pool`, `--seed`, `--tune`, ...) and `--patience` / `--max-minutes`, which would keep the epoch that scores best on the test lines (a stopped run keeps `best/` by its held-out score). A cell always uses its whole budget, and `run` checks that the kept model is the last epoch |

For every cell: train (unless `none`) with `hw.train --init <base> --writer
<w> --brush-cache --panel --pool N --seed`; evaluate with
`scripts/evaluate.py --panel --pool N --no-real-sheet` (`--seeds 2` by
default: with one seed, style differences between methods were as large as
the noise); and score the **held-out likelihood** of the writer's 30 test
lines under the cell's model (`train.score_held_out`, calibration `letters`,
line size `blend`, `level_words`, the pieces of `Corpus.val_real`, every model
loaded with the full alphabet) with two preparations of the same lines:

- `heldout_nll` (and `heldout_nll_spread`, the best of the spread
  corrections `hw.train` tries): fitted on the first N pool lines, the
  training's own preparation. Compares methods and bases **within one
  writer and N**.
- `heldout_fixed_nll`: fitted on the whole pool (100 lines, never a test
  line), the same preparation for every N, method and base of the writer
  (`panel.scoring_fit`). Use it **across N**. BRUSH has no timestamps, so the
  resampling step is fitted on the lines: with the per-N fit the same
  untrained base scored b113's test lines at 0.775 / −0.094 / −0.653 nats per
  point for N = 20 / 50 / 100 (8,059 / 9,600 / 10,549 points), only because
  the preparation changed.

`panel_study.py summary --rows <root>/<study>/rows.jsonl` prints every row
with `delta_nll` (against the `none` cell of the same writer, base and N) and
`delta_fixed` (against the `none` cell of the same writer and base).

**Tuning cells** (`tune` K): `hw.train --tune K` holds out the last K pool
lines instead of the test lines, N is at most 100 − K; no evaluation, and the
row reports only `tune_nll` (those K lines, the training's preparation). The
learning rate and the budget are chosen on them, never on the test lines.

Output: `<root>/<study>/<cell>/` with `metrics.json` (the row: the held-out
NLLs, `first_try`, `drift`, `dots`, `delivered_faulty`, ..., `style_diff`,
`style_sd`, `xh_model_from`, the last epoch's `val_real`, `grad_norm`,
`clipped`, `real_items`, adapter parameters and file size, minutes of
training / evaluation / scoring, the code commit; the evaluation's metrics
nested), `history.json`, `adapter.pt` (adapter cells; the merged 15 MB model
only with `--keep-models`, in `model/`) and `sheets/` (the evaluation's own
German texts: generated ink only). The working folder `_work/<cell>/` is
removed after the cell. Before anything is uploaded every file of a cell
folder is checked against that list (`check_upload`). `<root>/<study>/rows.jsonl`
collects the rows (written before the upload). A cell whose folder holds
`metrics.json` is skipped; with `--upload` (to `experiments/<study>/<cell>/`
of the private model repo) a cell counts as done only once its
`metrics.json` is in the repo, so a cell whose upload failed is uploaded on
the next run instead of being skipped for ever. A failing cell (any error;
only its type and message are printed) is reported and the shard goes on.

```
python scripts/panel_study.py plan --study lr1 --writers b119 b113 --bases b0=artifacts/base \
    --methods full@1e-4 full@2e-4 full@4e-4 lora8@1e-3 lora8@2e-3 lora8@4e-3 --pool 20 90 \
    --tune 10 --lines-budget 36 --shards 1 --out data/studies/lr1.json
python scripts/panel_study.py plan --study g1 --bases b0=artifacts/base b2=hf:experiments/mixb/best \
    b3=hf:experiments/mixbf/best --methods none full@2e-4 lora8@2e-3 bias@2e-3 --pool 20 50 100 \
    --lines-budget 36 --shards 20 --out data/studies/g1.json
python scripts/panel_study.py run --cells data/studies/g1.json --shard 0 --brush-cache DIR --cache DIR --no-fetch
```

`plan` writes the cells of a grid (writers × bases × methods × N × seeds; a
`none` cell once per writer, base and N; `--tune` makes tuning cells and no
`none` cells) and splits them into shards of about equal estimated minutes
(longest first, each into the lightest shard). Methods are `none`, `full`,
`bias`, `lora<rank>`, each optionally `@<lr>`. **`--lines-budget K`** sets
the budget in items per pool line instead of epochs: `--epochs
--budget-epochs` (6) and `--epoch-items K·N/6`, e.g. K = 36: N = 20 → 6 ×
120, N = 50 → 6 × 300, N = 100 → 6 × 600 items (about 25 real draws per
line at 70 % real items, last epoch kept). Cost model: 4.4 minutes per 960
items (0.27 s per item on 2 free threads; up to 0.49 s when the machine is
shared), 1.2 per evaluation seed, 0.5 per cell; a note says when a shard is
longer than the 300 minutes a job has for it. A plan holds writer names,
paths and options only, so it may be committed (`data/studies/`).

Estimates with that cost model (2 threads here; a runner was not measured):
the LR check above is 24 tuning cells, about 3.8 hours (one job); the grid
of 12 writers × 4 bases (B0 pretrained, B1, B2, B3) × `none` + 3 trained
methods × N 20/50/100 is 576 cells, about 95 hours, 20 shards of about 286
minutes, i.e. one wave of 20 parallel jobs; with 3 bases about 71 hours.
The earlier recipe (20 epochs of 960 items per cell) would have taken about
88 minutes of training per cell, about 850 hours for the same grid.

Measured here before the protocol changes (2 threads, b12, N = 20, one epoch
of 48 items, `--seeds 1`): a `none` cell 0.7-1.1 minutes, a trained cell
1.9-2.2 minutes; LoRA rank 8 with both extras 750 kB, without `newchars`
480 kB.

**Open questions the code does not answer yet** (from the protocol review):
the learning rate per method and whether the budget suffices (run the LR
check first; the reviewer's runs at N = 50 had LoRA ahead of full at lr
2e-3 vs 2e-4, but full had 30 % of its steps clipped and both still
improved); a second training seed for the cells that decide a question
(e.g. N = 20 LoRA vs full); a style distance scaled by the spread of the
writer's own lines; a legibility number per cell (the "Leser" on the
same-text samples: `first_try` does not see misspelt words); whether an
umlaut looks like the writer's own hand (a side-by-side sheet of German words
next to the writer's real lines, kept local); and B3's share for the main
writer (0.1 / 0.3 / 0.5, judged on 2-3 non-panel BRUSH writers adapted at
N = 20).

**Workflow** `.github/workflows/panel.yml` (manual only): inputs `mode`
(`cells` or `base`), `study`, `spec` (JSON) and `code_ref`. Each job checks
out the code (without keeping the checkout's credentials), installs Python
3.12 (pip cache), torch (CPU) and the requirements, and builds the BRUSH
cache with `scripts/brush_prepare.py --download --dir $RUNNER_TEMP/brush`
(outside the checkout; the prepared sets go to `--cache
$RUNNER_TEMP/data_cache`). The converted cache is **not** kept in an Actions
cache: caches of a public repository can be restored by workflows of pull
requests, including ones from forks, so they are not private to the
repository's own runs; every job downloads the 566 MB again. No GitHub
artifacts are uploaded; the logs hold writer numbers, line counts and
measurements only. `HF_TOKEN` comes from `secrets.HF_TOKEN` and is set only
for the one step that trains and uploads (not for `pip install` or the
download); inputs reach the scripts through environment variables, never
pasted into a command, and every field of `spec` is read on its own (`mix`
must be `data/mixes/<name>.json`).

- `cells`: `{"plan": "data/studies/g1.json", "shards": [0, 1, 2]}` runs those
  shards side by side (one runner each; `"shards": "all"` for every shard of
  the plan, which must be committed on the ref), or `{"cells": [...]}` runs the given
  cells on one runner; `panel_study.py run ... --seeds 2 --upload`, 330
  minutes per job.
- `base`: `{"mix": "data/mixes/brush.json", "args": "--epochs 48",
  "max_minutes": 270, "resume": false}` runs `scripts/experiment.py <study>
  --upload --keep-raw --seeds 1 -- --mix ... --max-minutes 270`, stored under
  `experiments/<study>/`; the same input with `"resume": true` continues it in
  a new job. `--max-minutes` is checked after every epoch, so one epoch (about
  5 minutes) and the evaluation (a few minutes) come on top: 270 leaves room
  for installing, the download and the preparation within the 330 minutes.

`.github/workflows/experiments.yml` takes its inputs the same way now (name,
options and arguments through environment variables, split with `shlex`;
`permissions: contents: read`).

## 4. MCP server (`server/`)

Lets an assistant (Claude, ChatGPT, …) turn text into a PDF in the writer's hand
through the Model Context Protocol. One Python process (ASGI, uvicorn) with the
official MCP SDK (Streamable HTTP, stateless, JSON responses) and `hw.sampling`;
planning, layout and PDF come from the app's own modules (`document.js`,
`pdf.js`), run by `server/pages.mjs` in a node child process, so a server page
is the page the app would make. Owner's guide: `server/README.md` (German).

- Routes: `/k/<key>/mcp` (POST, DELETE; GET is 405, since a stateless server
  never sends on a server stream and an open one would stay open) is the MCP
  endpoint; `/d/<id>` the PDF, or a waiting page (reloads every 3 s, shows pieces
  done of total) while it is written, 410 with a German page for a job a restart
  interrupted, a German 404 page for an unknown or expired id;
  `/healthz` → `{"ok": true, "model": <version|null>, "busy": <bool>}`.
  Everything else, a wrong or missing key included, is the same plain 404.
- Keys: 32 random bytes, base64url (43 characters), in the path because most
  clients cannot send headers. Only SHA-256 hashes are kept: `HANDSCHRIFT_KEY_HASHES`
  and `mcp/keys.json` in the model repository (`{"keys": [{"sha256", "label",
  "created"}]}`, read in the background once a minute, never inside a request; a
  failed read keeps the last list for up to an hour, then its keys no longer
  count; a missing file means no keys from there). Constant-time comparison;
  with no key configured every request is refused.
- One tool, `handschrift_pdf(text, papier = liniert|kariert|blanko, farbe =
  hell|dunkel, groesse = klein|mittel|gross, stift = fineliner|fueller|bleistift)`;
  description under 60 words, tool definition under 1,000 bytes (tested). The
  result is one line: the link and the page count, or that the pages are still
  being written. Refusals (too long, empty, budget, queue, no model, restart) and
  unexpected errors are one German line with `isError`, never an exception
  message. English option values (`dark`, `large`, …) are mapped; unknown ones
  fall back to the default and are named in the line.
- Text (`server/text.py`): Markdown marks go (headings, emphasis, back ticks,
  links, quotes, rules, code fences), bullets become "- ", numbered lists stay,
  table rows become "cell, cell", runs of empty lines become one; at most
  12 000 characters after that. Words over 40 characters are cut into parts of
  22: one word is one piece, and a single 1,600-character word kept the writer
  busy for over 7 minutes.
  Characters outside the alphabet are handled by the model's normalisation and
  named in the result line.
- Writing (`server/jobs.py`): Lesbarkeit 0.4 (the app's default), pieces in
  batches of 48 through `Synthesizer.write` (the app's retry policy), then the
  pieces `preparePiece` flags are written once more and the attempt with fewer
  flags is kept (as `page-view.js: writeChecked`). One document at a time, at
  most 3 waiting (a call being planned holds its place); torch uses
  `HANDSCHRIFT_THREADS` (default: all cores). At most two node processes at
  once; node gets only PATH, TZ and LANG from the environment. A job checks
  between batches whether to stop: after `HANDSCHRIFT_MAX_MINUTES` (10) it fails,
  and on SIGTERM waiting calls answer at once with a German line.
- Waiting: the tool answers when the PDF is ready, at the latest after
  `HANDSCHRIFT_WAIT_SECONDS` (40) with the same link.
- Storage: `<HANDSCHRIFT_DATA>/pdf/<id>.pdf`, id = 16 random bytes base64url;
  an id not matching `^[A-Za-z0-9_-]{22}$` is answered before the file system is
  touched (tested). Files older than 7 days go, then the oldest until the total
  is under `HANDSCHRIFT_MAX_MB` (500), at start, hourly and after every document.
  A job keeps `<id>.json` (state and time, no text) until its PDF exists, so its
  link explains a restart instead of answering 404.
- Model: `HANDSCHRIFT_MODEL_DIR`, or the newest version of
  `HANDSCHRIFT_MODEL_REPO` (`models/index.json`, then `models/<id>/checkpoint/`,
  else the root `checkpoint/`), read with `HF_TOKEN`, cached under
  `<data>/model/`, checked for a newer version at most every 10 minutes.
- Limits against a leaked link: request bodies ≤ 200 KB (413 with a German
  JSON-RPC error), 60 tool calls per key and hour, refused ones included
  (`HANDSCHRIFT_CALLS`), 30 documents per key and hour (`HANDSCHRIFT_BUDGET`),
  both checked before the text is planned, the queue.
  No access log (paths carry the key); logs hold lengths, the first 6 hex
  characters of the key's hash and timings, never the text or the key (tested).
- Links: `HANDSCHRIFT_PUBLIC_URL`, else the request's `X-Forwarded-Host` /
  `X-Forwarded-Proto`, else `Host`; only a plain host name and http(s) are taken
  from headers, because the line goes into the assistant's context.
