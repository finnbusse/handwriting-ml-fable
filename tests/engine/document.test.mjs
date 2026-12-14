// The page mode's layout (web/js/generate/document.js) on pieces written by the
// fixture model: rulings, margins, line and page breaks, size evening, determinism.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HandwritingModel, makeRandom, writePiece } from '../../web/js/engine/engine.js';
import {
  planDocument, pieceSeed, paperGeometry, preparePiece, layoutDocument, relayoutDocument, wordAt, pieceBoxes,
  sizeCorrection, typicalSize, sitLine, paginate, DOC_PAPERS, PAGE, MARGIN, SIZE_CLAMP,
} from '../../web/js/generate/document.js';
import { parseMarkup } from '../../web/js/generate/markup.js';
import { createLayouts, serve, penOrder, settledPieces, FIRST_PIECES } from '../../web/js/generate/pen.js';
import { decisions } from '../../web/js/diag.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
if (!fs.existsSync(path.join(dir, 'model.json'))) { console.log('SKIP: no fixtures'); process.exit(0); }
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
const bin = fs.readFileSync(path.join(dir, 'model.bin'));
const model = new HandwritingModel(manifest, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
const opts = { gapXh: model.gapXh, sizeByBias: manifest.size_by_bias };

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

// 1. text -> paragraphs -> pieces, seeds
const plan0 = planDocument('Erste Zeile hier\n\nnach einer Leerzeile\nund direkt darunter\n\n\n', (t) => model.normalize(t));
check(JSON.stringify(plan0.paragraphs.map((p) => p.length)) === '[1,0,1,1]', `paragraphs ${JSON.stringify(plan0.paragraphs)}: an empty line stays, trailing ones go`);
check(plan0.pieces.every((p, i) => p.index === i), 'pieces are numbered in text order');
const ends = planDocument('alt\rmac\r\nwin\nunix\r\rx', (t) => model.normalize(t));
check(JSON.stringify(ends.paragraphs.map((p) => p.map((i) => ends.pieces[i].text))) === '[["alt"],["mac"],["win"],["unix"],[],["x"]]', `line ends: \\r, \\r\\n and \\n each start a line (${JSON.stringify(ends.paragraphs)})`);
const quoted = planDocument('Er rief: „Süße Ähre“ – 3,50 €', (t) => model.normalize(t));
const typedAll = quoted.pieces.flatMap((p) => p.typed), normAll = quoted.pieces.flatMap((p) => p.text.split(' '));
check(typedAll.join(' ') === 'Er rief: „Süße Ähre“ – 3,50 €' && typedAll.length === normAll.length, `typed words kept beside the model's (${JSON.stringify(typedAll)} / ${JSON.stringify(normAll)})`);
const seeds = new Set(Array.from({ length: 500 }, (_, i) => pieceSeed(7, i)));
check(seeds.size === 500, 'piece seeds differ');
check(pieceSeed(7, 3) === pieceSeed(7, 3) && pieceSeed(7, 3) !== pieceSeed(7, 3, 1) && pieceSeed(7, 3) !== pieceSeed(8, 3), 'seed depends on document seed, index and version only');

// 2. rulings
const lin = paperGeometry('liniert'), kar = paperGeometry('kariert'), bla = paperGeometry('blanko');
check(lin.baselines.length === 33 && lin.baselines[0] === 24 && lin.baselines.every((y, i) => near(y, 24 + 8 * i, 1e-9)), 'liniert: a line every 8 mm from 24 mm');
check(PAGE.height - lin.baselines.at(-1) >= 12 && PAGE.height - lin.baselines.at(-1) - 8 < 12, 'liniert: last line at least 12 mm above the edge, no room for one more');
check(lin.ruling.ys.length === lin.baselines.length && lin.ruling.xs.length === 0, 'liniert: one rule per line');
check(kar.baselines.every((y, i) => i === 0 || near(y - kar.baselines[i - 1], 10, 1e-9)), 'kariert: 10 mm from line to line');
check(kar.baselines.every((y) => kar.ruling.ys.some((g) => near(g, y))), 'kariert: every baseline on a grid line');
check(kar.ruling.ys.every((y, i) => i === 0 || near(y - kar.ruling.ys[i - 1], 5, 1e-9)) && kar.ruling.xs.some((x) => near(x, MARGIN.left)), 'kariert: 5 mm grid, the left margin on a grid line');
check(kar.baselines[0] >= 24 && PAGE.height - kar.baselines.at(-1) >= 12, 'kariert: inside the same top and bottom room');
check(bla.ruling.ys.length === 0 && bla.ruling.xs.length === 0 && bla.baselines.length === 33, 'blanko: no ruling, the lines of liniert');
check(paperGeometry('liniert', 'klein').xh < lin.xh && lin.xh < paperGeometry('liniert', 'gross').xh, 'three letter sizes');

// 3. real pieces from the fixture model (one attempt each, as the worker's first try)
const text = 'Liebe Grüße aus dem Urlaub!\n\nDas Wetter ist herrlich, und wir waren heute schon schwimmen. Morgen geht es weiter.';
const plan = planDocument(text, (t) => model.normalize(t));
const t0 = performance.now();
const written = plan.pieces.map((p) => preparePiece(writePiece(model, p.text, { bias: 0.4, random: makeRandom(pieceSeed(5, p.index)) }), model.xhModel));
const writeMs = performance.now() - t0;
check(written.every((w) => w.words.length && Number.isFinite(w.estimate)), 'every piece prepared, with a size estimate');

function facts(doc, label) {
  const g = doc.geometry;
  for (const [pi, page] of doc.pages.entries()) {
    check(page.words.length > 0, `${label}: page ${pi + 1} is not empty`);
    check(page.words[0].line === 0, `${label}: page ${pi + 1} starts on its first line`);
    for (const w of page.words) {
      check(g.baselines.some((y) => near(y, w.baseline)), `${label}: ${w.text} on a baseline`);
      if (g.ruling.ys.length) check(g.ruling.ys.some((y) => near(y, w.baseline)), `${label}: ${w.text} on a ruling line`);
      check(w.line < g.baselines.length, `${label}: line ${w.line} exists`);
    }
    for (const q of page.strokes) {
      for (let i = 0; i < q.length; i += 3) {
        if (q[i] < g.left - 0.5 - 1e-6 || q[i] > g.right + 1e-6 || q[i + 1] < 0 || q[i + 1] > PAGE.height) { check(false, `${label}: ink at ${q[i].toFixed(2)}, ${q[i + 1].toFixed(2)} outside the margins`); return; }
      }
    }
  }
}

const settings = (paper, seed = 3) => ({ paper, size: 'mittel', bias: 0.4, seed });
for (const paper of DOC_PAPERS) {
  const doc = layoutDocument(plan, written, settings(paper), opts);
  facts(doc, `short ${paper}`);
  check(doc.complete && doc.placed === plan.pieces.length && doc.pages.length === 1, `short ${paper}: one complete page`);
  const lines = doc.pages[0].words.map((w) => w.line);
  const second = doc.pages[0].words.find((w) => w.piece === plan.paragraphs[2][0]);
  check(second && second.line === Math.max(...doc.pages[0].words.filter((w) => w.piece < second.piece).map((w) => w.line)) + 2, `short ${paper}: the empty line stays empty`);
  check(lines.every((l, i) => i === 0 || l >= lines[i - 1]), `short ${paper}: words flow downwards`);
}

// same seed, same document; another seed moves the gaps and line starts only
const a = layoutDocument(plan, written, settings('liniert', 3), opts), b = layoutDocument(plan, written, settings('liniert', 3), opts);
const json = (d) => JSON.stringify(d, (k, v) => (v instanceof Float32Array ? Array.from(v) : v));
check(json(a) === json(b), 'same seed gives the same document');
const c = layoutDocument(plan, written, settings('liniert', 4), opts);
check(json(a) !== json(c), 'another seed changes the layout');
const starts = a.pages[0].words.filter((w, i, ws) => i === 0 || ws[i - 1].line !== w.line).map((w) => w.x - MARGIN.left);
check(starts.every((d) => Math.abs(d) <= 0.5) && new Set(starts.map((d) => d.toFixed(3))).size > 1, `line starts vary by less than 0.5 mm: ${starts.map((d) => d.toFixed(2))}`);

// a text of one word; a word wider than a line
const one = planDocument('Hallo', (t) => model.normalize(t));
const oneDoc = layoutDocument(one, [preparePiece(writePiece(model, 'Hallo', { bias: 0.4, random: makeRandom(9) }), model.xhModel)], settings('kariert'), opts);
facts(oneDoc, 'one word');
check(oneDoc.pages.length === 1 && oneDoc.pages[0].words.length === 1 && oneDoc.pages[0].words[0].text === 'Hallo', 'one word: one word on one page');
const wide = (() => {      // a piece of one word 400 xh long, as a zigzag on the baseline
  const p = []; for (let i = 0; i <= 800; i++) p.push(i * 0.5, i % 2 ? -1 : 0, i === 800 ? 1 : 0);
  return { text: 'Riesenwort', ok: true, problems: [], estimate: NaN, words: [{ text: 'Riesenwort', points: new Float32Array(p), level: 0, x0: 0, x1: 400, size: 1 }] };
})();
const longPlan = planDocument('kurz davor Riesenwort danach', (t) => t);
const longWritten = [written[0], wide, written[1]];
const longDoc = layoutDocument({ paragraphs: [[0, 1, 2]], pieces: longPlan.pieces.slice(0, 3) }, longWritten, settings('liniert'), opts);
facts(longDoc, 'long word');
const big = longDoc.pages[0].words.find((w) => w.text === 'Riesenwort');
check(big && big.width <= longDoc.geometry.right - longDoc.geometry.left + 1e-6, 'a word longer than a line is made to fit');
check(big && longDoc.pages[0].words.filter((w) => w.line === big.line).length === 1, 'and stands on a line of its own');

// 4. three pages: the real pieces again and again
const many = [];
for (let k = 0; k < 24; k++) many.push(...text.split('\n').filter(Boolean));
const bigText = many.join('\n') + '\n\n' + many.slice(0, 4).join(' ');
const bigPlan = planDocument(bigText, (t) => model.normalize(t));
const pool = written.filter((w) => w.words.length > 1);
const bigWritten = bigPlan.pieces.map((p, i) => pool[i % pool.length]);
for (const paper of DOC_PAPERS) {
  const doc = layoutDocument(bigPlan, bigWritten, settings(paper), opts);
  facts(doc, `long ${paper}`);
  check(doc.pages.length >= 3, `long ${paper}: ${doc.pages.length} pages`);
  check(doc.pages.slice(0, -1).every((p) => Math.max(...p.words.map((w) => w.line)) >= doc.geometry.baselines.length - 2), `long ${paper}: pages are filled before the next one starts`);
  check(doc.pieces.every((p) => p && p.page < doc.pages.length), `long ${paper}: every piece knows its page`);
}

// 5. partly written, a piece rewritten, tapping a word
const k = Math.floor(bigPlan.pieces.length / 2);
const partial = bigWritten.slice(); partial[k] = undefined; partial[k + 3] = undefined;
const full = layoutDocument(bigPlan, bigWritten, settings('liniert'), opts);
const half = layoutDocument(bigPlan, partial, settings('liniert'), opts);
check(!half.complete && half.placed === k, `partial: stops at the first missing piece (${half.placed} of ${k})`);
const wordsOf = (d, upTo) => d.pages.flatMap((p, i) => p.words.filter((w) => w.piece < upTo).map((w) => [i, w.text, w.x.toFixed(4), w.baseline]));
check(JSON.stringify(wordsOf(half, k)) === JSON.stringify(wordsOf(full, k)), 'partial: what is shown already does not move when the rest arrives');
check(k > 12 && half.typical === full.typical, 'partial: the typical size is known from the first pieces');
const swapped = bigWritten.slice(); swapped[k] = pool[(k + 1) % pool.length];
const re = relayoutDocument(full, bigPlan, swapped, opts);
check(JSON.stringify(wordsOf(re, k)) === JSON.stringify(wordsOf(full, k)), 'rewrite: nothing before the piece moves');
check(re.typical === full.typical, 'rewrite: the typical size is kept');
const target = full.pages[0].words[5];
const cx = (target.box[0] + target.box[2]) / 2, cy = target.baseline - 0.5;
const hit = wordAt(full, 0, cx, cy);
check(hit && hit.word === target && hit.piece === target.piece, 'tap on a word finds it and its piece');
check(wordAt(full, 0, 5, 5) === null, 'tap on the empty margin finds nothing');
check(pieceBoxes(full, target.piece).length >= 1 && pieceBoxes(full, target.piece).every((b) => b.box[2] > b.box[0]), 'boxes of a piece for marking it');

// 5b. words the network put above the line are set on it, broken pieces are flagged
const lift = (w, dy) => { const p = new Float32Array(w.points); for (let i = 1; i < p.length; i += 3) p[i] -= dy; return p; };
const short = written.flatMap((pc) => pc.words).find((w) => [...w.text].length <= 2 && /^[a-zäöü]+$/u.test(w.text) && !/[gjpqyfz]/u.test(w.text));
if (short) {
  const sit0 = sitLine(short.points, 2), sit1 = sitLine(lift(short, 1), 2);
  check(Number.isFinite(sit0) && Math.abs(sit0 - short.level) < 0.4, `sitLine finds the line of a short word (${short.text}: ${sit0.toFixed(2)})`);
  check(Math.abs(sit1 - (sit0 - 1)) < 0.05, 'sitLine follows a short word lifted by 1 xh');
} else check(false, 'the test text has a short word');
{
  // every laid-out word with letters sits on its line by its own letter bottoms
  const g = full.geometry, off = [];
  full.pages.forEach((page) => page.words.forEach((w, i) => {
    if (!/[\p{L}\p{N}]/u.test(w.text)) return;
    const q = page.strokes[i], p = new Float32Array(q);
    for (let j = 0; j < p.length; j += 3) { p[j] /= g.xh; p[j + 1] = (p[j + 1] - w.baseline) / g.xh; }
    const sit = sitLine(p, 2.5);
    if (Number.isFinite(sit) && Math.abs(sit) > 0.6) off.push(`${w.text} ${sit.toFixed(2)} xh`);
  }));
  check(off.length === 0, `every word sits on its line within 0.6 xh (${off.join(', ')})`);
  // a word the network wrote 2.2 xh too high (beyond wordLevel's reach): set on the line all the same
  const k = written.findIndex((pc) => pc.words.length >= 4);
  if (k >= 0) {
    const raw = writePiece(model, plan.pieces[k].text, { bias: 0.4, random: makeRandom(pieceSeed(5, k)) });
    const wi = 2, from = written[k].words.slice(0, wi).reduce((n, w) => n + w.points.length, 0), to = from + written[k].words[wi].points.length;
    const pts = new Float32Array(raw.points);
    for (let j = from + 1; j < to; j += 3) pts[j] -= 2.2 * model.xhModel;
    const lifted = preparePiece({ ...raw, points: pts }, model.xhModel);
    const w0 = written[k].words[wi], w1 = lifted.words[wi];
    const off = w1 ? sitLine(w1.points, 2.5) - w1.level : NaN;
    check(w1 && w1.text === w0.text && w1.level < -1.5 && Math.abs(off) < 0.3, `'${w0.text}' lifted by 2.2 xh is moved back onto the line (level ${w0.level.toFixed(2)} -> ${w1 && w1.level.toFixed(2)}, off ${off.toFixed(2)})`);
  } else check(false, 'the test text has a piece of 4 words');
  check(written.every((pc) => Array.isArray(pc.flags)) && written.filter((pc) => pc.flags.length).length <= 2, `few test pieces flagged (${written.map((pc) => pc.flags.join('|')).filter(Boolean).join('; ')})`);
}

// 6. size evening
const est = written.map((w) => w.estimate);
const typ = typicalSize(written);
const after = est.map((e) => e + Math.log(sizeCorrection(e, typ)));
const sd = (v) => { const m = v.reduce((s, x) => s + x, 0) / v.length; return Math.sqrt(v.reduce((s, x) => s + (x - m) ** 2, 0) / v.length); };
check(sd(after) < sd(est), `size evening narrows the estimated size: sd ${sd(est).toFixed(3)} -> ${sd(after).toFixed(3)}`);
check(written.every((w) => { const f = sizeCorrection(w.estimate, typ); return f >= SIZE_CLAMP[0] && f <= SIZE_CLAMP[1]; }), 'corrections stay inside the clamp');
check(sizeCorrection(NaN, typ) === 1 && sizeCorrection(typ + 5, typ) === SIZE_CLAMP[0] && sizeCorrection(typ - 5, typ) === SIZE_CLAMP[1], 'no estimate: no correction; far off: clamped');

// 7. long texts (no length limit on the field): ink without the model, every character a
//    zigzag of three points, a piece's words as its text has them (preparePiece's shape)
const inkOf = (pl) => ({
  text: pl.text, ok: true, problems: [], flags: [], estimate: 1,
  words: pl.text.split(' ').map((t) => {
    const n = [...t].length, p = new Float32Array(9 * n);
    for (let j = 0; j < n; j++) { const x = 0.6 * j; p[9 * j] = x; p[9 * j + 3] = x + 0.3; p[9 * j + 4] = -1; p[9 * j + 6] = x + 0.6; p[9 * j + 8] = j === n - 1 ? 1 : 0; }
    return { text: t, points: p, level: 0, x0: 0, x1: 0.6 * n, size: 1 };
  }),
});
const SENT = ['Die Stadt wuchs mit dem Handel und dem Handwerk.', 'Viele zogen vom Land in die Städte, weil sie dort Arbeit suchten.',
  'Die Zünfte regelten Preise und die Ausbildung der Lehrlinge.', 'Als die Pest ausbrach, starb fast die Hälfte der Menschen.', 'Wer ein Jahr in der Stadt lebte, war frei.'];
/** About `target` characters of Markdown: headings, marks, arrows, lists, tables, boxes. */
function longText(target) {
  const out = ['# Die Stadt im Mittelalter', ''];
  const t = (k) => SENT[k % SENT.length];
  for (let i = 0, len = 0; len < target; i++) {
    const lines = [`## ${i + 1}. Abschnitt`, `${t(i)} **${t(i + 1)}** ${t(i + 2)} ==${t(i + 3)}== -> ${t(i + 4)}`, '',
      `- ${t(i + 1)}`, `  - ${t(i + 2)}`, `1. ${t(i + 3)}`, `2. ${t(i + 4)}`, `- [x] ${t(i)}`, '',
      ...(i % 3 === 0 ? ['| Begriff | Erklärung | Jahr |', '|:--|:--|--:|', `| Zunft | ${t(i)} | ${1200 + i} |`, `| Markt | ${t(i + 1)} | ${1300 + i} |`, ''] : []),
      ...(i % 4 === 1 ? [`> **Merke:** ${t(i + 2)}`, `> ${t(i + 3)}`, ''] : []),
      `${t(i + 2)} ${t(i + 3)} ${t(i + 4)}`, ''];
    for (const l of lines) { out.push(l); len += l.length + 1; }
  }
  return out.join('\n');
}
const since = (t0) => performance.now() - t0;
const set7 = { paper: 'liniert', seed: 7, bias: 0.4 };
{
  // a token of 200 000 characters (a pasted URL) in a document with marks: planned and laid
  // out, not 'Maximum call stack size exceeded'
  let ok = true, msg = '';
  try {
    const p = planDocument(parseMarkup(`# Link\n\nhttps://example.com/?q=${'a'.repeat(200000)} und **mehr**`, 'markdown'), (x) => model.normalize(x));
    const d = layoutDocument(p, p.pieces.map(inkOf), set7, opts);
    ok = d.complete && p.pieces.some((pc) => pc.text.length > 200000);
  } catch (e) { ok = false; msg = String(e); }
  check(ok, `a 200 000-character token is planned and laid out ${msg}`);
}
{
  // a document of 400 000 characters plans and lays out in time (generous bounds for a loaded
  // machine: here about 1 and 3 s), the model's normalize asked once per distinct character
  const text = longText(400000);
  const doc = parseMarkup(text, 'markdown');
  let calls = 0;
  let t0 = performance.now();
  const p = planDocument(doc, (x) => { calls++; return model.normalize(x); });
  const planMs = since(t0);
  const ink = p.pieces.map(inkOf);
  t0 = performance.now();
  const d = layoutDocument(p, ink, set7, opts);
  const layMs = since(t0);
  check(planMs < 30000 && layMs < 90000, `400 000 characters: plan ${planMs.toFixed(0)} ms, layout ${layMs.toFixed(0)} ms (${p.pieces.length} pieces, ${d.pages.length} pages)`);
  check(d.complete && d.pages.length > 150 && d.pages.every((pg) => pg.words.length), `400 000 characters: every piece placed, no empty page (${d.placed} of ${p.pieces.length}, ${d.pages.length} pages)`);
  check(calls < text.length / 3, `normalize asked ${calls} times for ${text.length} characters (once per token and per distinct character)`);
}
{
  // pagination (paginate) as it was, a row's chain walked from every row: the same pages for
  // any rows, and linear where that was quadratic (a box or a heading longer than a page)
  const reference = (rows, nLines) => {
    const pagesRows = [];
    let cur = null, line = 0, chainUntil = -1;
    const chainEnd = (r) => {
      let e = r;
      for (;;) {
        if (rows[e].box !== null && rows[e].kind !== 'break') while (e + 1 < rows.length && rows[e + 1].box === rows[e].box) e++;
        if (rows[e].trow !== undefined) while (e + 1 < rows.length && rows[e + 1].trow === rows[e].trow) e++;
        if (!rows[e].keep) return e;
        let n = e + 1;
        while (n < rows.length && rows[n].kind === 'blank') n++;
        if (n >= rows.length || rows[n].kind === 'break') return e;
        e = n;
      }
    };
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (row.kind === 'break') { cur = null; continue; }
      if (r > chainUntil && row.kind !== 'blank' && (row.keep || row.box !== null || row.trow !== undefined)) {
        let e = chainEnd(r);
        if (e - r + 1 > nLines && row.keep) { e = r; while (rows[e].keep && e + 1 < rows.length) e++; }
        if (e - r + 1 <= nLines) { if (cur && line + (e - r + 1) > nLines) cur = null; chainUntil = e; }
      }
      if (row.kind === 'blank' && !cur) continue;
      if (!cur) { cur = []; pagesRows.push(cur); line = 0; }
      row.page = pagesRows.length - 1; row.line = line; cur.push(row);
      if (++line >= nLines) cur = null;
    }
    return pagesRows;
  };
  const rnd = makeRandom(11);
  let differ = 0;
  for (let c = 0; c < 3000; c++) {
    const rows = [], n = 1 + Math.floor(rnd.uniform() * 300), nLines = 2 + Math.floor(rnd.uniform() * 40);
    let box = null, trow;
    for (let r = 0; r < n; r++) {
      const u = rnd.uniform();
      if (rnd.uniform() < 0.15) box = rnd.uniform() < 0.4 ? null : Math.floor(rnd.uniform() * 4);
      if (rnd.uniform() < 0.2) trow = rnd.uniform() < 0.5 ? undefined : Math.floor(rnd.uniform() * 5);
      const kind = u < 0.2 ? 'blank' : u < 0.24 ? 'break' : u < 0.27 ? 'rule' : 'text';
      rows.push({ kind, box: kind === 'break' && rnd.uniform() < 0.8 ? null : box, ...(trow !== undefined ? { trow } : {}), ...(rnd.uniform() < (c % 2 ? 0.6 : 0.12) ? { keep: true } : {}) });
    }
    const a = rows.map((x) => ({ ...x })), b = rows.map((x) => ({ ...x }));
    const pa = paginate(a, nLines), pb = reference(b, nLines);
    const at = (rs, ps) => JSON.stringify([rs.map((x) => [x.page, x.line]), ps.map((pg) => pg.length)]);
    if (at(a, pa) !== at(b, pb)) differ++;
  }
  check(differ === 0, `paginate places rows as before (${differ} of 3000 random row lists differ)`);
  // a box and a heading far longer than a page: the same pages as before (a few thousand
  // rows), and a million rows in about 100 ms (many minutes before)
  const longRows = (box, heading) => {
    const rows = [];
    for (let r = 0; r < box; r++) rows.push({ kind: 'text', box: 1 });
    for (let r = 0; r < heading; r++) rows.push({ kind: 'text', box: null, keep: true });
    rows.push({ kind: 'text', box: null });
    return rows;
  };
  const small = longRows(5000, 2000), sa = small.map((x) => ({ ...x })), sb = small.map((x) => ({ ...x }));
  check(JSON.stringify(paginate(sa, 33).map((pg) => pg.length)) === JSON.stringify(reference(sb, 33).map((pg) => pg.length)), 'a box and a heading longer than a page: paginated as before');
  const big = longRows(1000000, 300000);
  const t0 = performance.now();
  const pages = paginate(big, 33);
  check(since(t0) < 5000 && pages.length >= Math.ceil(big.length / 33), `a million rows in one box and a heading of 300 000: paginated in ${since(t0).toFixed(0)} ms, ${pages.length} pages`);
  // a quoted e-mail of 400 000 characters ('> ' on every line, one box) lays out in time
  const mail = longText(400000).replace(/^\|.*$/gm, '').replace(/[#>*=]|-> |^- |^\d\. /gm, '').split('\n').map((l) => `> ${l}`).join('\n');
  const mp = planDocument(parseMarkup(mail, 'markdown'), (x) => model.normalize(x));
  const q0 = performance.now();
  const md = layoutDocument(mp, mp.pieces.map(inkOf), set7, opts);
  check(since(q0) < 90000 && md.complete && md.pages.length > 200 && md.pages.every((pg) => pg.frames.length === 1), `a quoted e-mail of ${mail.length} characters: laid out in ${since(q0).toFixed(0)} ms, ${md.pages.length} pages, one frame on each`);
}
{
  // settledPieces over a numbered list of 150 000 items (more than a call takes arguments)
  const n = 150000, plan = { rich: true, pieces: [], paragraphs: [], lines: [], blocks: [] };
  for (let i = 0; i < n; i++) {
    plan.pieces.push({ index: i, text: `${i + 1}. Eintrag`, para: i, block: i });
    plan.paragraphs.push([i]); plan.lines.push({ block: i, kind: 'text' });
    plan.blocks.push({ type: 'item', marker: 'number', level: 1, align: 'left', box: null, lines: [i] });
  }
  let got = null;
  try { got = settledPieces(plan, [{}, {}], true, null); } catch (e) { got = String(e); }
  check(got === 0, `settledPieces over a numbered list of ${n} items: held at its start (${got})`);
}

// 8. the layout worker (pen.js: createLayouts) with a stand-in Worker that answers through
//    serve() as pen.js does in a worker: messages cloned, buffers handed over
globalThis.self = globalThis;
const workers = [];
class FakeWorker {
  constructor() { this.runs = new Map(); this.hang = FakeWorker.hang; this.broken = FakeWorker.broken; this.served = 0; this.skipped = 0; this.head = null; workers.push(this); }
  postMessage(m) {
    const data = structuredClone(m);
    setTimeout(() => {
      if (this.dead || (this.hang && data.op === 'layout')) return;
      // broken: a layout fails at once (the worker's error event)
      if (this.broken && data.op === 'layout') { if (this.onerror) this.onerror({ message: 'test: broken' }); return; }
      const out = serve(this.runs, data);
      if (!out) return;
      this.served++;
      // the answer before given again (nothing it read came): its doc head is the same object
      if (out.msg.doc && out.msg.doc === this.head) this.skipped++;
      this.head = out.msg.doc;
      const msg = structuredClone(out.msg, { transfer: out.transfer });
      if (this.onmessage) this.onmessage({ data: msg });
    }, FakeWorker.delay);
  }
  terminate() { this.dead = true; }
}
FakeWorker.hang = false; FakeWorker.broken = false; FakeWorker.delay = 0;
globalThis.Worker = FakeWorker;
const until = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res('timeout'), ms))]);
// what the layout is when done here from scratch (as pen.js's layoutRun)
function direct(plan, written, settings) {
  const fixed = written.slice(0, FIRST_PIECES).filter(Boolean).length === Math.min(FIRST_PIECES, plan.pieces.length);
  const d = layoutDocument(plan, written, settings, { ...opts, typical: fixed ? typicalSize(written, FIRST_PIECES) : undefined });
  return { doc: d, order: penOrder(d, plan), settled: settledPieces(plan, written, fixed, d), fixed };
}
const bytes = (res) => {
  if (!res || typeof res !== 'object') return String(res);
  const d = res.doc, pages = d.pages.map((p) => ({ ...p, strokes: p.strokes.map((q) => Array.from(q)), bands: (p.bands || []).map((b) => ({ ...b, points: Array.from(b.points) })) }));
  return JSON.stringify([{ ...d, pages, keys: Object.keys(d), holes: Object.keys(d.pieces), n: d.pieces.length }, res.order.map((o) => Array.from(o)), res.settled, res.fixed]);
};
{
  // round after round, pieces coming out of order and a rewrite: what the page gets is what a
  // layout here gives, a page that came out as before the same object as before
  const src = parseMarkup(longText(9000), 'markdown');
  const p = planDocument(src, (x) => model.normalize(x)), ink = p.pieces.map(inkOf), N = p.pieces.length;
  const L = createLayouts(), have = [];
  L.start(1, p, opts);
  let rounds = 0, same = 0, wrong = 0, prev = [];
  const arrive = [...Array(N).keys()];
  for (let i = 0; i + 3 < N; i += 4) arrive.splice(i, 4, arrive[i + 2], arrive[i], arrive[i + 3], arrive[i + 1]);
  for (let j = 0; j < N; j++) {
    const i = arrive[j];
    have[i] = ink[i]; L.piece(1, i, ink[i]);
    if (j % 23 && j !== N - 1) continue;
    if (j === 230) { const w = inkOf({ text: p.pieces[2].text }); w.words[0].x1 *= 1.3; have[2] = w; L.piece(1, 2, w); }   // a rewrite
    const settings = { ...set7, paper: j % 5 === 0 ? 'kariert' : 'liniert' };
    const got = await L.layout(1, settings);
    rounds++;
    if (bytes(got) !== bytes(direct(p, have, settings))) wrong++;
    same += got.doc.pages.filter((pg, k) => pg === prev[k]).length;
    prev = got.doc.pages;
  }
  check(wrong === 0 && rounds > 20, `the worker's answers are the layout done here (${wrong} of ${rounds} rounds differ)`);
  check(same > rounds, `pages that came out as before are kept, not sent again (${same} in ${rounds} rounds)`);
  check(L.offThread && workers.length === 1, 'laid out in the worker throughout');
  // the deadline grows with the work: 15 s at least, 2 ms a piece, ten rounds as the last
  check(L.deadline(1) === Math.max(15000, 2 * N), `deadline ${L.deadline(1)} ms for ${N} pieces`);
  FakeWorker.delay = 1700;
  await L.layout(1, set7);
  check(L.deadline(1) >= 17000, `deadline ${L.deadline(1)} ms after a round of 1.7 s: ten times that`);
  FakeWorker.delay = 0;
}
{
  // a piece held back while the ones after it come: the layout stops at it, so the answer is
  // the one before, given again without laying out; not when a number label comes (its
  // list's text column follows all of its labels), a rewrite before it, or other settings
  const list = Array.from({ length: 14 }, (_, i) => `${i + 1}. Eintrag Nummer ${i + 1} mit etwas Text`).join('\n');
  const p = planDocument(parseMarkup(`# Liste\n\n${list}\n\nEin Absatz mit etwas Text dazwischen.\n\n${list}`, 'markdown'), (x) => model.normalize(x));
  const ink = p.pieces.map(inkOf), N = p.pieces.length, have = [];
  const label = (i) => p.lines.some((l) => l.items.some((it) => it.label && it.piece === i));
  const L = createLayouts(), wk = workers[workers.length - 1];
  L.start(2, p, opts);
  const hold = p.pieces.findIndex((pc, i) => i > 8 && label(i));      // the third or so item of the first list
  let wrong = 0, rounds = 0;
  const round = async (settings = set7) => { const got = await L.layout(2, settings); rounds++; if (bytes(got) !== bytes(direct(p, have, settings))) wrong++; };
  for (let i = 0; i < N; i++) if (i !== hold) { have[i] = ink[i]; L.piece(2, i, ink[i]); if (i > hold || i % 3 === 0) await round(i % 11 === 0 ? { ...set7, size: 'gross' } : set7); }
  const skipped = wk.skipped;
  const w = inkOf({ text: p.pieces[1].text }); w.words[0].x1 *= 1.2; have[1] = w; L.piece(2, 1, w); await round();     // a rewrite before it
  have[hold] = ink[hold]; L.piece(2, hold, ink[hold]); await round();
  check(wrong === 0 && skipped > 10 && skipped < rounds - 10 && wk.skipped === skipped, `a piece held back: the answer before given again ${skipped} times in ${rounds} rounds, and every answer the layout done here (${wrong} differ)`);
}
{
  // a small document whose worker does not answer: laid out here, as before
  self.HW_TEST_LIMITS = { layout: 150 };
  FakeWorker.hang = true;
  workers.length = 0;
  const p = planDocument(longText(3000), (x) => model.normalize(x)), ink = p.pieces.map(inkOf);
  const L = createLayouts();
  L.start(1, p, opts);
  ink.forEach((w, i) => L.piece(1, i, w));
  const got = await until(L.layout(1, set7), 5000);
  check(bytes(got) === bytes(direct(p, ink, set7)) && !L.offThread && decisions().layout.value === 'direkt', `a small document without an answer: laid out here (${decisions().layout.value})`);
  FakeWorker.hang = false;
}
{
  // a big one (more than 3 000 pieces) whose worker stops answering: a new worker gets the
  // run again and answers; nothing is laid out here
  workers.length = 0;
  const p = planDocument(longText(80000).replace(/^\|.*$/gm, ''), (x) => model.normalize(x)), ink = p.pieces.map(inkOf), N = p.pieces.length;
  const L = createLayouts();
  L.start(7, p, opts);
  ink.forEach((w, i) => { if (i < 40) L.piece(7, i, w); });
  await L.layout(7, set7, { writing: true });         // it has answered: it runs here
  workers[0].hang = true;
  ink.forEach((w, i) => { if (i >= 40 && i < N - 9) L.piece(7, i, w); });
  const got = await until(L.layout(7, set7, { writing: true }), 20000);
  const part = ink.map((w, i) => (i < N - 9 ? w : undefined));
  check(N > 3000 && workers.length === 2 && workers[1].served >= 1 && L.offThread && bytes(got) === bytes(direct(p, part, set7)), `a big document without an answer: a new worker lays it out (${N} pieces, ${workers.length} workers)`);
  // that one fails, and so do the two after it (a worker that answered starts the count of
  // new ones again): not laid out here while it is written and pieces are missing
  FakeWorker.broken = true;
  workers[1].broken = true;
  const none = await until(L.layout(7, set7, { writing: true }), 20000);
  check(none === null && workers.length === 4 && !L.offThread, `no worker answers a big document: not laid out here while it is written (${bytes(none).slice(0, 40)}, ${workers.length} workers)`);
  // the run stops with pieces missing (Anhalten, an engine failed twice): laid out here, and
  // again for a rewrite while it stands
  const halted = await until(L.layout(7, set7), 20000);
  check(bytes(halted) === bytes(direct(p, part, set7)) && halted.doc.placed === N - 9, `stopped with pieces missing: laid out here (${halted && halted.doc.placed} of ${N - 9} written)`);
  const re = inkOf({ text: p.pieces[3].text }); re.words[0].x1 *= 1.25; part[3] = re; L.piece(7, 3, re);
  const again = await until(L.layout(7, set7), 20000);
  check(bytes(again) === bytes(direct(p, part, set7)), 'a rewrite while stopped: laid out here');
  check(await until(L.layout(7, set7, { writing: true }), 20000) === null, 'written on ("Fortsetzen"): not laid out here while pieces are missing');
  ink.forEach((w, i) => { if (i >= N - 9) { part[i] = w; L.piece(7, i, w); } });
  const all = await until(L.layout(7, set7, { writing: true }), 60000);
  check(bytes(all) === bytes(direct(p, part, set7)) && workers.length === 4, 'every piece written: laid out here once');
  FakeWorker.broken = false;
}
{
  // a worker that never answers (one that does not load): no new one, every layout here as
  // before, a big document too, while it is written
  workers.length = 0;
  FakeWorker.broken = true;
  const p = planDocument(longText(80000).replace(/^\|.*$/gm, ''), (x) => model.normalize(x)), ink = p.pieces.map(inkOf), N = p.pieces.length;
  const L = createLayouts();
  L.start(8, p, opts);
  const part = ink.map((w, i) => (i < N - 9 ? w : undefined));
  part.forEach((w, i) => { if (w) L.piece(8, i, w); });
  const got = await until(L.layout(8, set7, { writing: true }), 20000);
  const got2 = await until(L.layout(8, set7, { writing: true }), 20000);
  check(bytes(got) === bytes(direct(p, part, set7)) && bytes(got2) === bytes(got) && workers.length === 1 && !L.offThread && decisions().layout.value === 'direkt', `no worker has answered: a big document laid out here while written (${workers.length} workers, ${decisions().layout.value})`);
  FakeWorker.broken = false;
}
{
  // a new worker that answers starts the count again: three failures of a big document, each
  // with a new worker that answers, lay it out in a worker each time
  workers.length = 0;
  const p = planDocument(longText(80000).replace(/^\|.*$/gm, ''), (x) => model.normalize(x)), ink = p.pieces.map(inkOf), N = p.pieces.length;
  const L = createLayouts();
  L.start(9, p, opts);
  const part = [], upTo = (k) => 3100 + Math.floor((k * (N - 9 - 3100)) / 3);
  let ok = 0;
  for (let k = 0; k < 4; k++) {
    for (let i = k ? upTo(k - 1) : 0; i < upTo(k); i++) { part[i] = ink[i]; L.piece(9, i, ink[i]); }
    if (k) workers[workers.length - 1].broken = true;
    const got = await until(L.layout(9, set7, { writing: true }), 20000);
    if (got && bytes(got) === bytes(direct(p, part, set7))) ok++;
  }
  check(ok === 4 && workers.length === 4 && L.offThread && workers[3].served >= 1, `failures far apart: a new worker each time (${workers.length} workers, ${ok} of 4 rounds as here)`);
  self.HW_TEST_LIMITS = undefined;
}
{
  // a line in parts: every part of it is laid out, also after one stopped at a missing piece,
  // and doc.stats counts what is cut there; a piece of it coming is never skipped
  const src = 'Erster Absatz mit Text hier und da.\n\nZweiter Absatz auch mit Text.\n\nLinks steht das {rechts} A -> B C D E F\n\nNoch ein Absatz am Ende.';
  const p = planDocument(parseMarkup(src, 'markdown'), (x) => x), N = p.pieces.length;
  const k = p.lines.findIndex((l) => l.parts), its = p.lines[k].items.filter((it) => it.piece !== undefined);
  const f = its[0].piece, g = its.find((it) => it.piece !== f && p.pieces[it.piece].cuts).piece;
  const one = (pl) => { const w = inkOf({ text: pl.text.replace(/ /g, '_') }); w.text = pl.text; w.words[0].text = pl.text; return w; };   // written as one word
  const runs = new Map(), have = [];
  serve(runs, { op: 'start', id: 1, plan: p, opts, from: null, map: null });
  for (let i = 0; i < N; i++) if (i !== f && i !== g) { have[i] = inkOf(p.pieces[i]); serve(runs, { op: 'piece', id: 1, i, w: have[i] }); }
  const a = serve(runs, { op: 'layout', id: 1, seq: 1, settings: set7 });
  have[g] = one(p.pieces[g]); serve(runs, { op: 'piece', id: 1, i: g, w: have[g] });
  const b = serve(runs, { op: 'layout', id: 1, seq: 2, settings: set7 });
  const d = direct(p, have, set7).doc;
  check(b.msg.doc !== a.msg.doc && JSON.stringify(b.msg.doc.stats) === JSON.stringify(d.stats) && d.stats.cut + d.stats.uncut > 0, `a piece of a line in parts: laid out, not the answer before (stats ${JSON.stringify(b.msg.doc.stats)})`);
}

console.log(JSON.stringify({ pieces: plan.pieces.length, write_ms: Math.round(writeMs), pages_long: full.pages.length, sd_before: +sd(est).toFixed(3), sd_after: +sd(after).toFixed(3), failures }));
process.exit(failures ? 1 : 0);
