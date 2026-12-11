// The pen's entries kept from layout to layout (pen-entries.js) against the way page-view.js
// built and walked them before: all entries built anew after every layout, every question
// answered by walking all of them.  Pieces are synthetic (the real model's points per
// character, no model needed); layouts come one after the other as pieces are written, with
// the layout worker's habit of handing an unchanged page back as the same object (pen.js
// pack).  Checked frame by frame: the entries, the entry the pen writes next, the points that
// wait, what each page shows, the pen's frontier, pieces written again (redo) and pieces kept
// by an update.  Then a text of 400 000 characters: built, updated after its last page
// changed, and written through by the pen, in bounded time and work.
import { planDocument, layoutDocument, typicalSize } from '../../web/js/generate/document.js';
import { penOrder, settledPieces, FIRST_PIECES } from '../../web/js/generate/pen.js';
import { parseMarkup } from '../../web/js/generate/markup.js';
import { PenEntries } from '../../web/js/generate/pen-entries.js';

let failures = 0, checks = 0;
const check = (ok, msg) => { checks++; if (!ok) { failures++; console.log('FAIL', msg); } };

// ---------- pieces, layouts ----------

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** A written piece in preparePiece's shape: 25 points and 1.2 strokes a character. */
function piece(text, seed) {
  const r = rng(seed);
  let x = 0;
  const words = text.split(' ').map((w) => {
    const len = Math.max(1, [...w].length), n = Math.max(3, Math.round(25.2 * len)), wide = 1.69 * len;
    const p = new Float32Array(3 * n), strokeLen = Math.max(3, Math.round(n / Math.max(1, 1.21 * len)));
    for (let k = 0; k < n; k++) {
      p[3 * k] = x + (k / n) * wide + 0.05 * r();
      p[3 * k + 1] = -0.5 - 0.6 * Math.sin(k * 0.7) + 0.05 * r();
      p[3 * k + 2] = (k + 1) % strokeLen === 0 || k === n - 1 ? 1 : 0;
    }
    const word = { text: w, points: p, level: 0, x0: x, x1: x + wide, size: 1 };
    x += wide + 2.5;
    return word;
  });
  return { text, ok: true, problems: [], flags: [], words, estimate: 0.02 * (r() - 0.5) };
}

const SETTINGS = { paper: 'liniert', size: 'mittel', bias: 0.4, seed: 7 };
const sig = (p, step) => { const n = p.length, m = step * Math.floor(n / (2 * step)); return `${n}:${p[0]},${p[1]},${p[m]},${p[m + 1]},${p[n - step]},${p[n - step + 1]}`; };
// pen.js: what the layout worker compares to send a page as { same: true }
const fingerprint = (page) => JSON.stringify([page.words, page.styles, page.arrows, page.markers, page.frames, page.tables, (page.bands || []).map((b) => [b.color, b.line, b.block, sig(b.points, 2)])]) + page.strokes.map((q) => sig(q, 3)).join(';');

/** A run's layouts as the page gets them: pages that came out as before are the objects of
 *  the answer before (pen.js pack and createLayouts). */
function layouts(plan, settings = SETTINGS) {
  let typical, prints = [], pages = [];
  return (written) => {
    const need = Math.min(FIRST_PIECES, plan.pieces.length);
    if (typical === undefined && written.slice(0, need).filter(Boolean).length === need) typical = typicalSize(written, FIRST_PIECES);
    const doc = layoutDocument(plan, written, settings, { typical });
    const order = penOrder(doc, plan);
    const settled = settledPieces(plan, written, typical !== undefined, doc);
    const fps = doc.pages.map(fingerprint);
    doc.pages = doc.pages.map((p, k) => (fps[k] === prints[k] ? pages[k] : p));
    prints = fps; pages = doc.pages;
    return { doc, order, settled };
  };
}

// ---------- page-view.js before: the reference ----------

function oldItems(page) {
  const items = [];
  for (const b of page.bands || []) items.push({ band: b, key: `b${b.color}:${sig(b.points, 2)}` });
  page.strokes.forEach((q, i) => {
    if (!q.length) return;
    const st = page.styles ? page.styles[i] : null;
    items.push({ i, key: `${st ? `${st.color || ''}${st.bold ? '+' : ''}` : ''}:${sig(q, 3)}` });
  });
  return items;
}
function oldBuildG(doc, order) {
  const N = doc.total, rank = new Int32Array(N + 1), G = [];
  doc.pages.forEach((page, p) => {
    const ord = order[p], list = oldItems(page), stroke = new Int32Array(page.strokes.length).fill(-1), band = [];
    list.forEach((it, k) => { if (it.band) band.push(k); else stroke[it.i] = k; });
    if (!ord) return;
    for (let j = 0; j < ord.length; j += 4) {
      const i = ord[j], k = i < 0 ? band[-1 - i] : stroke[i];
      if (k === undefined || k < 0) continue;
      const owner = ord[j + 2];
      G.push({ p, i, k, key: `${p}/${list[k].key}`, need: ord[j + 1], owner, pts: ord[j + 3], rank: rank[owner < 0 ? N : owner]++ });
    }
  });
  return { G, ppp: doc.placed ? G.reduce((a, e) => a + e.pts, 0) / doc.placed : 0, items: doc.pages.map((pg) => oldItems(pg).length) };
}
const before = (pen, e) => !pen.frontier || e.owner < pen.frontier.q || (e.owner === pen.frontier.q && e.rank < pen.frontier.k);
function shownBy(pen, e, settled) {
  if (pen.frontier && e.need > settled) return false;
  const rd = pen.redo.get(e.owner);
  if (rd) return rd.has(e.key);
  return (pen.kept && pen.kept[e.owner] === 1) || before(pen, e);
}
function nextEntry(pen, G, settled) {
  if (pen.redo.size) for (const e of G) { const rd = pen.redo.get(e.owner); if (rd && !rd.has(e.key) && (!pen.frontier || e.need <= settled)) return e; }
  if (!pen.frontier) return null;
  for (const e of G) {
    if (before(pen, e) || pen.redo.has(e.owner) || (pen.kept && pen.kept[e.owner] === 1)) continue;
    return e.need <= settled ? e : null;
  }
  return null;
}
function oldWaiting(pen, G, settled) {
  let w = 0;
  for (const e of G) if (!shownBy(pen, e, settled) && (pen.redo.has(e.owner) || (!pen.frontier || e.need <= settled))) w += e.pts;
  return w;
}
function oldShown(pen, G, settled, items) {
  const shown = items.map((n) => new Uint8Array(n));
  for (const e of G) if (shownBy(pen, e, settled)) shown[e.p][e.k] = 1;
  return shown;
}

// ---------- the two side by side ----------

const penState = (kept = null) => ({ frontier: { q: 0, k: 0 }, kept, redo: new Map() });
const samePen = (a, b) => JSON.stringify([a.frontier, [...a.redo].map(([k, s]) => [k, [...s].sort()])]) === JSON.stringify([b.frontier, [...b.redo].map(([k, s]) => [k, [...s].sort()])]);
const same = (a, b) => a.length === b.length && a.every((v, k) => v === b[k]);

/**
 * A run written piece by piece in rounds (each round one layout), the pen moving some
 * entries a frame; rewrites (`redo` events: [round, piece, halted]) as page-view.js
 * applyLayout handles them.  Both pens get the same events; everything is compared.
 */
function simulate(tag, text, { rounds = 12, seed = 1, kept = 0, rich = false, ...o } = {}) {
  const plan = planDocument(rich ? parseMarkup(text, 'markdown') : text);
  const N = plan.pieces.length, r = rng(seed + 99);
  const written = new Array(N);
  let keptMap = null;
  if (kept) { keptMap = new Uint8Array(N); for (let i = 0; i < N; i++) if (r() < kept) { keptMap[i] = 1; written[i] = piece(plan.pieces[i].text, 1000 + i); } }
  const lay = layouts(plan);
  const order0 = plan.pieces.map((_, i) => i).filter((i) => !written[i]);
  const per = Math.max(1, Math.ceil(order0.length / rounds));
  const versions = new Map();
  return compare(tag, {
    N, kept: keptMap,
    has: (i) => !!written[i],
    rewrite(i) { versions.set(i, (versions.get(i) || 0) + 1); written[i] = piece(plan.pieces[i].text, 5000 + 31 * i + versions.get(i)); },
    layout(round) { for (const i of order0.slice(round * per, (round + 1) * per)) written[i] = piece(plan.pieces[i].text, 1000 + i); return lay(written); },
  }, { rounds, seed, ...o });
}

/** Made-up pages and pen orders, changed from a random page on every round (the pages before
 *  it the same objects, their orders equal copies, now and then one with another need):
 *  owners that go back, entries of no piece, strokes without points, bands, need running up
 *  to Infinity, settled going back too. */
function fuzz(tag, seed, { N = 60, rounds = 20, kept = 0, ...o } = {}) {
  const r = rng(seed);
  const keptMap = kept ? Uint8Array.from({ length: N }, () => (r() < kept ? 1 : 0)) : null;
  let pages = [], orders = [], settled = 0, top = 0;
  const makePage = () => {
    const strokes = Array.from({ length: 3 + Math.floor(r() * 12) }, () => (r() < 0.1 ? new Float32Array(0) : Float32Array.from({ length: 3 * (1 + Math.floor(r() * 40)) }, () => Math.round(r() * 1000) / 10)));
    const bands = Array.from({ length: Math.floor(r() * 3) }, () => ({ color: r() < 0.5 ? 'gelb' : 'gruen', points: Float32Array.from({ length: 8 }, () => Math.round(r() * 1000) / 10) }));
    const styles = r() < 0.5 ? strokes.map(() => ({ color: r() < 0.3 ? 'rot' : null, bold: r() < 0.2 })) : undefined;
    return { strokes, bands, styles };
  };
  return compare(tag, {
    N, kept: keptMap,
    has: () => true,
    rewrite() {},
    layout(round) {
      const from = round === 0 || r() < 0.1 ? 0 : Math.max(0, pages.length - 1 - Math.floor(r() * 3));
      const n = Math.min(12, Math.max(from + 1, pages.length + (r() < 0.6 ? 1 : 0)));
      pages = pages.slice(0, from); orders = orders.slice(0, from).map((o) => Float64Array.from(o));
      // now and then a page kept as it is gets another need (its order must be read again)
      if (from > 1 && r() < 0.15) { const o = orders[from - 1]; if (o.length) o[1] = o[1] + 0; }
      let owner = from && orders[from - 1].length ? orders[from - 1][orders[from - 1].length - 2] : 0;
      let need = 0;
      for (const o of orders) for (let j = 1; j < o.length; j += 4) need = Math.max(need, o[j]);
      for (let p = from; p < n; p++) {
        const page = makePage(), list = [];
        const m = 2 + Math.floor(r() * 14);
        for (let j = 0; j < m; j++) {
          const band = page.bands.length && r() < 0.15;
          const i = band ? -1 - Math.floor(r() * (page.bands.length + 1)) : Math.floor(r() * (page.strokes.length + 1));
          const x = r();
          owner = x < 0.07 ? -1 : x < 0.15 ? Math.max(0, owner - 1 - Math.floor(r() * 3)) : x < 0.5 ? owner : Math.min(N - 1, Math.max(0, owner) + 1);
          if (owner < 0 && r() < 0.5) owner = 0;
          const own = r() < 0.03 && p === n - 1 ? Infinity : Math.min(N, Math.max(0, owner) + Math.floor(r() * 3));
          need = Math.max(need, own);
          list.push(i, need, owner, 1 + Math.floor(r() * 50));
        }
        pages.push(page); orders.push(Float64Array.from(list));
      }
      top = Math.max(top, Math.min(N, Math.floor(N * (round + 2) / rounds)));
      settled = Math.max(0, Math.min(top, settled + Math.floor(r() * 8) - 2));
      return { doc: { total: N, placed: N, pages }, order: orders, settled };
    },
  }, { rounds, seed, ...o });
}

/**
 * Two pens, one per way, the same events: rounds of layouts (src.layout), pieces written
 * again (redo: [round, piece | 'pen', halted]) as applyLayout handles them, frames of a few
 * steps of the pen each; everything compared.
 */
function compare(tag, src, { rounds = 12, seed = 1, redo = [], frames = 4, step = 30 } = {}) {
  const N = src.N, keptMap = src.kept, r = rng(seed);
  const A = penState(keptMap), B = penState(keptMap && Uint8Array.from(keptMap));
  const E = new PenEntries();
  let G = null, settled = 0, doc = null, bad = 0, steps = 0, passes = 0, frameNo = 0, redone = 0;
  for (let round = 0; round <= rounds + 6; round++) {
    // pieces written again: as applyLayout, against the entries of the frame before
    // ('pen': the piece the pen is in)
    const events = redo.filter((x) => x[0] === round).map(([, i, halted]) => [round, i === 'pen' ? (A.frontier && Number.isFinite(A.frontier.q) ? A.frontier.q : 0) : i, halted]);
    for (const [, i, halted] of events) {
      if (!src.has(i)) continue;
      for (const [pen, isNew] of [[A, false], [B, true]]) {
        const f = pen.frontier;
        if (!f || i < f.q || (halted && i === f.q)) {
          pen.redo.set(i, new Set(isNew ? (G ? E.passedKeys(i, f) : []) : (G ? G.G.filter((e) => e.owner === i && (!f || i < f.q || e.rank < f.k)).map((e) => e.key) : [])));
          if (f && i === f.q) pen.frontier = { q: i, k: Infinity };
        } else if (i === f.q) pen.frontier = { q: i, k: 0 };
      }
      src.rewrite(i);
    }
    const res = src.layout(round);
    doc = res.doc; settled = res.settled;
    G = oldBuildG(doc, res.order);
    E.update(doc, res.order);
    // the entries
    let diff = -1;
    if (E.length !== G.G.length) diff = -2;
    else for (let j = 0; j < E.length && diff < 0; j++) {
      const e = G.G[j];
      if (E.P[j] !== e.p || E.I[j] !== e.i || E.K[j] !== e.k || E.need[j] !== e.need || E.O[j] !== e.owner || E.pts[j] !== e.pts || E.R[j] !== e.rank || E.key(j) !== e.key) diff = j;
    }
    if (diff !== -1) { bad++; check(false, `${tag}: entries differ at ${diff} (round ${round})`); }
    if (E.total / Math.max(1, doc.placed) !== G.ppp && doc.placed) { bad++; check(false, `${tag}: points per piece ${E.total / doc.placed} vs ${G.ppp}`); }
    for (let p = 0; p < doc.pages.length; p++) if (E.items(p) !== G.items[p]) { bad++; check(false, `${tag}: items of page ${p}`); break; }
    for (let j = 1; j < E.length; j++) if (E.need[j] < E.need[j - 1]) { bad++; check(false, `${tag}: need decreases at ${j}`); break; }
    for (let fr = 0; fr < frames; fr++, frameNo++) {
      if (!A.frontier && !A.redo.size) break;
      E.sync(B, settled);
      const wa = oldWaiting(A, G.G, settled), wb = E.waiting(B, settled);
      if (wa !== wb) { bad++; check(false, `${tag}: waiting ${wb} vs ${wa} (round ${round}, frame ${fr})`); }
      // the pen moves a few entries on, as penTick (paused or not: the same calls)
      const want = Math.floor(r() * step);
      for (let m = 0; m < want; m++) {
        const ea = nextEntry(A, G.G, settled), eb = E.next(B, settled);
        steps++;
        if (!!ea !== !!eb || (ea && (ea.key !== eb.key || ea.p !== eb.p || ea.i !== eb.i || ea.owner !== eb.owner || ea.rank !== eb.rank || ea.pts !== eb.pts))) { bad++; check(false, `${tag}: next ${eb && eb.key} vs ${ea && ea.key} (round ${round})`); break; }
        if (!ea) break;
        const rda = A.redo.get(ea.owner);
        if (rda) { rda.add(ea.key); redone++; } else A.frontier = { q: ea.owner, k: ea.rank + 1 };
        const rdb = B.redo.get(eb.owner);
        if (rdb) rdb.add(eb.key); else E.pass(B, eb);
        passes++;
      }
      const rewriting = new Set(events.filter(() => r() < 0.5).map((x) => x[1]));
      for (const [piece, rd] of A.redo) if (!rewriting.has(piece) && !G.G.some((e) => e.owner === piece && !rd.has(e.key))) A.redo.delete(piece);
      E.redoDone(B, rewriting);
      if (!samePen(A, B)) { bad++; check(false, `${tag}: pens differ ${JSON.stringify([A.frontier, B.frontier, [...A.redo.keys()], [...B.redo.keys()]])}`); }
      // nothing more will come: the frontier goes (penTick)
      if (round > rounds && A.frontier && !nextEntry(A, G.G, settled) && E.next(B, settled) === null) { A.frontier = null; B.frontier = null; }
      const sa = oldShown(A, G.G, settled, G.items);
      for (let p = 0; p < doc.pages.length; p++) if (!same(sa[p], E.shown(B, settled, p))) { bad++; check(false, `${tag}: page ${p} shows otherwise (round ${round})`); break; }
    }
    if (bad > 5) break;
  }
  check(bad === 0, `${tag}: the same as before in every frame`);
  let bands = 0, none = 0, back = 0;
  for (let j = 0; j < E.length; j++) { if (E.I[j] < 0) bands++; if (E.O[j] < 0) none++; if (j && E.O[j] < E.O[j - 1]) back++; }
  const out = { pieces: N, pages: doc.pages.length, entries: E.length, steps, passes, frames: frameNo, redone, bands, none, back, recounts: E.recounts, missed: E.missed };
  check(E.missed === 0, `${tag}: every step of the pen as expected (${E.missed} counted anew)`);
  if (process.env.VERBOSE) console.log(tag, JSON.stringify(out));
  return out;
}

// ---------- texts ----------

const WORDS = 'Die Fotosynthese ist der Vorgang bei dem Pflanzen aus Licht Wasser und Kohlendioxid Zucker und Sauerstoff bilden sie findet in den Chloroplasten der grünen Blätter statt und ist für das Leben auf der Erde von großer Bedeutung'.split(' ');
function prose(chars, seed = 1) {
  const r = rng(seed), w = () => WORDS[Math.floor(r() * WORDS.length)];
  let out = '';
  while (out.length < chars) {
    const n = 20 + Math.floor(r() * 60);
    const ws = [];
    for (let i = 0; i < n; i++) ws.push(w());
    out += ws.join(' ') + '.\n\n';
  }
  return out.slice(0, chars);
}
function markdown(chars, seed = 2) {
  const r = rng(seed), w = () => WORDS[Math.floor(r() * WORDS.length)];
  const s = () => { const ws = []; for (let i = 0; i < 6 + Math.floor(r() * 10); i++) ws.push(i === 2 && r() < 0.3 ? `==${w()}==` : i === 4 && r() < 0.2 ? `~~${w()}~~` : w()); return ws.join(' ') + '.'; };
  let out = '', sec = 0;
  while (out.length < chars) {
    sec++;
    out += `## ${sec}. ${w()} und ${w()}\n${s()} ${s()}\n- ${s()}\n  - ${s()}\n- [x] ${w()} ${w()}\n- [ ] ${w()}\nLicht -> ${w()}\n> Merke: ${s()}\nDas ist [wichtig]{rot} und ~~${w()}~~.\n`;
    // a table whose cells run over several rows: the pen writes cell by cell, the pieces go row by row
    if (sec % 3 === 0) out += `| Stoff | Menge |\n|---|---|\n| ${w()} | 12 ml |\n| ${s()} ${s()} | ${s()} ${s()} |\n`;
    if (sec % 2 === 0) out += '---\n';
    out += '\n';
  }
  return out;
}

// ---------- equal to before ----------

const t0 = performance.now();
const a = simulate('plain', prose(6000, 3), { rounds: 14, frames: 5, step: 25 });
check(a.pages >= 2 && a.passes > 200, `plain: written through (${JSON.stringify(a)})`);
const b = simulate('marks', markdown(5000, 4), { rich: true, rounds: 16, frames: 5, step: 25 });
check(b.pages >= 2 && b.passes > 200, `marks: written through (${JSON.stringify(b)})`);
// pieces written again behind the pen, at it (paused and not), before it, and after the pen is done
simulate('redo', prose(4000, 5), { rounds: 10, frames: 6, step: 20, redo: [[3, 2, false], [4, 5, true], [5, 40, false], [6, 1, false], [6, 3, false], [8, 20, true], [14, 7, false], [15, 9, false]] });
simulate('redo, marks', markdown(3500, 6), { rich: true, rounds: 10, frames: 6, step: 20, redo: [[2, 1, false], [4, 6, true], [5, 9, false], [7, 3, false], [14, 2, false]] });
// at the pen: paused (the piece whole at once), then again not paused (the pen starts it anew)
simulate('redo at the pen', prose(4000, 15), { rounds: 10, frames: 3, step: 8, redo: [[3, 'pen', true], [4, 'pen', false], [6, 'pen', false], [7, 'pen', true], [7, 'pen', false]] });
simulate('redo at the pen, marks', markdown(3500, 16), { rich: true, rounds: 10, frames: 3, step: 8, redo: [[3, 'pen', true], [4, 'pen', false], [5, 'pen', true], [6, 'pen', false]] });
// an update: most pieces kept (shown at once), the others written by the pen
simulate('kept', prose(5000, 7), { kept: 0.7, rounds: 8, frames: 6, step: 30 });
simulate('kept, marks', markdown(4000, 8), { rich: true, kept: 0.6, rounds: 8, frames: 6, step: 30, redo: [[3, 4, false]] });
// the pen far behind: big steps, then all at once
simulate('pen behind', prose(8000, 9), { rounds: 6, frames: 2, step: 400 });
// made-up pages: owners going back, entries of no piece, kept pieces, pieces written again
for (let k = 0; k < 40; k++) {
  const kept = k % 4 === 1 ? 0.5 : 0;
  const redo = k % 2 ? [[3, 'pen', k % 3 === 0], [5, 7, false], [6, 'pen', false], [8, 2, true], [9, 'pen', true], [9, 'pen', false], [12, 30, false], [24, 5, false]] : [];
  fuzz(`made up ${k}`, 500 + k, { kept, redo, rounds: 18, frames: 4, step: 6 + (k % 5) * 6 });
}
console.log(`equal to before: ${checks} checks, ${Math.round(performance.now() - t0)} ms`);

// ---------- 40 000 characters: every entry, every page, as before ----------
{
  const plan = planDocument(prose(40000, 11));
  const written = plan.pieces.map((p, i) => piece(p.text, i + 1));
  const lay = layouts(plan);
  const { doc, order, settled } = lay(written);
  const G = oldBuildG(doc, order);
  const E = new PenEntries();
  E.update(doc, order);
  let same1 = E.length === G.G.length;
  for (let j = 0; j < E.length && same1; j++) same1 = E.key(j) === G.G[j].key && E.R[j] === G.G[j].rank && E.need[j] === G.G[j].need;
  check(same1, '40 000: the same entries');
  // the pen in the middle of the text, a piece written again behind it
  const A = penState(), B = penState();
  const mid = G.G[G.G.length >> 1];
  A.frontier = { q: mid.owner, k: mid.rank }; B.frontier = { q: mid.owner, k: mid.rank };
  const back = G.G[G.G.length >> 2].owner;
  A.redo.set(back, new Set(G.G.filter((e) => e.owner === back).slice(0, 1).map((e) => e.key)));
  B.redo.set(back, new Set(E.passedKeys(back, null).slice(0, 1)));
  E.sync(B, settled);
  check(oldWaiting(A, G.G, settled) === E.waiting(B, settled), '40 000: what waits, as before');
  const sa = oldShown(A, G.G, settled, G.items);
  let pagesSame = true;
  for (let p = 0; p < doc.pages.length; p++) if (!same(sa[p], E.shown(B, settled, p))) pagesSame = false;
  check(pagesSame, `40 000: all ${doc.pages.length} pages show what they showed`);
  let seq = true;
  for (let m = 0; m < 3000 && seq; m++) {
    const ea = nextEntry(A, G.G, settled), eb = E.next(B, settled);
    if (!ea || !eb || ea.key !== eb.key) { seq = !ea && !eb; break; }
    const rda = A.redo.get(ea.owner);
    if (rda) rda.add(ea.key); else A.frontier = { q: ea.owner, k: ea.rank + 1 };
    const rdb = B.redo.get(eb.owner);
    if (rdb) rdb.add(eb.key); else E.pass(B, eb);
    if (m % 500 === 0) { E.sync(B, settled); if (oldWaiting(A, G.G, settled) !== E.waiting(B, settled)) seq = false; }
  }
  check(seq && samePen(A, B), '40 000: 3 000 steps of the pen, the same entries in the same order');
}

// ---------- 400 000 characters: bounded ----------
{
  const t1 = performance.now();
  const plan = planDocument(prose(400000, 13));
  const written = plan.pieces.map((p, i) => piece(p.text, i + 1));
  const lay = layouts(plan);
  const res = lay(written);
  const tLayout = performance.now() - t1;
  const E = new PenEntries();
  let t = performance.now();
  E.update(res.doc, res.order);
  const tBuild = performance.now() - t;
  check(E.length > 50000 && res.doc.pages.length > 200, `400 000: ${E.length} entries on ${res.doc.pages.length} pages`);
  // the last page changes (a piece written again at the end): only it is built anew
  const last = plan.pieces.length - 1;
  written[last] = piece(plan.pieces[last].text, 77);
  const res2 = lay(written);
  const kept = res2.doc.pages.filter((p, k) => p === res.doc.pages[k]).length;
  const w0 = E.work;
  t = performance.now();
  E.update(res2.doc, res2.order);
  const tUpdate = performance.now() - t, wUpdate = E.work - w0;
  check(kept >= res2.doc.pages.length - 2 && E.from >= E.at[res2.doc.pages.length - 2], `400 000: after a change on the last page only the last pages are built anew (from ${E.from} of ${E.length})`);
  check(wUpdate < 20000, `400 000: the update looked at ${wUpdate} entries`);
  // the pen writes the whole text: per step and per frame a bounded amount of work
  const pen = penState();
  const settled = res2.settled;
  let maxFrame = 0, n = 0, frames = 0;
  t = performance.now();
  E.sync(pen, settled);             // the pen's place counted once (a new pen or frontier)
  for (let e = null; ; frames++) {
    const w1 = E.work;
    E.sync(pen, settled);
    E.waiting(pen, settled);
    for (let m = 0; m < 500 && (e = E.next(pen, settled)); m++, n++) E.pass(pen, e);
    const p = e ? e.p : res2.doc.pages.length - 1;
    for (const q of [p - 1, p, p + 1]) if (q >= 0 && q < res2.doc.pages.length) E.shown(pen, settled, q);
    maxFrame = Math.max(maxFrame, E.work - w1);
    if (!e) break;
  }
  const tPen = performance.now() - t;
  check(n === E.length, `400 000: the pen wrote all ${E.length} entries (${n})`);
  check(maxFrame < 12000, `400 000: at most ${maxFrame} entries looked at in a frame of 500 steps`);
  check(tPen < 8000 && tUpdate < 1500 && tBuild < 8000, `400 000: built in ${Math.round(tBuild)} ms, updated in ${Math.round(tUpdate)} ms, written through in ${Math.round(tPen)} ms (${frames} frames)`);
  const mb = process.memoryUsage().heapUsed / 1e6;
  check(mb < 3000, `400 000: heap ${Math.round(mb)} MB`);
  console.log(`400 000 characters: ${plan.pieces.length} pieces, ${res.doc.pages.length} pages, ${E.length} entries; layout ${Math.round(tLayout)} ms, built ${Math.round(tBuild)} ms, updated ${Math.round(tUpdate)} ms (${wUpdate} entries), pen ${Math.round(tPen)} ms, at most ${maxFrame} entries a frame, heap ${Math.round(mb)} MB`);
}

console.log(failures ? `${failures} of ${checks} checks failed` : `all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
