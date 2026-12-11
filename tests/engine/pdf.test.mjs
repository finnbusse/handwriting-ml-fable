// The PDF writer (web/js/generate/pdf.js), checked without external tools:
// header, objects at their xref offsets, page tree, stream lengths, the text layer;
// the bytes of the whole-file writer kept by the page-by-page one (pinned hashes), a
// document of 400 000 characters (time between turns, memory kept), render.js's caches.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import v8 from 'node:v8';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { HandwritingModel, makeRandom, writePiece } from '../../web/js/engine/engine.js';
import { planDocument, pieceSeed, preparePiece, layoutDocument } from '../../web/js/generate/document.js';
import { parseMarkup } from '../../web/js/generate/markup.js';
import { docWordXh, penGroups } from '../../web/js/generate/render.js';
import { pdfBytes, pdfParts, documentToPDF, winAnsi, pdfDate, pdfFileName } from '../../web/js/generate/pdf.js';

v8.setFlagsFromString('--expose_gc');
const gc = vm.runInNewContext('gc');

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };

check(JSON.stringify(winAnsi('äöüÄÖÜß€')) === '[228,246,252,196,214,220,223,128]', 'umlauts, ß and € in WinAnsi');
check(JSON.stringify(winAnsi('a„b“–😀')) === '[97,132,98,147,150,63]', 'German quotes and dash; other characters become ?');
check(/^D:\d{14}[+-]\d\d'\d\d'$/.test(pdfDate(new Date())), 'PDF date format');
check(pdfFileName(new Date(2026, 10, 26)) === 'handschrift-2026-11-26.pdf', 'file name with the date');

const latin1 = (u8) => Buffer.from(u8).toString('latin1');

/** Parse and check a PDF; returns { pages, contents: [string] }. */
function inspect(bytes, label) {
  const s = latin1(bytes);
  check(s.startsWith('%PDF-1.4\n%') && bytes[10] > 127, `${label}: header with a binary comment`);
  check(s.endsWith('%%EOF\n'), `${label}: ends with %%EOF`);
  const sx = /startxref\n(\d+)\n%%EOF\n$/.exec(s);
  check(!!sx, `${label}: startxref`);
  const xrefAt = Number(sx[1]);
  check(s.slice(xrefAt, xrefAt + 5) === 'xref\n', `${label}: startxref points at the xref table`);
  const head = /^xref\n0 (\d+)\n/.exec(s.slice(xrefAt));
  const n = Number(head[1]);
  const table = s.slice(xrefAt + head[0].length, xrefAt + head[0].length + 20 * n);
  check(table.slice(0, 20) === '0000000000 65535 f \n', `${label}: free entry 0`);
  const objs = {};
  for (let k = 1; k < n; k++) {
    const e = table.slice(20 * k, 20 * k + 20);
    check(/^\d{10} 00000 n \n$/.test(e), `${label}: xref entry ${k} is 20 bytes`);
    const off = Number(e.slice(0, 10));
    check(s.startsWith(`${k} 0 obj\n`, off), `${label}: object ${k} at its offset`);
    const end = s.indexOf('\nendobj\n', off);
    objs[k] = { off, body: s.slice(off + `${k} 0 obj\n`.length, end), bytesFrom: off + `${k} 0 obj\n`.length };
  }
  const trailer = s.slice(xrefAt + head[0].length + 20 * n);
  check(new RegExp(`/Size ${n} `).test(trailer), `${label}: trailer /Size`);
  const root = Number(/\/Root (\d+) 0 R/.exec(trailer)[1]), info = Number(/\/Info (\d+) 0 R/.exec(trailer)[1]);
  check(/\/Type \/Catalog/.test(objs[root].body), `${label}: root is the catalog`);
  check(/\/Title <FEFF[0-9A-F]+>/.test(objs[info].body) && /\/CreationDate \(D:\d{14}/.test(objs[info].body), `${label}: title and creation date`);
  const pagesObj = Number(/\/Pages (\d+) 0 R/.exec(objs[root].body)[1]);
  const kids = [...objs[pagesObj].body.matchAll(/(\d+) 0 R/g)].map((m) => Number(m[1]));
  const count = Number(/\/Count (\d+)/.exec(objs[pagesObj].body)[1]);
  check(kids.length === count, `${label}: /Count matches the kids`);
  const contents = [];
  for (const kid of kids) {
    const page = objs[kid].body;
    check(/\/Type \/Page /.test(page) && /\/MediaBox \[0 0 595.28 841.89\]/.test(page), `${label}: A4 page`);
    const c = Number(/\/Contents (\d+) 0 R/.exec(page)[1]);
    const o = objs[c];
    const len = Number(/\/Length (\d+)/.exec(o.body)[1]);
    const start = s.indexOf('stream\n', o.bytesFrom) + 'stream\n'.length;
    check(s.slice(start + len, start + len + '\nendstream'.length) === '\nendstream', `${label}: stream length of object ${c}`);
    const data = bytes.subarray(start, start + len);
    contents.push(/\/FlateDecode/.test(o.body) ? zlib.inflateSync(data).toString('latin1') : latin1(data));
  }
  return { pages: count, contents, objects: n - 1 };
}

const sha = (u8) => crypto.createHash('sha256').update(u8).digest('hex').slice(0, 16);
const DATE = new Date(2026, 10, 26, 10, 0, 0);
const lookOf = (pen, scheme = 'dark_on_light') => ({ pen, width: 0.25, paper: 'kariert', scheme, ink: 'blueblack' });

// ---------- documents without the model ----------
// Every typed word "written" as a row of small loops, one ink word per typed word: the same
// documents on every machine and with any model, so that their PDF bytes can be pinned.

const rng = (seed) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};
/** A written piece in the shape of document.js preparePiece: k points per character. */
function fakePiece(text, seed, k) {
  const r = rng(seed);
  let x = 0;
  const words = text.split(' ').filter(Boolean).map((w) => {
    const p = [], x0 = x;
    for (const ch of w) {
      const tall = /[A-ZÄÖÜbdfhklt0-9]/.test(ch) ? 1.8 : 1, h = 0.04 * (r() - 0.5);
      for (let i = 0; i < k; i++) {
        const t = (i / (k - 1)) * 2 * Math.PI;
        p.push(x + 0.7 + 0.6 * Math.sin(t) + 0.05 * i + h, -tall * 0.5 * (1 - Math.cos(t)) + h, i === k - 1 ? 1 : 0);
      }
      x += 1.5 + 0.2 * r();
    }
    const word = { text: w, points: new Float32Array(p), level: 0, x0, x1: x, size: 1 };
    x += 2.4 + 0.6 * r();
    return word;
  });
  return { text, ok: true, problems: [], flags: [], words, estimate: 0.05 * (r() - 0.5) };
}
const FAKE_SIZES = { gapXh: [4.1, 1.2], sizeByBias: { bias: [0, 0.4, 0.8, 1.2], xh: [1, 0.89, 0.89, 0.89] } };
/** A text (or a markup.js document) laid out with fake ink; returns { doc, plan }. */
function fakeDoc(text, settings, k = 10) {
  const plan = planDocument(text);
  return { plan, doc: layoutDocument(plan, plan.pieces.map((p) => fakePiece(p.text, 1000 + p.index, k)), settings, FAKE_SIZES) };
}
const RICH = `# {datum} {mitte} Zellatmung
Die ==Mitochondrien== sind die *Kraftwerke* der Zelle.
- Glukose wird abgebaut
  - in mehreren Schritten
1. erstens
- [x] Text gelesen
- [ ] Skizze zeichnen
Glukose -> Energie <- Licht
> Merke: ohne Sauerstoff keine Atmung
Das ist [wichtig]{rot} für uns. ~~alt~~ **fett** [blau]{blau} ==[grün]{gruen}==
---
| Stoff | Anteil | Quelle |
|---|--:|:-:|
| Kohlendioxid | 76 % | Verkehr |
| Methan | 16 % | „Landwirtschaft“ |
Ende – gut.`;
const PLAIN = 'Grüße aus Köln, 12,50 €! „Süße Ähre“ – gut (ja) \\ Ende.\nÄrger? Nö.\n\nNeuer Absatz mit ein paar Wörtern mehr, damit er umbricht und eine zweite Zeile bekommt.';
const fake = {
  // two pages with highlighter bands, red and blue ink, bold, struck words, markers, arrows and a table
  rich: fakeDoc(parseMarkup(`${RICH}\n{seite}\n${RICH.replace('==Mitochondrien==', '==[Mitochondrien]{blau}==')}`, 'markdown', { today: new Date(2026, 10, 26) }), { paper: 'kariert', seed: 5 }).doc,
  plain: fakeDoc(Array(24).fill(PLAIN).join('\n'), { paper: 'liniert', seed: 2 }).doc,
};

// SHA-256 (first 16 hex digits) of the files the whole-file writer made of these documents
// (pdf.js of app 0.21.0, which built every page's content before it wrote any): the
// page-by-page writer must make the same bytes.  Files without compression do not depend
// on zlib; the compressed ones (z) are compared where zlib is the version they were made
// with, elsewhere their inflated contents are compared with the uncompressed file's.
const PINNED_ZLIB = '1.3.1-e00f703';
const PINNED = {
  'rich fineliner dark_on_light text': 'fc5cc28f36c2873c', 'rich fineliner dark_on_light text z': '306ed68c30372c2b',
  'rich fineliner dark_on_light notext': '16d6d78ce6d4c8ca', 'rich fineliner light_on_dark text': '6b2c5df8ac6e9f59',
  'rich fineliner light_on_dark notext': 'eb818f39d1ae8789', 'rich fueller dark_on_light text': '473af4cfb6dd74d6',
  'rich fueller dark_on_light text z': '648538ba8124c3e8', 'rich fueller dark_on_light notext': 'abc13a0524931950',
  'rich fueller light_on_dark text': '2e06267b2fb20930', 'rich fueller light_on_dark notext': '3f4118164423c783',
  'rich bleistift dark_on_light text': '0a140487cb8fa256', 'rich bleistift dark_on_light text z': 'd6e7d0d238b9b676',
  'rich bleistift dark_on_light notext': '941af1e3a58ce0e8', 'rich bleistift light_on_dark text': '54043196ddabe232',
  'rich bleistift light_on_dark notext': 'a7db92984a2df144', 'plain fineliner dark_on_light text': '7410a1c626a30b4f',
  'plain fineliner dark_on_light text z': '6f3d1a08d46287d4', 'plain fineliner dark_on_light notext': 'e49d76f57803cf30',
  'plain fineliner light_on_dark text': '29b9ac7ee2a70c86', 'plain fineliner light_on_dark notext': '79b43a60bd7b4504',
  'plain fueller dark_on_light text': '8f9662541a03dac9', 'plain fueller dark_on_light text z': '70e06f836516fc5a',
  'plain fueller dark_on_light notext': '9fb478479805855c', 'plain fueller light_on_dark text': 'fba5c8ed4d778d7c',
  'plain fueller light_on_dark notext': '099ac3efe15cbd44', 'plain bleistift dark_on_light text': '52e5d1cbc684c191',
  'plain bleistift dark_on_light text z': '1aed657063e7da48', 'plain bleistift dark_on_light notext': 'a4a662cab758827f',
  'plain bleistift light_on_dark text': '20230b87e0241201', 'plain bleistift light_on_dark notext': '45dfdbdc8f3d729a',
  // the document of 400 000 characters below, Fineliner
  'long fineliner raw': '2e9319afa05828aa', 'long fineliner z': 'baeab51795126ded',
};
const sameZlib = process.versions.zlib === PINNED_ZLIB;
const sameContents = (a, b) => a.contents.length === b.contents.length && a.contents.every((c, i) => c === b.contents[i]);
{
  const wrong = [];
  for (const [name, d] of Object.entries(fake)) {
    for (const pen of ['fineliner', 'fueller', 'bleistift']) {
      for (const scheme of ['dark_on_light', 'light_on_dark']) {
        for (const textLayer of [true, false]) {
          const key = `${name} ${pen} ${scheme} ${textLayer ? 'text' : 'notext'}`;
          const o = { look: lookOf(pen, scheme), title: 'Test – Grüße', date: DATE, textLayer };
          const raw = await pdfBytes(d, { ...o, compress: false });
          if (sha(raw) !== PINNED[key]) wrong.push(`${key}: ${sha(raw)}`);
          const r = inspect(raw, key);
          check(r.pages === d.pages.length, `${key}: one PDF page per page`);
          if (!PINNED[`${key} z`]) continue;
          const z = await pdfBytes(d, o);
          if (sameZlib ? sha(z) !== PINNED[`${key} z`] : !sameContents(inspect(z, `${key} z`), r)) wrong.push(`${key} z: ${sha(z)}`);
        }
      }
    }
  }
  check(!wrong.length, `the bytes of the whole-file writer (fake documents): ${wrong.join(', ')}`);
  // the words as typed, one invisible text each; brackets and the backslash escaped
  const c = inspect(await pdfBytes(fake.plain, { compress: false }), 'fake plain').contents[0];
  check(['(\\204S\\374\\337e ', '(\\304hre\\223 ', '(\\226 ', '(\\(ja\\) ', '(\\\\ ', '(Gr\\374\\337e ', '(\\200! '].every((t) => c.includes(t)),
    `fake plain: typed quotes, dash, brackets, backslash, umlauts and € in the text layer (${(c.match(/\(([^()\\]|\\.)*\) Tj/g) || []).slice(0, 14).join(' ')})`);
  const rc = inspect(await pdfBytes(fake.rich, { look: lookOf('fineliner'), compress: false }), 'fake rich').contents;
  check(rc.every((t) => /\/M0 gs/.test(t) && /\/GB gs/.test(t) && /0\.77 0\.16 0\.16 RG/.test(t)), 'fake rich: highlighter bands and red ink on both pages');
}
{
  // the pieces: joined, as Blobs (the browser's file) and counted page by page
  const o = { look: lookOf('bleistift', 'light_on_dark'), title: 'Teile', date: DATE };
  const whole = await pdfBytes(fake.plain, o);
  const seen = [];
  const parts = await pdfParts(fake.plain, { ...o, onPage: (k, n) => seen.push(`${k}/${n}`) });
  check(Buffer.concat(parts.map((x) => Buffer.from(x))).equals(Buffer.from(whole)), 'pdfParts joined are pdfBytes');
  const n = fake.plain.pages.length;
  check(seen.join(' ') === Array.from({ length: n }, (_, i) => `${i + 1}/${n}`).join(' '), `onPage after every page, in order (${seen.join(' ')})`);
  const blobs = await pdfParts(fake.plain, { ...o, blobs: true });
  check(blobs.filter((x) => x instanceof Blob).length === n, 'blobs: every content object is a Blob');
  check(Buffer.from(await new Blob(blobs).arrayBuffer()).equals(Buffer.from(whole)), 'blobs: the Blob of the pieces is the same file');
}
{
  // the turn between pages in a page without scheduler.yield (Safari, Firefox before 142): a
  // message to itself, never a timer, which a tab in the background holds back (Firefox: 1 s
  // at least for each); the same file
  const o = { look: lookOf('fineliner'), title: 'Pause', date: DATE };
  const whole = await pdfBytes(fake.plain, o);
  const n = fake.plain.pages.length;
  const { setTimeout: st, MessageChannel: MC } = globalThis;
  let timers = 0, messages = 0;
  globalThis.document = {};                     // a page (no scheduler in Node)
  globalThis.setTimeout = (...a) => { timers++; return st(...a); };
  globalThis.MessageChannel = class extends MC { constructor() { super(); messages++; } };
  let parts;
  try { parts = await pdfParts(fake.plain, o); } finally { delete globalThis.document; globalThis.setTimeout = st; globalThis.MessageChannel = MC; }
  check(n >= 2 && messages === n - 1 && timers === 0, `a page without scheduler.yield: a message between pages, no timer (${n} pages, ${messages} messages, ${timers} timers)`);
  check(Buffer.concat(parts.map((x) => Buffer.from(x))).equals(Buffer.from(whole)), 'a page without scheduler.yield: the same file');
}
{
  // render.js: what the PDF converts is not kept (cache false), with the same numbers
  const q = fake.plain.pages[0].strokes[3], xh = fake.plain.geometry.xh;
  const a = docWordXh(q, xh, { cache: false }), b = docWordXh(q, xh, { cache: false });
  const c = docWordXh(q, xh), d = docWordXh(q, xh);
  check(a !== b && a !== c && c === d, 'docWordXh: cache false keeps nothing; the default keeps the conversion');
  check(a.length === c.length && a.every((v, i) => Object.is(v, c[i])), 'docWordXh: the same numbers with and without the cache');
  const words = fake.plain.pages[1].strokes.slice(0, 20).map((w) => docWordXh(w, xh, { cache: false }));
  for (const pen of ['fueller', 'bleistift']) {
    check(JSON.stringify(penGroups(words, lookOf(pen), { cache: false })) === JSON.stringify(penGroups(words, lookOf(pen))), `penGroups ${pen}: the same runs with and without the cache`);
  }
}

// ---------- a text of 400 000 characters ----------
const SENT = 'Die Fotosynthese wandelt Lichtenergie in chemische Energie um, die in Glukose gespeichert wird. Am Nachmittag sind wir mit dem Fahrrad an den See gefahren und haben dort bis zum Abend gelesen.';
const longText = (n) => { let s = '', i = 0; while (s.length < n) s += (i++ % 7 === 6 ? '\n' : ' ') + SENT; return s.slice(0, n).trim(); };
const long = fakeDoc(longText(400000), { paper: 'liniert', size: 'gross', seed: 9 }, 4);
const longInfo = { pages: long.doc.pages.length };
{
  const d = long.doc, o = { look: { pen: 'fineliner', width: 0.25, scheme: 'dark_on_light', ink: 'blueblack' }, title: 'Lang', date: DATE };
  // the longest time without a turn for anything else (a timer due every 5 ms)
  const turns = () => {
    let gap = 0, last = performance.now();
    const t = setInterval(() => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; }, 5);
    return () => { clearInterval(t); return Math.max(gap, performance.now() - last); };
  };
  let pages = 0;
  let stop = turns(), t0 = performance.now();
  const raw = await pdfBytes(d, { ...o, compress: false, onPage: () => { pages++; } });
  const rawMs = performance.now() - t0, rawGap = stop();
  check(d.pages.length >= 200 && pages === d.pages.length, `400 000 characters: ${d.pages.length} pages, onPage ${pages} times`);
  check(sha(raw) === PINNED['long fineliner raw'], `400 000 characters: the bytes of the whole-file writer (${sha(raw)})`);
  const r = inspect(raw, '400 000 characters');
  check(r.pages === d.pages.length && r.contents.every((c, i) => [...c.matchAll(/\) Tj/g)].length === d.pages[i].words.length), '400 000 characters: every page, every word in the text layer of its page');
  const lastPiece = long.plan.pieces[long.plan.pieces.length - 1], tail = lastPiece.typed.slice(-3);
  check(tail.every((w) => r.contents[r.contents.length - 1].includes(`(${w}`)), `400 000 characters: the last words on the last page (${tail.join(' ')})`);
  stop = turns(); t0 = performance.now();
  const z = await pdfBytes(d, o);
  const zMs = performance.now() - t0, zGap = stop();
  check(sameZlib ? sha(z) === PINNED['long fineliner z'] : sameContents(inspect(z, '400 000 characters z'), r), `400 000 characters, compressed: the same file (${sha(z)})`);
  // a page without scheduler.yield: a message to itself between pages, the same turns for others
  const MC = globalThis.MessageChannel;
  let messages = 0;
  globalThis.document = {};
  globalThis.MessageChannel = class extends MC { constructor() { super(); messages++; } };
  let mRaw, mMs, mGap;
  try {
    stop = turns(); t0 = performance.now();
    mRaw = await pdfBytes(d, { ...o, compress: false });
    mMs = performance.now() - t0; mGap = stop();
  } finally { delete globalThis.document; globalThis.MessageChannel = MC; }
  check(messages === d.pages.length - 1 && sha(mRaw) === sha(raw), `400 000 characters, a page without scheduler.yield: ${messages} messages, the same file`);
  check(mGap < Math.max(500, mMs / 5), `400 000 characters, a page without scheduler.yield: a turn for others between pages (longest wait ${Math.round(mGap)} ms of ${Math.round(mMs)} ms)`);
  // the whole-file writer held the event loop for the whole build (1.5-1.7 s here)
  check(rawGap < Math.max(500, rawMs / 5) && zGap < Math.max(500, zMs / 5), `400 000 characters: a turn for others between pages (longest wait ${Math.round(rawGap)} / ${Math.round(zGap)} ms of ${Math.round(rawMs)} / ${Math.round(zMs)} ms)`);
  Object.assign(longInfo, { mb: Math.round(z.length / 1048576), ms: Math.round(zMs), gapMs: Math.round(Math.max(rawGap, zGap)) });
}
{
  // memory: a PDF keeps nothing of the document once written (the whole-file writer left
  // render.js's caches full: 95 MB for these 25 pages in Füller, 1.7 GB for 400 000 characters)
  const d = fakeDoc(longText(40000), { paper: 'liniert', size: 'gross', seed: 9 }, 4).doc;
  gc(); gc();
  const before = process.memoryUsage().heapUsed;
  for (const pen of ['fueller', 'bleistift']) await pdfBytes(d, { look: { pen, width: 0.25, scheme: 'dark_on_light', ink: 'blueblack' }, compress: false });
  gc(); gc();
  const kept = (process.memoryUsage().heapUsed - before) / 1048576;
  check(kept < 16, `40 000 characters, Füller and Bleistift: ${kept.toFixed(1)} MB kept after the PDF (the document is still alive)`);
  longInfo.keptMb = Math.round(kept * 10) / 10;
  check(d.pages.length > 10, 'memory: the document is alive until here');
}

// ---------- documents written by the fixture model ----------
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
if (!fs.existsSync(path.join(dir, 'model.json'))) {
  console.log('SKIP: no fixtures (the documents written by the model)');
  console.log(JSON.stringify({ long: longInfo, failures }));
  process.exit(failures ? 1 : 0);
}
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
const bin = fs.readFileSync(path.join(dir, 'model.bin'));
const model = new HandwritingModel(manifest, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));

const text = 'Grüße aus Köln, 12,50 €!\nÄrger? Nö.';
const plan = planDocument(text, (t) => model.normalize(t));
const written = plan.pieces.map((p) => preparePiece(writePiece(model, p.text, { bias: 0.4, random: makeRandom(pieceSeed(2, p.index)) }), model.xhModel));
const one = layoutDocument(plan, written, { paper: 'kariert', seed: 2 }, { gapXh: model.gapXh, sizeByBias: manifest.size_by_bias });
// several pages: the same pieces many times
const big = planDocument(Array(110).fill(text.replace('\n', ' ')).join('\n'), (t) => model.normalize(t));
const bigDoc = layoutDocument(big, big.pieces.map((p, i) => written[i % written.length]), { paper: 'liniert', seed: 2 }, { gapXh: model.gapXh, sizeByBias: manifest.size_by_bias });

// The same documents through the whole-file writer, for the fixture model they were made with.
const PINNED_MODEL = '4ee0bd071761cc5c7102e066ef9c41fe39f259f5d322315eb45b1eddc0102a3e';
const PINNED_FIXTURE = {
  'fineliner dark_on_light': '306284150ea87ff4', 'fineliner light_on_dark': '2ceb60d02c4039e7', 'fueller dark_on_light': 'a33b156f7df9c864',
  'fueller light_on_dark': '93350bcfe4141dbf', 'bleistift dark_on_light': '8427617b42a2f94d', 'bleistift light_on_dark': 'b8bba44d7056ead9',
  'several pages fueller': 'eba3610d22946ee0',
};
const fixturePinned = manifest.sha256 === PINNED_MODEL;
if (!fixturePinned) console.log('note: another fixture model than the pinned one; its PDF bytes are not compared');

const doc = (d, look) => ({ ...d, settings: { ...d.settings, look } });
for (const pen of ['fineliner', 'fueller', 'bleistift']) {
  for (const scheme of ['dark_on_light', 'light_on_dark']) {
    const look = { pen, width: 0.25, paper: 'kariert', scheme, ink: 'blueblack' };
    const bytes = await pdfBytes(doc(one, look), { title: 'Grüße – Test', date: new Date(2026, 10, 26, 9, 5, 0) });
    const r = inspect(bytes, `${pen} ${scheme}`);
    if (fixturePinned) {
      const raw = await pdfBytes(doc(one, look), { title: 'Grüße – Test', date: new Date(2026, 10, 26, 9, 5, 0), compress: false });
      check(sha(raw) === PINNED_FIXTURE[`${pen} ${scheme}`] && sameContents(inspect(raw, `${pen} ${scheme} raw`), r), `${pen} ${scheme}: the bytes of the whole-file writer (${sha(raw)})`);
    }
    const c = r.contents[0];
    check(r.pages === 1, `${pen} ${scheme}: one page`);
    check((scheme === 'light_on_dark') === / re f/.test(c), `${pen} ${scheme}: background only on dark paper`);
    check(/ m\n/.test(c) && /\nS/.test(c) && /1 J 1 j/.test(c), `${pen} ${scheme}: stroked paths, round caps and joins`);
    if (pen === 'fineliner') check(/ c\n/.test(c), 'fineliner: curves');
    if (pen === 'bleistift') check(/\/G\d+ gs/.test(c) && /\/CA 0\.\d+ \/BM \/(Darken|Lighten)/.test(latin1(bytes)), 'bleistift: tones through ExtGState opacity');
    if (pen === 'fueller') check(new Set([...c.matchAll(/\n([\d.]+) w\n/g)].map((m) => m[1])).size > 2, 'fueller: several widths');
    const nums = c.replace(/\(([^()\\]|\\.)*\)/g, '').match(/-?\d+\.\d+/g) || [];
    check(nums.every((v) => v.split('.')[1].length <= 2), `${pen} ${scheme}: coordinates rounded to 0.01 pt`);
    check(!/NaN|Infinity|undefined/.test(c), `${pen} ${scheme}: no NaN`);
    const tj = [...c.matchAll(/\((([^()\\]|\\.)*)\) Tj/g)].length;
    check(tj === one.pages[0].words.length && /BT 3 Tr/.test(c), `${pen} ${scheme}: one invisible text per word (${tj})`);
    check(c.includes('(Gr\\374\\337e ') && c.includes('\\200'), `${pen} ${scheme}: umlauts, ß and € in the text layer`);
  }
}
{
  // the text layer carries the words as typed: German quotes and the dash survive the model's folding
  const q = planDocument('„Süße Ähre“ – gut', (t) => model.normalize(t));
  const qw = q.pieces.map((p) => preparePiece(writePiece(model, p.text, { bias: 0.4, random: makeRandom(pieceSeed(3, p.index)) }), model.xhModel));
  const qd = layoutDocument(q, qw, { paper: 'liniert', seed: 3 }, { gapXh: model.gapXh, sizeByBias: manifest.size_by_bias });
  const qc = inspect(await pdfBytes(qd, { compress: false }), 'typed text').contents[0];
  // (a model that leaves no gap between the words writes the piece as one word: its text
  // layer is then the whole piece as typed, in one text)
  check(qc.includes('(\\204S\\374\\337e ') && qc.includes('\\223 ') && /[( ]\\226 /.test(qc), `typed quotes and dash in the text layer (${(qc.match(/\(([^()\\]|\\.)*\) Tj/g) || []).join(' ')})`);
}
const noText = inspect(await pdfBytes(one, { textLayer: false }), 'no text layer');
check(!/BT/.test(noText.contents[0]), 'the text layer can be switched off');
const plain = await pdfBytes(one, { compress: false });
const plainR = inspect(plain, 'uncompressed');
check(!/FlateDecode/.test(latin1(plain)) && /BT 3 Tr/.test(plainR.contents[0]), 'without compression the streams are plain');
const t0 = performance.now();
const many = await pdfBytes(bigDoc, { look: { pen: 'fueller', width: 0.25, scheme: 'dark_on_light', ink: 'blueblack' } });
const ms = performance.now() - t0;
const manyR = inspect(many, 'several pages');
if (fixturePinned) check(sha(await pdfBytes(bigDoc, { look: { pen: 'fueller', width: 0.25, scheme: 'dark_on_light', ink: 'blueblack' }, title: 'Grüße – Test', date: new Date(2026, 10, 26, 9, 5, 0), compress: false })) === PINNED_FIXTURE['several pages fueller'], 'several pages: the bytes of the whole-file writer');
check(manyR.pages === bigDoc.pages.length && manyR.pages >= 3, `several pages: ${manyR.pages} PDF pages for ${bigDoc.pages.length} document pages`);
check(manyR.contents.every((c, i) => [...c.matchAll(/\) Tj/g)].length === bigDoc.pages[i].words.length), 'several pages: every word in the text layer of its page');
const out = await documentToPDF(one);
check(out instanceof Uint8Array, 'documentToPDF gives bytes in Node');

console.log(JSON.stringify({ pages: manyR.pages, kb_per_page: Math.round(many.length / 1024 / manyR.pages), ms_per_page: Math.round(ms / manyR.pages), long: longInfo, failures }));
process.exit(failures ? 1 : 0);
