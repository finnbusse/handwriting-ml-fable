# Which lines does a new writer write?

Id lists for `python -m hw.train --lines-only --no-legacy --limit-ids data/selections/<list>.txt`
(docs/SPEC.md, section 3.1).  Each file names N training lines of the main writer's capture-app
recordings, one id per line.  They answer one question: with only N lines, does it matter *which*
sentences were written?

| list | rule |
|---|---|
| `first_N` | the N earliest lines by recording time (what a new writer has after N lines) |
| `random0_N`, `random1_N` | N lines at random (two draws) |
| `coverage_N` | N lines chosen greedily so that every character is seen as often as possible |
| `noumlaut_N` | the N earliest lines without ä ö ü Ä Ö Ü (the counter-test) |

N is 20, 50 and 100.  The lists were drawn from the 188 training-side lines of the 204 recordings
of 2026-11-26 (16 are held out by `hw.dataset.split`); none of them is a held-out line, and a run
stops when one would be.  Characters covered at N = 50 (distinct characters / umlauts and ß /
digits): first 82 / 36 / 63, random 84–86 / 42 / 45–74, coverage 91 / 55 / 94, noumlaut 81 / 5 / 65.
