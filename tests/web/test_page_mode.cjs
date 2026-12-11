// Schreiben, page mode ("Seite"): mode switch, writing with several engines, pages,
// progress, cancel, tap to rewrite, PDF download, settings, touch targets, themes,
// a dying worker, documents with marks (PAGE_BASE=<web/ of an older app>: a plain text
// compared with it pixel for pixel and byte for byte).
// Needs the small test model in tests/engine/fixtures (not in git); without it the file is skipped.
const fs = require('fs');
const path = require('path');
const http = require('http');
const L = require('./lib.cjs');

const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
if (!fs.existsSync(path.join(FIX, 'model.json')) || !fs.existsSync(path.join(FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; page mode tests not run');
  process.exit(0);
}
const BIN = fs.readFileSync(path.join(FIX, 'model.bin'));
const MAN = JSON.parse(fs.readFileSync(path.join(FIX, 'model.json'), 'utf8'));
const REPO = `/${L.FAKE_USER}/handwriting-fable-model/resolve/main/`;

/** The model repo as a mock; model.bin comes from a local stand-in for the CDN. */
const closers = [];
async function modelRepo() {
  const srv = http.createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    res.writeHead(200, Object.assign({ 'content-type': 'application/octet-stream', 'content-length': BIN.length }, cors));
    res.end(BIN);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  const cdn = `http://127.0.0.1:${srv.address().port}`;
  return async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/api/whoami-v2') return { status: 200, body: { name: L.FAKE_USER } };
    if (!u.pathname.startsWith(REPO)) return null;
    const file = u.pathname.slice(REPO.length);
    if (file === 'model.json') return { status: 200, body: JSON.stringify(MAN) };
    if (file === 'trained_on.json') return { status: 200, body: { date: '2026-11-20', lines: 100 } };
    if (file === 'model.bin') return { status: 302, headers: { location: `${cdn}/m/model.bin` }, body: '' };
    return { status: 404 };
  };
}

const LETTER = 'Liebe Anna,\n\nvielen Dank für die schönen Blumen. Sie stehen jetzt auf dem Küchentisch.';
// One short word per line: enough lines for two squared pages at the large size, written quickly.
const WORDS = 'Ahorn Birke Eiche Esche Linde Ulme Weide Pappel Kiefer Fichte Tanne Buche Erle Hasel Eibe Kirsche Apfel Birne Pflaume Quitte Feige Olive Zeder Akazie Platane Kastanie Holunder Ginster Efeu Lorbeer'.split(' ').join('\n');
// Long, and none of its pieces in WORDS: written anew, not as an update of WORDS
const LONG = ['baum', 'holz'].flatMap((s) => WORDS.split('\n').map((w) => `${w}${s}`)).join('\n');

const ready = (page) => page.waitForSelector('#gen-work:not([hidden])', { timeout: 30000 });
const dbg = (page) => page.evaluate(() => window.__hw.generate.pageDebug());
// idle: nothing being written and the pen ("Schreiben zeigen") done with what was
const idle = (page, timeout = 240000) => L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.rewriting.length === 0 && !d.pen.engaged; }, timeout, 250);
const noErrors = (errors) => errors.filter((e) => !/Failed to load resource|ERR_/.test(e));
const openStyle = async (page) => { if (!(await page.isVisible('#gen-style'))) await page.click('#gen-style-btn'); };
const pick = async (page, key, value) => { await openStyle(page); await page.click(`.gen-choice[data-k="${key}"][data-v="${value}"]`); await page.waitForTimeout(150); };
/** Inked pixels (differing from the paper at the page's middle left) on page canvas i. */
const inked = (page, i = 0) => page.evaluate(async (k) => {
  await window.__hw.generate.painted();
  const c = document.querySelectorAll('#pg-pages .pg-page canvas')[k];
  if (!c || !c.width) return -1;
  const t = Object.assign(document.createElement('canvas'), { width: c.width, height: c.height });   // drawn by a worker: read a copy
  t.getContext('2d').drawImage(c, 0, 0);
  const d = t.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  const bg = [d[0], d[1], d[2]];
  let n = 0;
  for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 120) n++;
  return n;
}, i);
/** Viewport point of a word's centre (page index, box in mm). */
const wordPoint = (page, w) => page.evaluate(({ p, box }) => {
  const r = document.querySelectorAll('#pg-pages .pg-page')[p].getBoundingClientRect();
  const k = r.width / 210;
  return { x: r.left + ((box[0] + box[2]) / 2) * k, y: r.top + ((box[1] + box[3]) / 2) * k };
}, { p: w.page, box: w.box });
const smallTargets = (page) => page.evaluate(() => [...document.querySelectorAll('#v-schreiben button, #v-schreiben a.btn, #v-schreiben input[type=range], #v-schreiben .pg-switch')]
  .filter((e) => e.offsetParent && !e.hidden).map((e) => { const r = e.getBoundingClientRect(); return [e.id || e.textContent.trim().slice(0, 16) || e.className, Math.round(r.width), Math.round(r.height)]; })
  .filter(([, w, h]) => h < 47.5 || w < 47.5));
/** Page canvas i as drawn (a copy: the worker owns the canvas) against the same page drawn
 *  whole on the main thread: pixels that differ (diff) and that differ like ink from paper
 *  (big: a leftover or a missing stroke), and a hash of what is drawn. */
const canvasData = (page, i = 0) => page.evaluate(async (k) => {
  await window.__hw.generate.painted();
  const c = document.querySelectorAll('#pg-pages .pg-page canvas')[k];
  const read = (src) => { const t = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height }); t.getContext('2d').drawImage(src, 0, 0); return t.getContext('2d').getImageData(0, 0, src.width, src.height).data; };
  const a = read(c), b = read(window.__hw.generate.pageSnapshot(k));
  let diff = 0;
  let big = 0;
  for (let j = 0; j < a.length; j += 4) { const e = Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]); if (e > 24) diff++; if (e > 150) big++; }
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', a))).map((v) => v.toString(16).padStart(2, '0')).join('');
  return { w: c.width, h: c.height, diff, big, hash };
}, i);
/** Pixels in a box (mm) of page canvas i that pass a colour test (name of a test below). */
const countIn = (page, i, box, test) => page.evaluate(async ({ k, box, test }) => {
  await window.__hw.generate.painted();
  const c = document.querySelectorAll('#pg-pages .pg-page canvas')[k];
  const s = c.width / 210, x = Math.max(0, Math.floor(box[0] * s)), y = Math.max(0, Math.floor(box[1] * s));
  const w = Math.max(1, Math.ceil(box[2] * s) - x), h = Math.max(1, Math.ceil(box[3] * s) - y);
  const t = Object.assign(document.createElement('canvas'), { width: c.width, height: c.height });
  t.getContext('2d').drawImage(c, 0, 0);
  const d = t.getContext('2d').getImageData(x, y, w, h).data;
  const tests = {
    marker: (r, g, b) => Math.abs(r - 255) < 14 && Math.abs(g - 238) < 14 && Math.abs(b - 144) < 22,     // gelb multiplied on white
    red: (r, g, b) => r > 120 && r > g + 60 && r > b + 60,
    ink: (r, g, b) => r + g + b < 330,
  };
  let n = 0;
  for (let j = 0; j < d.length; j += 4) if (tests[test](d[j], d[j + 1], d[j + 2])) n++;
  return n;
}, { k: i, box, test });
const pdfFacts = (buf) => {
  const s = buf.toString('latin1');
  return { head: s.slice(0, 5), pages: (s.match(/\/Type \/Page\b(?!s)/g) || []).length, count: Number((s.match(/\/Count (\d+)/) || [])[1]), eof: s.trimEnd().endsWith('%%EOF') };
};

async function tablet(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf });
  await ready(page);

  // ---- the switch ----
  L.check('Zettel is the mode at first, the quick sheet as before', (await page.getAttribute('#gen', 'data-mode')) === 'zettel' && await page.isVisible('#gen-stage') && await page.isHidden('#pg-stage') && await page.isVisible('#gen-text'));
  await page.click('.gen-modes [data-mode="seite"]');
  await page.waitForTimeout(300);
  L.check('Seite: pages instead of the sheet, its own text field and tools', await page.isVisible('#pg-stage') && await page.isHidden('#gen-stage') && await page.isVisible('#pg-text') && await page.isHidden('#gen-text') && await page.isHidden('#gen-again') && await page.isVisible('#pg-pdf'));
  L.check('Seite: the switch says which mode is on', (await page.getAttribute('.gen-modes [data-mode="seite"]', 'aria-checked')) === 'true' && (await page.getAttribute('.gen-modes [data-mode="zettel"]', 'aria-checked')) === 'false');
  L.check('empty: one ruled A4 page and a hint, PDF not yet', (await page.$$('#pg-pages .pg-page')).length === 1 && (await inked(page)) > 50 && await page.isVisible('#pg-empty') && await page.isDisabled('#pg-pdf'));
  // (at 1280 px the text sits beside the pages: the column is the right part of the window)
  const box = await page.evaluate(() => { const r = document.querySelector('#pg-pages .pg-page').getBoundingClientRect(); return [r.width, r.height, document.getElementById('pg-pages').clientWidth]; });
  L.check('the page is A4 and fills the column', Math.abs(box[1] / box[0] - 297 / 210) < 0.01 && Math.abs(box[0] - box[2]) < 1 && box[0] > 600, JSON.stringify(box));
  await page.click('#pg-write');
  await L.until(async () => /Bitte tippe/.test(await page.textContent('#pg-note')), 3000, 50).catch(() => {});
  L.check('no text: asked for one, nothing starts', /Bitte tippe/.test(await page.textContent('#pg-note')) && (await dbg(page)).phase === 'idle');

  // ---- a short letter of two paragraphs ----
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  await page.waitForSelector('#pg-busy:not([hidden])', { timeout: 5000 });
  L.check('writing: progress "schreibt … n von N" and a cancel button', /^schreibt … \d+ von \d+/.test(await page.textContent('#pg-busy-text')) && await page.isVisible('#pg-cancel') && await page.isHidden('#pg-write'));
  const d0 = await dbg(page);
  L.check('writing: several engines at once', d0.workers >= 2 && d0.workers <= 4, String(d0.workers));
  await L.until(async () => (await dbg(page)).placed > 0, 60000, 100);
  L.check('writing: the first piece is on the page before the rest is written', (await dbg(page)).phase === 'writing' || (await dbg(page)).placed > 0);
  await idle(page);
  const d1 = await dbg(page);
  L.check('done: every piece placed on one page', d1.placed === d1.total && d1.pages === 1 && d1.total >= 4, JSON.stringify([d1.placed, d1.total, d1.pages]));
  L.check('done: progress gone, "1 Seite" and how to fix a word', await page.isHidden('#pg-busy') && /^1 Seite · Ein Wort antippen/.test(await page.textContent('#pg-info')) && !(await page.isDisabled('#pg-pdf')));
  L.check('done: two paragraphs with an empty line between', (() => { const lines = [...new Set(d1.words.map((w) => w.line))]; return lines[0] === 0 && !lines.includes(1) && lines.includes(2); })(), JSON.stringify([...new Set(d1.words.map((w) => w.line))]));
  L.check('done: ink on the page', (await inked(page)) > 400, String(await inked(page)));
  L.check('the hint is gone once there is writing', await page.isHidden('#pg-empty'));

  // ---- tap a word, write only its piece again ----
  const target = d1.words.find((w) => w.piece === 2) || d1.words[d1.words.length - 1];
  const pt = await wordPoint(page, target);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(200);
  L.check('tap on a word: its piece is marked and "Neu schreiben" offered', (await dbg(page)).pick === target.piece && await page.isVisible('#pg-redo') && (await page.textContent('#pg-redo')).trim() === 'Neu schreiben');
  const pickBox = await page.evaluate(() => { const r = document.getElementById('pg-pick').getBoundingClientRect(); return [r.top, r.bottom]; });
  L.check('"Neu schreiben" sits next to the word', Math.abs(pickBox[0] - pt.y) < 120 || Math.abs(pickBox[1] - pt.y) < 120, JSON.stringify([pickBox, pt.y]));
  await page.click('#pg-redo');
  await idle(page, 60000);
  const d2 = await dbg(page);
  const same = d1.ink.every((w, i) => i === target.piece || JSON.stringify(w) === JSON.stringify(d2.ink[i]));
  L.check('rewrite: only that piece is written again', d2.versions[target.piece] === 1 && d2.versions.every((v, i) => i === target.piece || v === 0) && same && JSON.stringify(d1.ink[target.piece]) !== JSON.stringify(d2.ink[target.piece]), JSON.stringify(d2.versions));
  const before = (d) => JSON.stringify(d.words.filter((w) => w.piece < target.piece).map((w) => [w.x, w.baseline, w.box]));
  L.check('rewrite: nothing before the piece moves', before(d1) === before(d2));
  L.check('rewrite: the piece stays marked so it can be written again', (await dbg(page)).pick === target.piece && await page.isEnabled('#pg-redo'));
  const margin = await page.evaluate(() => { const r = document.querySelector('#pg-pages .pg-page').getBoundingClientRect(); return { x: r.right - 20, y: r.top + 8 * (r.width / 210) }; });
  await page.mouse.click(margin.x, margin.y);   // the top margin: no word there
  await page.waitForTimeout(150);
  L.check('tap on empty paper: the mark goes', (await dbg(page)).pick === null && await page.isHidden('#pg-pick'));

  // ---- PDF ----
  const dl = async () => { const [d] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]); return { name: d.suggestedFilename(), data: fs.readFileSync(await d.path()) }; };
  const today = new Date(); const ymd = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const pdf1 = await dl();
  const f1 = pdfFacts(pdf1.data);
  L.check('PDF: a PDF with the date in its name, one page', pdf1.name === `handschrift-${ymd}.pdf` && f1.head === '%PDF-' && f1.pages === 1 && f1.count === 1 && f1.eof, JSON.stringify([pdf1.name, f1]));
  L.check('PDF: content compressed in the browser (CompressionStream)', pdf1.data.toString('latin1').includes('/FlateDecode'));

  // ---- paper and size only lay out again ----
  await pick(page, 'paper', 'kariert');
  await pick(page, 'docsize', 'gross');
  const d3 = await dbg(page);
  L.check('Kariert, Groß: laid out again, nothing written', d3.settings.paper === 'kariert' && d3.settings.size === 'gross' && d3.seed === d2.seed && JSON.stringify(d3.ink) === JSON.stringify(d2.ink) && d3.phase === 'idle');
  L.check('Stil in page mode: Schrift instead of Größe, Papier shows the page\'s paper', await page.isVisible('[data-k="docsize"][data-v="gross"]') && await page.isHidden('#gen-size') && (await page.getAttribute('#gen-style [data-k="paper"][data-v="kariert"]', 'aria-checked')) === 'true');
  await page.click('#gen-style-btn');

  // ---- two pages; the progress counts pieces and estimates the time left ----
  await page.fill('#pg-text', WORDS);
  // every status text, gathered in the page: polling from here misses some under load
  await page.evaluate(() => { const b = document.getElementById('pg-busy-text'); window.__busy = new Set(); new MutationObserver(() => window.__busy.add(b.textContent)).observe(b, { childList: true, subtree: true, characterData: true }); });
  await page.click('#pg-write');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && !d.pen.engaged; }, 240000, 100);
  const seen = new Set(await page.evaluate(() => [...window.__busy]));
  const d4 = await dbg(page);
  L.check('long text: two pages, all placed', d4.pages === 2 && d4.placed === d4.total && d4.total === 30 && (await page.$$('#pg-pages .pg-page')).length === 2, JSON.stringify([d4.pages, d4.placed, d4.total]));
  L.check('long text: the second page starts on its first line', d4.words.find((w) => w.page === 1).line === 0);
  L.check('progress: a remaining time once the rate is measured', [...seen].some((t) => /von 30 · .*noch (etwa \d+ Min\.|unter 1 Min\.)/.test(t)), [...seen].slice(0, 6).join(' | '));
  L.check('progress: the page being written is named', [...seen].some((t) => /· Seite 2/.test(t)), [...seen].filter((t) => /Seite/.test(t)).slice(0, 2).join(' | '));
  L.check('"2 Seiten" when done', /^2 Seiten/.test(await page.textContent('#pg-info')));
  await page.evaluate(() => { const s = document.getElementById('pg-stage'); s.scrollTop = s.scrollHeight; });
  await page.waitForTimeout(300);
  L.check('second page drawn when scrolled to', (await inked(page, 1)) > 100, String(await inked(page, 1)));
  const pdf2 = pdfFacts((await dl()).data);
  L.check('PDF: page count matches the pages shown', pdf2.pages === 2 && pdf2.count === 2, JSON.stringify(pdf2));

  // ---- Anhalten ----
  await page.fill('#pg-text', LONG);
  await page.click('#pg-write');
  // (once the pen has written something: what it has not shown stays unshown while paused)
  await L.until(async () => { const d = await dbg(page); return d.phase === 'writing' && d.done >= 3 && d.placed >= 3 && d.pen.log.length > 20; }, 60000, 100);
  await page.click('#pg-cancel');
  await L.until(async () => { const d = await dbg(page); return d.pen.paused && !d.pen.cur; }, 15000, 100);
  const c1 = await dbg(page);
  await page.waitForTimeout(2000);
  const c2 = await dbg(page);
  L.check('Anhalten: stops; what is written stays', c1.placed >= 3 && c1.placed < c1.total && c2.placed === c1.placed && c2.phase === 'idle', JSON.stringify([c1.placed, c2.placed, c1.total]));
  L.check('Anhalten: the status says so, "Fortsetzen" and the PDF possible', /^Angehalten · \d+ von \d+$/.test((await page.textContent('#pg-info')).trim()) && (await page.textContent('#pg-write')).trim() === 'Fortsetzen' && !(await page.isDisabled('#pg-pdf')), await page.textContent('#pg-info'));

  // ---- the quick sheet is untouched; text and settings survive tabs and a reload ----
  await page.click('.gen-modes [data-mode="zettel"]');
  await page.fill('#gen-text', 'Guten Morgen');
  await page.click('#gen-write');
  await L.until(async () => { const d = await page.evaluate(() => window.__hw.generate.debug()); return d.phase === 'idle' && d.page && d.page.words.length > 0; }, 90000, 100);
  const zw = await page.evaluate(() => window.__hw.generate.debug().page.words.map((w) => w.text));
  L.check('Zettel still writes as before', await page.isVisible('#gen-stage') && zw.length >= 1 && zw.join(' ').replace(/\s+/g, ' ') === 'Guten Morgen', JSON.stringify(zw));
  await page.click('.gen-modes [data-mode="seite"]');
  await page.click('a[data-route="einstellungen"]');
  await page.waitForSelector('#v-einstellungen:not([hidden])');
  await page.click('a[data-route="schreiben"]');
  await page.waitForTimeout(400);
  const t1 = await dbg(page);
  L.check('tab switch: mode, text, settings and the pages are still there', t1.mode === 'seite' && (await page.inputValue('#pg-text')) === LONG && t1.settings.paper === 'kariert' && t1.placed === c2.placed && (await inked(page)) > 100, JSON.stringify([t1.mode, t1.placed, c2.placed, await inked(page)]));
  await page.waitForTimeout(400);
  await page.reload();
  await page.waitForFunction(() => window.__hwReady).then(() => page.evaluate(() => window.__hwReady));
  await ready(page);
  const t2 = await dbg(page);
  L.check('reload: mode, text, paper and size restored (the pages are not stored)', t2.mode === 'seite' && (await page.inputValue('#pg-text')) === LONG && t2.settings.paper === 'kariert' && t2.settings.size === 'gross' && t2.placed === 0 && await page.isVisible('#pg-stage'));
  L.check('reload: the quick sheet keeps its own text', (await page.inputValue('#gen-text')) === 'Guten Morgen');

  L.check('tablet: touch targets at least 48 px (page mode, Stil open)', await (async () => { await openStyle(page); if (!(await page.isVisible('#gen-more'))) await page.click('#gen-more-btn'); await page.waitForTimeout(100); const s = await smallTargets(page); if (s.length) console.log(JSON.stringify(s)); return s.length === 0; })());
  L.check('tablet: no horizontal scrolling', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  L.check('tablet: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** The same document seed written by one engine and by several gives the same pages. */
async function workersAgree(browser, server) {
  const out = [];
  for (const cores of [2, 4]) {
    const hf = await modelRepo();
    const init = `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => ${cores} });`;
    const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init });
    await ready(page);
    await page.click('.gen-modes [data-mode="seite"]');
    await page.fill('#pg-text', 'Am Montag um acht\nim Garten hinter dem Haus');
    // the document seed comes from Math.random: fixed for this one click
    await page.evaluate(() => { const r = Math.random; Math.random = () => 0.25; document.getElementById('pg-write').click(); Math.random = r; });
    await idle(page);
    const d = await dbg(page);
    out.push({ workers: d.workers, words: JSON.stringify(d.words), ms: d.ms });
    L.check(`${cores} cores: no page errors`, noErrors(errors).length === 0, noErrors(errors).join(' | '));
    await ctx.close();
  }
  L.check('one engine and several write the same pages for the same seed', out[0].workers === 1 && out[1].workers === 3 && out[0].words === out[1].words, JSON.stringify(out.map((o) => [o.workers, Math.round(o.ms)])));
}

/** A long Markdown text of n characters (seeded): headings, paragraphs, lists, bold words. */
function longMarkdown(n, seed = 7) {
  const words = 'Zelle Energie Licht Wasser Brücke Garten Prüfung Sauerstoff Kloster Abend Winter Straße und die der mit für ist auf dem'.split(' ');
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const some = (k) => Array.from({ length: k }, () => words[Math.floor(rnd() * words.length)]).join(' ');
  const out = [];
  for (let i = 0, len = 0; len < n; i++) {
    const b = i % 9 === 0 ? `## ${some(3)}` : i % 5 === 0 ? `- ${some(6)}\n- **${some(2)}** ${some(5)}` : `${some(20 + Math.floor(rnd() * 40))}.`;
    out.push(b);
    len += b.length + 2;
  }
  return out.join('\n\n').slice(0, n);
}

/** A worker that dies, a rewrite lost to "Anhalten", Stil over a mark, a paste of 400 000
 *  characters (no length limit), a text file put in, a keyboard's text of many lines. */
async function robustness(browser, server) {
  const hf = await modelRepo();
  // 4 cores: 3 engines; the third worker created dies on its first piece (as on a crash or out of memory)
  // (the workers' scripts and the page's long tasks are noted)
  const init = `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 }); window.__workers = 0; window.__workerUrls = []; const W0 = window.Worker;
    window.__lt = []; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push(Math.round(e.duration)); }).observe({ type: 'longtask', buffered: true }); } catch (_) {}
    window.Worker = class extends W0 { constructor(...a) { super(...a); this.n = ++window.__workers; window.__workerUrls.push(String(a[0])); }
      postMessage(m, ...r) { if (this.n === 3 && m && m.type === 'write') { if (!this.dead) { this.dead = true; setTimeout(() => this.onerror && this.onerror({ message: 'simulated crash' }), 50); } return; } return super.postMessage(m, ...r); } };`;
  const { page, ctx, cdp, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  await idle(page);
  const d = await dbg(page);
  const made = await page.evaluate(() => window.__workers);
  L.check('a worker dies: it is replaced and the whole text is written', d.placed === d.total && d.total >= 4 && (await page.isHidden('#pg-note')) && made >= 4, JSON.stringify([d.placed, d.total, made, await page.textContent('#pg-note')]));

  // a rewrite asked for while writing, then "Abbrechen": the note says the rewrite went too
  await page.fill('#pg-text', `${WORDS}\n${WORDS}`);
  await page.click('#pg-write');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'writing' && d.placed >= 2 && d.words.length > 0; }, 60000, 100);
  const w = (await dbg(page)).words[0];
  const pt = await wordPoint(page, w);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(150);
  await page.click('#pg-redo');
  await page.click('#pg-cancel');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && !d.rewriting.length && (d.pen.paused || !d.pen.engaged) && !d.pen.cur; }, 30000, 100);
  L.check('rewrite while writing, then Anhalten: the note says the rewrite was dropped', /Neuschreiben ist abgebrochen/.test(await page.textContent('#pg-note')), await page.textContent('#pg-note'));

  // Stil opened over a marked word: the mark and its bar go
  if ((await dbg(page)).pick === null) { await page.mouse.click(pt.x, pt.y); await page.waitForTimeout(150); }
  const marked = (await dbg(page)).pick !== null && await page.isVisible('#pg-redo');
  await page.click('#gen-style-btn');
  await page.waitForTimeout(150);
  L.check('Stil opens: the mark and "Neu schreiben" go', marked && (await dbg(page)).pick === null && await page.isHidden('#pg-pick'));
  await page.click('#gen-style-btn');

  // a paste of 400 000 characters (ten times what the field once took): taken whole, nothing
  // said of a cut, kept whole, and whole again after a reload.  Its format is read in a
  // worker: no task of the page holds it long (the paste itself: about 0.1 s here).
  const long = longMarkdown(400000);
  const field = () => page.evaluate(() => { const t = document.getElementById('pg-text'); return { length: t.value.length, spell: t.spellcheck, note: document.getElementById('pg-note').hidden ? '' : document.getElementById('pg-note').textContent }; });
  const sameText = (want) => page.evaluate((w) => document.getElementById('pg-text').value === w, want);
  const longest = () => page.evaluate(() => Math.max(0, ...window.__lt));
  await page.fill('#pg-text', '');
  await page.evaluate(() => { window.__inputs = []; document.getElementById('pg-text').addEventListener('input', (e) => window.__inputs.push(e.inputType)); });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  const copied = await page.evaluate((v) => navigator.clipboard.writeText(v).then(() => true, () => false), long);
  await page.click('#pg-text');
  await page.evaluate(() => { window.__lt.length = 0; window.__inputs.length = 0; });
  if (copied) await page.keyboard.press('ControlOrMeta+V');
  if (!copied || !(await page.evaluate(() => window.__inputs.length))) {
    // no clipboard here: put in as a paste puts it in, one input event
    await page.evaluate((v) => { const t = document.getElementById('pg-text'); t.setRangeText(v, 0, t.value.length, 'end'); t.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' })); }, long);
  }
  await page.waitForTimeout(300);
  const f1 = await field();
  const inputs = await page.evaluate(() => window.__inputs.slice());
  L.check(`a paste of 400 000 characters${copied ? '' : ' (no clipboard: put in)'}: whole, one input event, nothing said of a cut, no spell checking`,
    f1.length === long.length && (await sameText(long)) && inputs.length === 1 && inputs[0] === 'insertFromPaste' && !/gekürzt/.test(f1.note) && f1.note === '' && f1.spell === false,
    JSON.stringify([f1, long.length, inputs.slice(0, 5), inputs.length]));
  const shown = await L.until(async () => (await page.textContent('#pg-detected')) === 'Markdown', 20000, 100).then(() => true, () => false);
  const read = await page.evaluate(() => window.__workerUrls.filter((u) => /format-worker\.js$/.test(u)).length);
  const lt1 = await longest();
  L.check('the long text: its format named (Markdown), read in the format worker, no long task held the page', shown && read === 1 && lt1 < 3000,
    JSON.stringify([await page.textContent('#pg-detected'), read, lt1, await page.evaluate(() => window.__lt.slice(0, 12))]));
  const kept = await L.until(async () => (await page.evaluate(async () => ((await window.__hw.store.kvGet('page', null)) || {}).text || '')).length === long.length, 10000, 100).then(() => true, () => false);
  L.check('the long text is kept whole', kept && await page.evaluate(async (w) => (await window.__hw.store.kvGet('page', null)).text === w, long));

  // a reload: the text comes back whole, its format read in the worker again
  await page.reload();
  await ready(page);
  if (await page.isHidden('#pg-text')) await page.click('.gen-modes [data-mode="seite"]');
  await page.waitForTimeout(300);
  const f2 = await field();
  const back = await L.until(async () => (await page.textContent('#pg-detected')) === 'Markdown', 20000, 100).then(() => true, () => false);
  const lt2 = await longest();
  L.check('after a reload: the long text whole, no spell checking, its format named, no long task held the start', f2.length === long.length && (await sameText(long)) && f2.spell === false && back && lt2 < 3000,
    JSON.stringify([f2, back, await page.textContent('#pg-detected'), lt2, await page.evaluate(() => window.__lt.slice(0, 12))]));

  // cut below 100 000 characters: spell checking on again
  await page.focus('#pg-text');
  await page.evaluate(() => { const t = document.getElementById('pg-text'); t.setSelectionRange(60000, t.value.length); });
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(150);
  const f3 = await field();
  L.check('the text cut to 60 000 characters: spell checking again', f3.length === 60000 && f3.spell === true && (await sameText(long.slice(0, 60000))), JSON.stringify(f3));

  // "Textdatei öffnen": a file of 450 000 characters (UTF-8) takes the text's place, one input event
  const file = longMarkdown(450000, 11);
  await page.evaluate(() => { window.__lt.length = 0; window.__inputs = []; document.getElementById('pg-text').addEventListener('input', (e) => window.__inputs.push(e.inputType)); });
  await page.setInputFiles('#pg-file', { name: 'skript.md', mimeType: 'text/markdown', buffer: Buffer.from(file, 'utf8') });
  // the field holds a text: asked first
  const asked4 = await L.until(() => page.evaluate(() => !!document.getElementById('pg-file-ask')?.open), 10000, 50).then(() => true, () => false);
  L.check('a text file over the text: "Text ersetzen?" first, the text untouched meanwhile', asked4 && (await field()).length === 60000, JSON.stringify(await field()));
  await page.click('#pg-file-replace');
  await L.until(async () => (await field()).length === file.length, 10000, 50).catch(() => {});
  const f4 = await field();
  const inputs4 = await page.evaluate(() => window.__inputs.slice());
  L.check('a text file of 450 000 characters: in whole, in place of the text, one input event', f4.length === file.length && (await sameText(file)) && inputs4.length === 1 && inputs4[0] === 'insertFromPaste' && f4.spell === false && f4.note === '',
    JSON.stringify([f4, file.length, inputs4.length]));
  const kept4 = await L.until(async () => (await page.evaluate(async () => ((await window.__hw.store.kvGet('page', null)) || {}).text || '')).length === file.length, 10000, 100).then(() => true, () => false);
  L.check('the file\'s text is kept, and no long task held the page', kept4 && (await longest()) < 3000, JSON.stringify(await page.evaluate(() => window.__lt.slice(0, 12))));

  // a keyboard's text of many lines (Chromium: an input event per line, all in one task): the
  // field is sized (on a phone: it reads the whole text) at the first and once after the last
  if (cdp) {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.fill('#pg-text', '');
    await page.focus('#pg-text');
    await page.evaluate(() => {
      window.__lt.length = 0; window.__inputs = []; window.__sized = 0;
      const t = document.getElementById('pg-text'), get = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight').get;
      t.addEventListener('input', (e) => window.__inputs.push(e.inputType));
      Object.defineProperty(t, 'scrollHeight', { configurable: true, get() { window.__sized++; return get.call(this); } });
    });
    const lines = Array.from({ length: 500 }, (_, i) => `Zeile ${i + 1} mit ein paar Wörtern`).join('\n');
    await cdp.send('Input.insertText', { text: lines });
    await page.waitForTimeout(300);
    const f5 = await field();
    const [n5, sized] = await page.evaluate(() => [window.__inputs.length, window.__sized]);
    L.check('a keyboard\'s text of 500 lines: whole, the field sized once after it, not at each line', f5.length === lines.length && (await sameText(lines)) && n5 >= 1 && sized >= 1 && sized <= 4 && (await longest()) < 3000,
      JSON.stringify([f5.length, lines.length, n5, sized, await longest()]));
  }
  L.check('robustness: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

const RICH = `# {datum} {mitte} Zellatmung
Die ==Mitochondrien== sind die *Kraftwerke* der Zelle.
- Glukose wird abgebaut
  - in mehreren Schritten
- [x] Text gelesen
- [ ] Skizze zeichnen
Glukose -> Energie
> Merke: ohne Sauerstoff keine Atmung
Das ist [wichtig]{rot} fuer uns.
---
Ende`;
// "Now" for new Date() is 26.11.2026 10:00 ({datum}, \today, the PDF's date); Date.now and
// the timers run on, so nothing that measures time is touched.
const FIXED_DAY = `{ const D = Date, at = new D(2026, 10, 26, 10, 0).getTime();
  window.Date = new Proxy(D, { construct: (t, a) => (a.length ? new D(...a) : new D(at)), apply: () => new D(at).toString() }); }`;
const inflated = (buf) => {
  const zlib = require('zlib'), s = buf.toString('latin1'), out = [];
  const re = /stream\n/g;
  let m;
  while ((m = re.exec(s))) {
    const end = s.indexOf('\nendstream', m.index);
    const raw = buf.subarray(m.index + 7, end);
    try { out.push(zlib.inflateSync(raw).toString('latin1')); } catch (_) { out.push(raw.toString('latin1')); }
  }
  return s + out.join('\n');
};

/** A document with marks: what the screen shows, the PDF, a tap inside a list, the choice 'text'. */
async function rich(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', RICH);
  await page.waitForTimeout(400);
  L.check('rich: the detected format is named beside the field', (await page.textContent('#pg-detected')).trim() === 'Markdown', await page.textContent('#pg-detected'));
  await page.click('#pg-write');
  await idle(page);
  const d = await dbg(page);
  L.check('rich: written as a document, all placed on one page', d.format === 'markdown' && !!d.rich && d.placed === d.total && d.pages === 1, JSON.stringify([d.format, d.placed, d.total, d.pages]));
  const rp = d.rich.pages[0], kinds = rp.strokes.map((s) => s.kind);
  L.check('rich: underlines, bullets, check boxes, a tick, an arrow, a frame and a rule are drawn', ['underline', 'bullet', 'check', 'tick', 'arrow', 'frame', 'rule'].every((k) => kinds.includes(k)) && rp.bands.length === 1, JSON.stringify([...new Set(kinds)]));
  // the school header: the date at the left edge, the title centred on the same line
  const head = d.words.filter((w) => w.block === 0), date = head.filter((w) => /2026/.test(w.text)), title = head.filter((w) => !/2026/.test(w.text));
  const tl = Math.min(...title.map((w) => w.box[0])), tr = Math.max(...title.map((w) => w.box[2]));
  L.check('rich: {datum} is the day of writing, at the left edge', date.length === 1 && date[0].text === '26.11.2026' && Math.abs(date[0].x - 20) < 1, JSON.stringify(date.map((w) => [w.text, w.x])));
  L.check('rich: the title is centred on the same line as the date', title.length >= 1 && Math.abs((tl + tr) / 2 - (20 + 195) / 2) < 1.5 && title.every((w) => w.line === date[0].line), JSON.stringify([tl, tr]));
  // the canvas
  const band = rp.bands[0].box;
  L.check('canvas: the marker colour under the highlighted word', (await countIn(page, 0, band, 'marker')) > 200, String(await countIn(page, 0, band, 'marker')));
  const red = d.words.find((w) => w.style && w.style.color === 'rot');
  L.check('canvas: the coloured word in its colour', !!red && (await countIn(page, 0, red.box, 'red')) > 40, red && String(await countIn(page, 0, red.box, 'red')));
  const fr = rp.frames[0].rect, boxed = d.words.filter((w) => w.frame != null);
  L.check('rich: the boxed words lie inside their frame', boxed.length >= 3 && boxed.every((w) => w.box[0] > fr[0] && w.box[2] < fr[2] && w.box[1] > fr[1] && w.box[3] < fr[3]), JSON.stringify(fr));
  const leftEdge = await countIn(page, 0, [fr[0] - 1, fr[1] + 2, fr[0] + 1, fr[3] - 2], 'ink'), rightEdge = await countIn(page, 0, [fr[2] - 1, fr[1] + 2, fr[2] + 1, fr[3] - 2], 'ink');
  L.check('canvas: frame strokes left and right of the boxed words', leftEdge > 30 && rightEdge > 30, JSON.stringify([leftEdge, rightEdge]));
  const bullet = rp.strokes.find((s) => s.kind === 'bullet'), item = d.words.filter((w) => d.rich.blocks[w.block].type === 'item' && w.line === d.words.find((x) => x.text === 'Glukose').line);
  L.check('canvas: a bullet left of its item', !!bullet && item.length && bullet.box[2] < Math.min(...item.map((w) => w.x)) && (await countIn(page, 0, [bullet.box[0] - 0.3, bullet.box[1] - 0.3, bullet.box[2] + 0.3, bullet.box[3] + 0.3], 'ink')) > 10, JSON.stringify(bullet && bullet.box));
  const c1 = await canvasData(page, 0);
  // A region drawn anew is clipped, and a clipped path is rasterised a little differently at
  // its edges (measured: 8-70 of 4.4 M pixels, by up to 120 of 765 levels summed): fine, but
  // old ink left over or ink missing would differ like ink from paper.
  L.check('canvas: written piece by piece, it equals the page drawn whole (no leftovers)', c1.big === 0 && c1.diff < 400, JSON.stringify(c1));
  // the PDF
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
  const pdf = inflated(fs.readFileSync(await dl.path()));
  L.check('PDF: the highlighter band, the red ink and the frame strokes', /\/BM \/Multiply/.test(pdf) && /0\.77 0\.16 0\.16 RG/.test(pdf) && /0 J/.test(pdf), '');
  L.check('PDF: the text layer holds the words, the date, the markers and the arrow', ['(26.11.2026 ', '(Zellatmung)', '(Mitochondrien', '([x] ', '(-> '].every((t) => pdf.includes(t)) && /3 Tr/.test(pdf), ['(26.11.2026 ', '(Zellatmung)', '(Mitochondrien', '([x] ', '(-> '].filter((t) => !pdf.includes(t)).join(' '));
  L.check('PDF: named after the title of the header line', /Zellatmung/.test(Buffer.from(pdf.match(/\/Title <FEFF([0-9A-F]+)>/)[1], 'hex').swap16().toString('utf16le')));

  // a tap on a word inside a list: its piece is written again, the list stays drawn
  const target = d.words.find((w) => w.text === 'mehreren');
  const pt = await wordPoint(page, target);
  await page.mouse.click(pt.x, pt.y);
  await page.waitForTimeout(200);
  L.check('rich: a tap in a list item marks its piece', (await dbg(page)).pick === target.piece);
  await page.click('#pg-redo');
  await idle(page, 60000);
  const d2 = await dbg(page);
  const kinds2 = d2.rich.pages[0].strokes.map((s) => s.kind);
  L.check('rich: the list item is written again, the rest stays', d2.versions[target.piece] === 1 && d2.versions.every((v, i) => i === target.piece || v === 0) && JSON.stringify(d2.ink[target.piece]) !== JSON.stringify(d.ink[target.piece]), JSON.stringify(d2.versions));
  L.check('rich: after the rewrite the decorations are all there', JSON.stringify(kinds.filter((k) => k !== 'word').sort()) === JSON.stringify(kinds2.filter((k) => k !== 'word').sort()));
  const c2 = await canvasData(page, 0);
  L.check('canvas: after the rewrite it equals the page drawn whole (no leftovers)', c2.big === 0 && c2.diff < 400 && c2.hash !== c1.hash, JSON.stringify(c2));

  // the choice 'text': marks are written as typed
  await page.click('#pg-format');
  await page.click('#pg-format-panel [data-v="text"]');
  await page.click('#pg-format');
  await page.fill('#pg-text', '**fett** und ==gelb==');
  await page.waitForTimeout(400);
  L.check('choice "Nur Text": nothing named beside the field', (await page.textContent('#pg-detected')).trim() === '');
  await page.click('#pg-write');
  await idle(page);
  const d3 = await dbg(page);
  L.check('choice "Nur Text": the marks are written as typed', d3.format === 'text' && !d3.rich && d3.words.map((w) => w.text).join(' ') === '**fett** und ==gelb==', JSON.stringify(d3.words.map((w) => w.text)));
  L.check('rich: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** A table is written in the app: its cells between its column lines, its grid on the canvas. */
const TABLE = 'Vokabeln\n\n| English | Deutsch |\n|---|---|\n| journey | die Reise |\n| although | obwohl |';
async function table(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', TABLE);
  await page.waitForTimeout(400);
  await page.click('#pg-write');
  await idle(page);
  const d = await dbg(page);
  L.check('table: written as a document with a table, all placed', d.format === 'markdown' && !!d.rich && d.rich.blocks.some((b) => b.type === 'table') && d.placed === d.total && d.pages === 1, JSON.stringify([d.format, d.placed, d.total, d.pages]));
  const grid = d.rich.pages[0].strokes.filter((s) => s.kind === 'grid'), verts = grid.filter((s) => s.box[3] - s.box[1] > 10);
  // four row lines and three column lines; the one under the header drawn twice, or once and firmer where its row leaves no room
  const firm = grid.filter((s) => s.bold).length;
  L.check('table: its grid is drawn, one stroke a line', ((grid.length === 5 + 3 && !firm) || (grid.length === 4 + 3 && firm === 1)) && verts.length === 3, `${grid.length} ${firm}`);
  const xs = verts.map((s) => (s.box[0] + s.box[2]) / 2).sort((a, b) => a - b), cells = d.words.filter((w) => d.rich.blocks[w.block].type === 'table');
  L.check('table: every word of a cell between two column lines', cells.length >= 6 && cells.every((w) => xs.some((x, i) => i < xs.length - 1 && w.box[0] > x && w.box[2] < xs[i + 1])), JSON.stringify(xs));
  const counts = [];
  for (const s of verts) counts.push(await countIn(page, 0, [s.box[0] - 0.4, s.box[1] + 1, s.box[2] + 0.4, s.box[3] - 1], 'ink'));
  L.check('canvas: ink along every column line', counts.every((n) => n > 30), JSON.stringify(counts));
  const top = grid.filter((s) => s.box[3] - s.box[1] < 2).sort((a, b) => a.box[1] - b.box[1])[0];
  L.check('canvas: ink along the top line of the grid', !!top && (await countIn(page, 0, [top.box[0] + 2, top.box[1] - 0.3, top.box[2] - 2, top.box[3] + 0.3], 'ink')) > 60);
  const c1 = await canvasData(page, 0);
  L.check('canvas: the table page equals the page drawn whole', c1.big === 0 && c1.diff < 400, JSON.stringify(c1));
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
  const pdf = inflated(fs.readFileSync(await dl.path()));
  L.check('PDF: the cells in the text layer', ['(English ', '(journey ', '(die ', '(obwohl)'].every((t) => pdf.includes(t)), ['(English ', '(journey ', '(die ', '(obwohl)'].filter((t) => !pdf.includes(t)).join(' '));
  L.check('table: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** A text without marks gives the same canvas pixels and PDF bytes as the app before marks
 *  (PAGE_BASE: the web/ folder of that app; skipped without it). */
async function plainSame(browser, server) {
  const base = process.env.PAGE_BASE;
  if (!base) { console.log('SKIP plainSame: set PAGE_BASE to the web/ folder of the app to compare with'); return; }
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname === '/') { res.writeHead(302, { location: '/index.html' }); res.end(); return; }
    const f = path.join(base, decodeURIComponent(u.pathname));
    if (!f.startsWith(path.resolve(base) + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); res.end(); return; }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  const other = { url: `http://localhost:${srv.address().port}/index.html` };
  // The typical letter size comes from the first 4 pieces (pen.js FIRST_PIECES), in the app before
  // from 12: texts of up to four pieces are compared with it, longer ones with and without the
  // pen.  The second look: a text long enough that lines are laid out again once the typical
  // size is fixed; the third and the fourth: marks and a table, whose canvas is compared drawn
  // whole (another pen and back: a page written piece by piece has clipped regions, whose
  // edge pixels depend on the order the pieces came in).  The last device row is left out of
  // the hash: the paper ends inside it, and the app before drew paper over paper there on a
  // redraw (this app clears first; canvasData checks the whole page against one drawing).
  const looks = [['plain, four pieces at most', 'Liebe Anna,\n\nvielen Dank für die schönen Blumen.', [], true],
    ['plain, Bleistift, kariert, dunkel', `${LETTER}\n\n${WORDS.split('\n').slice(0, 18).join(' ')}`, [['pen', 'bleistift'], ['paper', 'kariert'], ['scheme', 'light_on_dark']], false],
    ['marks and a table, Bleistift', PEN_DOC, [['pen', 'bleistift']], false],
    ['a table with marks, four pieces, Bleistift', '| ==Kern== | Wand |\n|---|---|\n| hart | *weich* |', [['pen', 'bleistift']], true]];
  for (const [tag, text, sets, withBase] of looks) {
    const out = [];
    // this app with the pen, this app without it, the app before
    for (const [s, pen] of [[server, true], [server, false], ...(withBase ? [[other, null]] : [])]) {
      const hf = await modelRepo();
      const { page, ctx, errors } = await L.newApp(browser, s, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY });
      await ready(page);
      await page.click('.gen-modes [data-mode="seite"]');
      for (const [k, v] of sets) await pick(page, k, v);
      if (sets.length) await page.click('#gen-style-btn');
      if (pen === false) await setAnimate(page, false);
      await page.fill('#pg-text', text);
      // the document seed comes from Math.random: fixed for this one click (and the field left
      // first, so that it shrinks now and not under the next click)
      await page.evaluate(() => { document.activeElement.blur(); const r = Math.random; Math.random = () => 0.25; document.getElementById('pg-write').click(); Math.random = r; });
      if (pen === null) await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.rewriting.length === 0; }, 240000, 150);
      else await idle(page);
      const total = (await dbg(page)).total;
      if (sets.some(([, v]) => v === 'bleistift') && pen !== true) { await pick(page, 'pen', 'fineliner'); await pick(page, 'pen', 'bleistift'); await page.click('#gen-style-btn'); }
      const whole = pen === null ? null : await canvasData(page, 0);
      const c = await page.evaluate(async () => {
        await window.__hw.generate.painted();
        const src = document.querySelector('#pg-pages .pg-page canvas');
        const t = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height });
        t.getContext('2d').drawImage(src, 0, 0);
        const a = t.getContext('2d').getImageData(0, 0, t.width, t.height - 1).data;
        return [t.width, t.height, Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', a))).map((v) => v.toString(16).padStart(2, '0')).join('')].join(' ');
      });
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
      out.push({ canvas: c, pdf: fs.readFileSync(await dl.path()), errors: noErrors(errors), total, whole });
      await ctx.close();
    }
    const before = withBase ? ' and in the app before' : '';
    L.check(`${tag}: the same canvas pixels with the pen, without it${before}`, out.every((o) => o.canvas === out[0].canvas) && (!withBase || out[0].total <= 4), out.map((o) => `${o.total}: ${o.canvas}`).join(' | '));
    L.check(`${tag}: with and without the pen, the canvas is the page drawn once, whole`, out.filter((o) => o.whole).every((o) => o.whole.diff === 0 && o.whole.big === 0), JSON.stringify(out.map((o) => o.whole)));
    L.check(`${tag}: the same PDF bytes with the pen, without it${before}`, out.every((o) => o.pdf.equals(out[0].pdf)), out.map((o) => o.pdf.length).join(' | '));
    L.check(`${tag}: no page errors`, out.every((o) => !o.errors.length), out.flatMap((o) => o.errors).join(' | '));
  }
}

// ---------- the pen ("Schreiben zeigen") ----------

const PEN_DOC = `${RICH}\n\n${TABLE}`;
/** Click "Schreiben" with the document seed fixed (Math.random for this one click). */
const writeSeeded = (page) => page.evaluate(() => { document.activeElement.blur(); const r = Math.random; Math.random = () => 0.25; document.getElementById('pg-write').click(); Math.random = r; });
const setAnimate = async (page, on) => {
  await openStyle(page);
  if (!(await page.isVisible('#gen-more'))) await page.click('#gen-more-btn');
  if ((await page.isChecked('#pg-animate')) !== on) await page.click('label:has(#pg-animate)');
  await page.click('#gen-style-btn');
};
/** With the pen stopped: page canvases against the same pages drawn whole with only what the
 *  pen has written (the box of the stroke on its way left out).  big: pixels that differ like
 *  ink from paper (ahead of the pen, or missing), worst page. */
const aheadCheck = (page) => page.evaluate(async () => {
  const g = window.__hw.generate;
  g.pageDebug().pause(true);
  await g.painted();
  const out = { big: 0, pages: 0 };
  const cs = document.querySelectorAll('#pg-pages .pg-page canvas');
  const drawn = g.pageDebug().drawn;
  for (let k = 0; k < cs.length; k++) {
    if (!drawn[k] || !cs[k].width) continue;
    const read = (src) => { const t = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height }); t.getContext('2d').drawImage(src, 0, 0); return t.getContext('2d').getImageData(0, 0, src.width, src.height).data; };
    const snap = g.pageDebug().shownSnapshot(k);
    const a = read(cs[k]), b = read(snap), W = cs[k].width, box = snap.pen;
    let big = 0;
    for (let j = 0; j < a.length; j += 4) {
      const x = (j / 4) % W, y = Math.floor(j / 4 / W);
      if (box && x >= box[0] - 2 && x <= box[2] + 2 && y >= box[1] - 2 && y <= box[3] + 2) continue;
      if (Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]) > 150) big++;
    }
    if (big > out.big) out.at = { page: k, box, log: g.pageDebug().pen.log.length };
    out.big = Math.max(out.big, big); out.pages++;
  }
  g.pageDebug().pause(false);
  return out;
});

/** The pen writes in reading order, decorations at their place, nothing ahead of it; a pen
 *  change on the way; the PDF as soon as all is written; the finished page as drawn whole. */
async function penWrites(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  L.check('pen: "Schreiben zeigen" is on by default', await page.isChecked('#pg-animate'));
  await page.fill('#pg-text', PEN_DOC);
  await writeSeeded(page);
  let worst = 0, worstAt = null, samples = 0, changed = false, early = null, sawNow = false, rested = false;
  for (let k = 0; k < 2000; k++) {
    const d = await dbg(page);
    if (d.phase === 'idle' && !d.pen.engaged) break;
    if (d.pen.engaged && d.pen.frontier) sawNow = sawNow || d.pen.now;
    if (d.phase === 'writing' && d.pen.log.length === 0 && d.done > 0) rested = true;
    if (k % 6 === 0 && d.pen.log.length) { const c = await aheadCheck(page); if (c.big > worst) worstAt = { ...c.at, k, changed }; worst = Math.max(worst, c.big); samples++; }
    if (!changed && d.pen.log.length > 30) { await pick(page, 'pen', 'fueller'); await page.click('#gen-style-btn'); changed = true; }
    // the PDF as soon as everything is written, while the pen is still on its way
    // (after the pen change: the PDF is drawn with the pen chosen)
    if (!early && changed && d.phase === 'idle' && d.pen.engaged && !(await page.isDisabled('#pg-pdf'))) {
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
      early = fs.readFileSync(await dl.path());
    }
    await page.waitForTimeout(60);
  }
  await idle(page);
  const d = await dbg(page);
  L.check('pen: nothing on the canvas ahead of the pen, nothing missing behind it (also across a pen change)', samples >= 2 && worst === 0 && changed, JSON.stringify({ samples, worst, at: worstAt }));
  L.check('pen: it rests until the first pieces fix the letter size, "Sofort zeigen" while it writes', rested && sawNow && await page.isHidden('#pg-now'));
  // reading order: the log follows the document's final order, every entry once
  const pos = new Map(d.pen.order.map((e, j) => [e[5], j]));
  const seq = d.pen.log.map((e) => pos.get(e[4]));
  L.check('pen: every stroke and band written once, in reading order', seq.length === d.pen.order.length && seq.every((v, j) => v === j), JSON.stringify(seq.slice(0, 40)));
  // decorations at their place
  const rp = d.rich.pages[0], kindOf = (e) => (e[1] < 0 ? 'band' : rp.strokes[e[1]].kind);
  const ord = d.pen.order.filter((e) => e[0] === 0).map((e) => ({ kind: kindOf(e), i: e[1], box: e[1] < 0 ? rp.bands[-1 - e[1]].box : rp.strokes[e[1]].box }));
  const at = (test) => ord.findIndex(test), wordAt = (w) => at((e) => e.kind === 'word' && e.i >= w.strokes[0] && e.i < w.strokes[1]);
  const W = (t) => d.words.find((w) => w.page === 0 && w.text === t);
  const firstBullet = at((e) => e.kind === 'bullet'), firstCheck = at((e) => e.kind === 'check'), tick = at((e) => e.kind === 'tick'), band = at((e) => e.kind === 'band');
  const frame = at((e) => e.kind === 'frame'), grid = at((e) => e.kind === 'grid'), rule = at((e) => e.kind === 'rule');
  const title = W('Zellatmung'), date = W('26.11.2026'), under = ord.map((e, j) => [e, j]).filter(([e]) => e.kind === 'underline' && e.box[1] < title.baseline + 3);
  const boxed = d.words.filter((w) => w.page === 0 && w.frame != null), cells = d.words.filter((w) => w.page === 0 && d.rich.blocks[w.block].type === 'table');
  const facts = {
    date: wordAt(date) < wordAt(title),
    title: under.length >= 2 && under.every(([, j]) => j > wordAt(title) && j < wordAt(W('Die'))),
    bullet: firstBullet >= 0 && firstBullet + 1 === wordAt(W('Glukose')),
    check: firstCheck >= 0 && ord[firstCheck + 1].kind === 'check' && tick === firstCheck + 2 && wordAt(W('Text')) === tick + 1,
    band: band === wordAt(W('Mitochondrien')) + 1,
    frame: frame > Math.max(...boxed.map(wordAt)) && ord.slice(frame, frame + 4).every((e) => e.kind === 'frame'),
    grid: grid >= 0 && ord.slice(grid, grid + 8).every((e) => e.kind === 'grid') && Math.min(...cells.map(wordAt)) === grid + 8,
    rule: rule > Math.max(...cells.map(wordAt)) || rule < Math.min(...cells.map(wordAt)),
  };
  L.check('pen: decorations come where a hand draws them (date, title lines, bullet, box and tick, marker, frame, grid before its cells)', Object.values(facts).every(Boolean), JSON.stringify(facts));
  const c = await canvasData(page, 0);
  L.check('pen: the finished page is the page drawn whole, pixel for pixel', c.diff === 0 && c.big === 0, JSON.stringify(c));
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
  const late = fs.readFileSync(await dl.path());
  L.check('pen: the PDF can be saved once all is written, the pen still on its way; the same bytes', !!early && early.equals(late), String(early && early.length));

  // "Sofort zeigen": the rest at once, for this run
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  await L.until(async () => (await dbg(page)).pen.log.length > 0, 120000, 50);
  await page.click('#pg-now');
  const s1 = await dbg(page);
  await idle(page);
  const s2 = await dbg(page), c2 = await canvasData(page, 0);
  L.check('"Sofort zeigen": the pen stops, the page is complete as without it', !s1.pen.engaged && s2.pen.log.length === s1.pen.log.length && c2.big === 0 && s2.placed === s2.total, JSON.stringify([s1.pen.log.length, s2.pen.log.length, c2]));

  // a tap on a word while the pen writes: its piece is written again, by the pen
  await page.fill('#pg-text', LONG.split('\n').slice(0, 16).join('\n'));
  await page.click('#pg-write');
  // of the new run: until it has begun, the document and the pen's log are still those of the text before
  await L.until(async () => { const x = await dbg(page); return x.total === 16 && x.done >= 2 && x.words.some((w) => w.piece === 0) && x.pen.log.some((e) => e[2] >= 1); }, 120000, 50);
  const t0 = (await dbg(page)).words.find((w) => w.piece === 0);
  // the view follows the pen: the word may have left it (scrolled back to, as a user would)
  const vh = page.viewportSize().height;
  for (let k = 0; k < 8 && !(await page.isVisible('#pg-redo')); k++) {
    const pt = await wordPoint(page, t0);
    if (pt.y < 80 || pt.y > vh - 120) { await page.mouse.move(pt.x, vh / 2); await page.mouse.wheel(0, pt.y - vh / 3); await page.waitForTimeout(300); continue; }
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(200);
  }
  await page.click('#pg-redo');
  await idle(page);
  const r1 = await dbg(page), c3 = await canvasData(page, 0);
  const again = r1.pen.log.findIndex((e, j) => e[2] === 0 && r1.pen.log.slice(0, j).some((x) => x[2] >= 1));
  L.check('tap-rewrite while the pen writes: the piece is written anew by the pen, the page right', r1.versions[0] === 1 && again > 0 && c3.big === 0 && r1.placed === r1.total, JSON.stringify([r1.versions[0], again, c3]));
  L.check('pen: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// Underline and highlighter runs across pieces, lists, a box, a line in parts, a table.
const RUNS = `# Markierungen
Hier ist ==ein langer markierter Satz über zwei Stücke== und mehr.
- erster Punkt mit __Linie bis in den nächsten Teil__
- [x] erledigt
1. eins
2. zwei
Licht -> Zucker
> Merke: ein Kasten
Links {rechts} rechts

| A | B |
|---|---|
| eins | zwei |`;
// One engine whose results come at least `gap` ms apart; the n-th result (n in `hold`: the
// text after a bullet, a check box, an arrow) waits until the test calls __release(), once
// the pen stands right after the mark.
const SLOW_ENGINE = (gap, hold = []) => `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
{ const W = window.Worker; let last = 0, n = 0;
  window.__held = null;
  window.__release = () => { const f = window.__held; window.__held = null; if (f) f(); };
  window.Worker = class extends W {
    set onmessage(f) { if (!/engine/.test(this.__url)) { super.onmessage = f; return; }
      super.onmessage = (e) => {
        if (!e.data || e.data.type !== 'done') { f(e); return; }
        const at = Math.max(performance.now(), last + ${gap}); last = at;
        const go = () => setTimeout(() => f(e), at - performance.now());
        if (${JSON.stringify(hold)}.includes(n++)) window.__held = () => { last = performance.now(); f(e); }; else go();
      }; }
    constructor(u, o) { super(u, o); this.__url = String(u); }
  }; }`;

/** Pieces arriving slowly, one engine: the pen starts with the first pieces, and no stroke it
 *  wrote is written twice, vanishes or moves while later pieces change the layout. */
async function penSlow(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: `${FIXED_DAY}\n${SLOW_ENGINE(250, [5, 8, 12])}`, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', RUNS);
  await writeSeeded(page);
  let worst = 0, samples = 0, firstInk = null, total = 0, held = null, lastLog = -1, rests = 0;
  for (let k = 0; k < 3000; k++) {
    const d = await dbg(page);
    total = d.total;
    if (d.phase === 'idle' && !d.pen.engaged && k > 2) break;
    if (firstInk === null && d.pen.log.length) firstInk = d.done;
    if (k % 5 === 0 && d.pen.log.length) { worst = Math.max(worst, (await aheadCheck(page)).big); samples++; }
    // a held piece comes once the pen rests where it stands (or after 20 s, should it not)
    if (await page.evaluate(() => !!window.__held)) {
      if (held === null) held = Date.now();
      if ((d.pen.cur === null && d.pen.log.length === lastLog) || Date.now() - held > 20000) { rests++; await page.evaluate(() => window.__release()); held = null; }
    }
    lastLog = d.pen.log.length;
    await page.waitForTimeout(120);
  }
  await idle(page);
  const d = await dbg(page);
  L.check('slow pieces: one engine, the pen starts after the first few pieces', d.workers === 1 && firstInk !== null && firstInk <= 6 && total > 12 && rests === 3, JSON.stringify({ workers: d.workers, firstInk, total, rests }));
  const pos = new Map(d.pen.order.map((e, j) => [e[5], j]));
  const seq = d.pen.log.map((e) => pos.get(e[4]));
  L.check('slow pieces: every stroke and band written once, in reading order', seq.length === d.pen.order.length && seq.every((v, j) => v === j), JSON.stringify(seq.filter((v, j) => v !== j).slice(0, 12)));
  L.check('slow pieces: nothing ahead of the pen, nothing gone behind it', samples >= 5 && worst === 0, JSON.stringify({ samples, worst }));
  const c = await canvasData(page, 0);
  L.check('slow pieces: the finished page is the page drawn whole', c.diff === 0 && c.big === 0, JSON.stringify(c));
  L.check('slow pieces: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** "Schreiben zeigen" off: as before; the system asking for less motion: off until switched on. */
async function penSwitch(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf });
  await ready(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('.gen-modes [data-mode="seite"]');
  await page.waitForTimeout(100);
  L.check('reduced motion: "Schreiben zeigen" is off', !(await page.isChecked('#pg-animate')));
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  let shownEarly = false;
  await L.until(async () => { const d = await dbg(page); if (d.phase === 'writing' && d.placed > 0) shownEarly = true; return d.phase === 'idle'; }, 120000, 50);
  const d = await dbg(page);
  L.check('switch off: no pen, each piece shown as it comes, as before', !d.pen.used && !d.pen.engaged && d.pen.log.length === 0 && shownEarly && await page.isHidden('#pg-now'));
  await setAnimate(page, true);
  await page.waitForTimeout(800);       // the settings are stored a moment after a change
  await page.reload();
  await page.waitForFunction(() => window.__hwReady);
  await ready(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForTimeout(100);
  L.check('reduced motion, switched on by hand: stored, on after a reload', await page.isChecked('#pg-animate'));
  await page.click('#pg-write');
  await idle(page);
  L.check('switched on: the pen writes', (await dbg(page)).pen.used && (await dbg(page)).pen.log.length > 0);
  L.check('switch: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** Aktualisieren: only the pieces that changed are written; the result is the document
 *  written anew from the same inks; cancelling leaves the document before it. */
async function update(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  L.check('button: "Schreiben" without a document', (await page.textContent('#pg-write')).trim() === 'Schreiben');
  await page.fill('#pg-text', PEN_DOC);
  await writeSeeded(page);
  await idle(page);
  const d0 = await dbg(page);
  L.check('button: "Schreiben" while the text is as written', (await page.textContent('#pg-write')).trim() === 'Schreiben');
  // a paragraph at the top and one line changed
  const edited = `Neu oben steht das hier\n\n${PEN_DOC.replace('Das ist [wichtig]{rot} fuer uns.', 'Das ist [wichtig]{rot} fuer alle.')}`;
  await page.fill('#pg-text', edited);
  L.check('button: "Aktualisieren" once the text changed', (await page.textContent('#pg-write')).trim() === 'Aktualisieren');
  // what the new plan holds as before (text and place among equal texts), counted here
  await page.click('#pg-write');
  await L.until(async () => (await dbg(page)).total > 0 && (await dbg(page)).pieces.length > 0, 10000, 50);
  await idle(page);
  const d1 = await dbg(page);
  const left = new Map();
  for (const t of d0.pieces) left.set(t, (left.get(t) || 0) + 1);
  let fresh = 0;
  for (const t of d1.pieces) { if (left.get(t)) left.set(t, left.get(t) - 1); else fresh++; }
  L.check('update: only the new pieces are given to the engines', d1.pen.asked === fresh && fresh >= 2 && fresh <= 6 && d1.pen.kept === d1.total - fresh, JSON.stringify({ asked: d1.pen.asked, fresh, kept: d1.pen.kept, total: d1.total }));
  const inkOf = (d) => { const m = new Map(); d.pieces.forEach((t, i) => { if (!m.has(t)) m.set(t, []); m.get(t).push(JSON.stringify(d.ink[i])); }); return m; };
  const a = inkOf(d0), b = inkOf(d1);
  L.check('update: the kept pieces keep their ink', d0.pieces.every((t) => !b.has(t) || JSON.stringify(a.get(t)) === JSON.stringify(b.get(t).slice(0, a.get(t).length))) && d1.seed === d0.seed);
  const sc = await page.evaluate(() => window.__hw.generate.pageDebug().scratch());
  L.check('update: the document equals one laid out anew from the same inks', sc && sc.same, JSON.stringify(sc));
  L.check('update: the pen wrote only the new pieces', d1.pen.log.length > 0 && d1.pen.log.every((e) => d1.pen.order.some((o) => o[5] === e[4])) && new Set(d1.pen.log.map((e) => e[2])).size <= fresh + 1, JSON.stringify([...new Set(d1.pen.log.map((e) => e[2]))]));
  // every page, scrolled to (a page away from the view is brought up to date when it comes near)
  const cu = [];
  for (let k = 0; k < d1.pages; k++) {
    await page.evaluate((i) => document.querySelectorAll('#pg-pages .pg-page')[i].scrollIntoView(), k);
    await page.waitForTimeout(250);
    cu.push(await canvasData(page, k));
  }
  L.check('update: every page as drawn whole', cu.every((c) => c.big === 0 && c.diff === 0), JSON.stringify(cu));
  L.check('button: "Schreiben" again after the update', (await page.textContent('#pg-write')).trim() === 'Schreiben');
  // paused once its new document is shown: that document stays, paused, and is continued
  await page.fill('#pg-text', `${edited}\n${LONG.split('\n').slice(0, 10).join('\n')}`);
  await page.click('#pg-write');
  const stopped = await page.evaluate(() => new Promise((res) => {
    const t = setInterval(() => {
      const d = window.__hw.generate.pageDebug();
      if (d.phase !== 'writing' && d.phase !== 'starting') { clearInterval(t); res(false); } else if (d.phase === 'writing' && d.pen.showing && d.done < d.total) { clearInterval(t); document.getElementById('pg-cancel').click(); res(true); }
    }, 10);
  }));
  await L.until(async () => (await dbg(page)).phase === 'idle', 15000, 50);
  await L.until(async () => { const d = await dbg(page); return d.pen.paused && !d.pen.cur && !d.rewriting.length; }, 15000, 100);
  const d2 = await dbg(page);
  L.check('update paused: the new document stays, paused, "Fortsetzen"', stopped && d2.pen.paused && d2.seed === d1.seed && d2.total > d1.total && d2.done < d2.total && (await page.textContent('#pg-write')).trim() === 'Fortsetzen' && !/bleiben, wie sie waren/.test(await page.textContent('#pg-note')), JSON.stringify([stopped, d2.pen.paused, await page.textContent('#pg-note')]));
  await page.click('#pg-write');
  await idle(page);
  const d2b = await dbg(page), sc2 = await page.evaluate(() => window.__hw.generate.pageDebug().scratch());
  L.check('update paused and continued: complete, the same seed, as laid out anew from its inks', d2b.placed === d2b.total && d2b.seed === d1.seed && sc2 && sc2.same && d2b.pen.asked === d2.total - d2.done, JSON.stringify([d2b.placed, d2b.total, d2b.pen.asked, d2.total - d2.done, sc2]));
  // paused before anything of the update is shown: the document before comes back as it was
  await page.fill('#pg-text', `${edited}\nNoch eine ganz neue Zeile am Ende`);
  const early = await page.evaluate(() => new Promise((res) => {
    document.getElementById('pg-write').click();
    const t = setInterval(() => {
      const c = document.getElementById('pg-cancel');
      if (c.hidden) return;
      clearInterval(t); const shown = window.__hw.generate.pageDebug().pen.showing; c.click(); res(!shown);
    }, 1);
  }));
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && !d.pen.cur; }, 15000, 100);
  const d2c = await dbg(page);
  if (!early) console.log('SKIP update paused before shown: the new document was laid out before the click');
  else L.check('update paused before shown: the document before back, said so, "Aktualisieren"', JSON.stringify(d2c.ink) === JSON.stringify(d2b.ink) && d2c.total === d2b.total && /bleiben, wie sie waren/.test(await page.textContent('#pg-note')) && (await label(page)) === 'Aktualisieren', JSON.stringify([d2c.total, d2b.total, await page.textContent('#pg-note'), await label(page)]));
  // equal texts: the n-th of them keeps the ink of the n-th before (the first line deleted)
  await page.fill('#pg-text', 'ja\n\nnein\n\nja\n\nja');
  await page.click('#pg-write');
  await idle(page);
  const e0 = await dbg(page);
  await page.fill('#pg-text', 'nein\n\nja\n\nja');
  await page.click('#pg-write');
  await idle(page);
  const e1 = await dbg(page), jas = (d) => d.pieces.map((t, i) => [t, i]).filter(([t]) => t === 'ja').map(([, i]) => JSON.stringify(d.ink[i]));
  L.check('update: equal texts keep their ink in their order', e0.pieces.length === 4 && e1.pen.asked === 0 && JSON.stringify(jas(e1)) === JSON.stringify(jas(e0).slice(0, 2)), JSON.stringify([e0.pieces, e1.pieces, e1.pen.asked]));
  // the same text again: everything anew with a new seed
  L.check('button: "Schreiben" for the text as written', (await page.textContent('#pg-write')).trim() === 'Schreiben');
  await page.click('#pg-write');
  await idle(page);
  const d3 = await dbg(page);
  L.check('"Schreiben" with the text unchanged: all pieces anew, a new seed', d3.pen.asked === d3.total && d3.pen.kept === 0 && d3.seed !== e1.seed, JSON.stringify([d3.pen.asked, d3.total, d3.seed, e1.seed]));
  L.check('update: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** The view follows the pen, lets go when the writer scrolls, and takes the following up again
 *  once the line being written is back in view and the hand is off the page. */
async function followBack(browser, server) {
  const hf = await modelRepo();
  // a low window: the pen is at the lower edge of the view after a few lines, so the part needs few pieces
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: `${FIXED_DAY}\n${SLOW_ENGINE(220)}`, dsf: 1, viewport: { width: 1280, height: 560 } });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LONG);
  await writeSeeded(page);
  const top = () => page.evaluate(() => document.getElementById('pg-stage').scrollTop);
  const follows = async () => (await dbg(page)).pen.follow;
  await L.until(async () => (await dbg(page)).pen.log.length >= 3, 60000, 60);
  L.check('follow: the view follows the pen from the start', await follows());
  const box = await page.locator('#pg-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // the writer scrolls ahead of the pen: the view stays where it was put until the pen is there
  await page.mouse.wheel(0, 260);
  await page.waitForTimeout(120);
  const put = await top();
  L.check('follow: scrolling by hand lets go of the following', put > 100 && !(await follows()), JSON.stringify([put, await follows()]));
  let moved = 0, again = false;
  for (const t0 = Date.now(); Date.now() - t0 < 90000 && !again;) { again = await follows(); if (!again) moved = Math.max(moved, Math.abs((await top()) - put)); await page.waitForTimeout(60); }
  L.check('follow: the view stays put while the pen is out of it', moved < 2, String(moved));
  L.check('follow: the pen coming into view takes the view along again', again);
  // back to the top while the pen is still on the first screen: followed again at once
  await page.mouse.wheel(0, -100000);
  await page.waitForTimeout(80);
  const let2 = !(await follows());
  const back = await L.until(follows, 40000, 50).then(() => true, () => false);     // with the pen's next stroke
  L.check('follow: scrolled back to the pen, the view follows again', let2 && back, JSON.stringify([let2, back]));
  // a finger on the page holds the view, also with the pen in it; lifted, the view follows again
  const touch = (type, y, n = 1) => page.evaluate(([t, yy, c]) => {
    const st = document.getElementById('pg-stage'), r = st.getBoundingClientRect();
    const pt = new Touch({ identifier: 1, target: st, clientX: r.left + r.width / 2, clientY: r.top + yy });
    st.dispatchEvent(new TouchEvent(t, { touches: c ? [pt] : [], changedTouches: [pt], bubbles: true }));
  }, [type, y, n]);
  await touch('touchstart', 300);
  await touch('touchmove', 290);
  let held = true;
  for (let k = 0; k < 5; k++) { await page.waitForTimeout(60); await touch('touchmove', 290 - k); held = held && !(await follows()); }
  L.check('follow: a finger on the page holds the view', held);
  await touch('touchend', 280, 0);
  L.check('follow: the finger lifted, the view follows again', await L.until(follows, 40000, 50).then(() => true, () => false));
  // carried along from there, down the page (the run is not waited for: 60 slow pieces)
  const from = await top();
  let far = from;
  await L.until(async () => { far = Math.max(far, await top()); return far > from + 50; }, 150000, 150).catch(() => {});
  L.check('follow: carried along down the page', far > from + 50 && (await follows()), JSON.stringify([far, from]));
  // paused, the writer looks elsewhere; "Fortsetzen" brings the view back to the pen
  await page.click('#pg-cancel');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.pen.paused && !d.pen.cur; }, 30000, 100);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(400);
  const rest = await top();
  await page.waitForTimeout(600);
  L.check('follow: paused, the view stays where the writer put it', !(await follows()) && (await top()) === rest, JSON.stringify([rest, await top()]));
  await page.click('#pg-write');
  L.check('follow: "Fortsetzen" follows the pen again', await L.until(async () => { const d = await dbg(page); return d.phase === 'writing' && d.pen.follow; }, 15000, 50).then(() => true, () => false));
  await page.click('#pg-cancel');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.pen.paused && !d.pen.cur; }, 30000, 100);
  L.check('follow: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// ---------- Anhalten and Fortsetzen ----------

const PAUSE_TEXT = LETTER;
// a list, a box, a line in parts and a table
const PAUSE_DOC = '# Zelle\n- erster Punkt\n- zweiter Punkt\n> Merke: ein Kasten\nLinks {rechts} rechts\n\n| A | B |\n|---|---|\n| eins | zwei |';
/** Stop the run once the status counts n pieces written (0: before the first), clicked in the
 *  page in the same task the count is read; resolves with the count at the click, or -1 when
 *  the run ended first (the fast kernel can write the rest within one round). */
const stopAt = (page, n) => page.evaluate((k) => new Promise((res) => {
  let seen = false, ticks = 0;
  const t = setInterval(() => {
    const c = document.getElementById('pg-cancel'), m = /(\d+) von/.exec(document.getElementById('pg-busy-text').textContent);
    if (!c.hidden) seen = true;
    else if (seen || (++ticks % 100 === 0 && window.__hw.generate.pageDebug().phase === 'idle')) { clearInterval(t); res(-1); return; }
    if (c.hidden || !m || Number(m[1]) < k) return;
    clearInterval(t); c.click(); res(Number(m[1]));
  }, 4);
}), n);
/** Paused, and with the pen: its stroke on the way finished. */
const pausedNow = (page) => L.until(async () => { const d = await dbg(page); return d.pen.paused && !d.pen.cur && d.rewriting.length === 0; }, 30000, 100);
/** Every page canvas as it is (a copy: the worker owns them), hashed. */
const canvasHash = (page) => page.evaluate(async () => {
  await window.__hw.generate.painted();
  const out = [];
  for (const c of document.querySelectorAll('#pg-pages .pg-page canvas')) {
    if (!c.width) { out.push('-'); continue; }
    const t = Object.assign(document.createElement('canvas'), { width: c.width, height: c.height });
    t.getContext('2d').drawImage(c, 0, 0);
    out.push(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', t.getContext('2d').getImageData(0, 0, t.width, t.height).data))).map((v) => v.toString(16).padStart(2, '0')).join('').slice(0, 16));
  }
  return out.join(' ');
});
const label = async (page) => (await page.textContent('#pg-write')).trim();

/** A run paused at any moment and continued gives the document of the same run never paused:
 *  the same canvas pixels, the same PDF bytes; on continue only the missing pieces are
 *  written, and with the pen nothing appears that the pen did not write. */
async function pause(browser, server) {
  // [text, the stops of each run: [pen, name, [count to stop at, ...]]]; together: pen on and
  // off, stopped early (the plain text with the pen before its first piece), late, twice
  const cases = [['plain', PAUSE_TEXT, (n) => [[true, 'early', [0]], [false, 'late', [n - 2]]]],
    ['document', PAUSE_DOC, (n) => [[true, 'twice', [2, Math.ceil(n / 2)]], [false, 'early', [1]]]]];
  for (const [tag, text, plans] of cases) {
    const hf = await modelRepo();
    const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY, dsf: 1 });
    await ready(page);
    await page.click('.gen-modes [data-mode="seite"]');
    await page.fill('#pg-text', text);
    let on = true;
    // the result: canvases (a document without the pen drawn whole once more, as the pen
    // leaves it: its regions' edge pixels depend on when the pieces came) and the PDF
    const result = async () => {
      await idle(page);
      if (!on && text === PAUSE_DOC) { await pick(page, 'pen', 'fueller'); await pick(page, 'pen', 'fineliner'); await page.click('#gen-style-btn'); }
      const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]);
      return { canvas: await canvasHash(page), pdf: fs.readFileSync(await dl.path()), d: await dbg(page) };
    };
    await writeSeeded(page);
    const ref = await result();
    const total = ref.d.total;
    for (const [pen, when, stops] of plans(total)) {
      const name = `pause ${tag}, ${pen ? 'pen' : 'no pen'}, ${when}`;
      if (pen !== on) { await setAnimate(page, pen); on = pen; }
      await writeSeeded(page);
      const f = { asked: [], missing: [], at: [], ahead: 0 };
      for (const n of stops) {
        const word = (await page.textContent('#pg-cancel')).trim();
        const at = await stopAt(page, n);
        if (at < 0) { f.late = (f.late || 0) + 1; break; }      // done before this stop: said in the facts
        f.at.push(at);
        await pausedNow(page);
        const p = await dbg(page);
        f.missing.push(p.total - p.done);
        f.asked.push(p.pen.asked);           // asked in the stretch that just stopped
        if (n === stops[0]) {
          // nothing changes while paused, and what the pen shows is what it wrote
          const h1 = await canvasHash(page);
          await page.waitForTimeout(500);
          const h2 = await canvasHash(page), ahead = on ? await aheadCheck(page) : { big: 0 };
          L.check(`${name}: nothing on the canvas changes while paused${on ? ', nothing shown the pen did not write' : ''}`, h1 === h2 && ahead.big === 0, JSON.stringify([h1 === h2, ahead]));
          L.check(`${name}: "Anhalten" stops; then "Fortsetzen", "Neu schreiben" beside it, the status says so`, word === 'Anhalten' && (await label(page)) === 'Fortsetzen' && await page.isVisible('#pg-restart') && p.pen.stop === null
            && new RegExp(`^Angehalten · ${p.done} von ${p.total}$`).test((await page.textContent('#pg-info')).trim()), JSON.stringify([word, await label(page), await page.textContent('#pg-info')]));
        }
        await page.click('#pg-write');
        // with the pen: nothing appears on continue that the pen did not write
        if (on) for (let k = 0; k < 2; k++) { await page.waitForTimeout(250); f.ahead = Math.max(f.ahead, (await aheadCheck(page)).big); }
      }
      const out = await result();
      f.asked.push(out.d.pen.asked);
      L.check(`${name}: the same canvas pixels as never paused`, out.canvas === ref.canvas, `${out.canvas} | ${ref.canvas}`);
      L.check(`${name}: the same PDF bytes as never paused`, out.pdf.equals(ref.pdf) && out.d.seed === ref.d.seed, `${out.pdf.length} ${ref.pdf.length}`);
      // asked: the pieces given to the engines in each stretch; the one after a stop gets
      // exactly those missing at that stop
      L.check(`${name}: on continue the engines get exactly the missing pieces${on ? ', the pen writes all that appears' : ''}`, f.asked[0] === total && f.missing.length > 0 && f.missing.every((m, k) => m > 0 && f.asked[k + 1] === m) && f.ahead === 0 && (stops[0] !== 0 || (f.at[0] === 0 && f.missing[0] === total)), JSON.stringify(f));
    }
    if (tag === 'document') {
      // paused with the pen once it has written something: the words of the button after an
      // edit and a change of Lesbarkeit; a tap writes its piece again (by the pen), pen and
      // paper change without a wrong pixel, and it can still be continued
      await setAnimate(page, true); on = true;
      await writeSeeded(page);
      const at = await page.evaluate(() => new Promise((res) => {
        let seen = false;
        const t = setInterval(() => {
          const c = document.getElementById('pg-cancel');
          if (c.hidden) { if (seen) { clearInterval(t); res(-1); } return; }
          seen = true;
          const d = window.__hw.generate.pageDebug();
          if (d.pen.log.length > 0 && d.done < d.total) { clearInterval(t); c.click(); res(d.done); }
        }, 20);
      }));
      if (at >= 0) await pausedNow(page);
      await page.fill('#pg-text', `${text} Noch mehr`);
      const edited = await label(page);
      await page.fill('#pg-text', text);
      const back = await label(page);
      const setBias = (v) => page.evaluate((x) => { const b = document.getElementById('gen-bias'), was = b.value; b.value = x === null ? String(Number(was) + 0.2) : x; b.dispatchEvent(new Event('input', { bubbles: true })); return was; }, v);
      const bias = await setBias(null);
      await page.waitForTimeout(50);
      const otherBias = await label(page), twin = await page.isVisible('#pg-restart');
      await setBias(bias);
      await page.waitForTimeout(50);
      if (at >= 0) L.check('pause: "Aktualisieren" after an edit, "Schreiben" (alone) after a change of Lesbarkeit, "Fortsetzen" once both are back', edited === 'Aktualisieren' && otherBias === 'Schreiben' && !twin && back === 'Fortsetzen' && (await label(page)) === 'Fortsetzen' && await page.isVisible('#pg-restart'), JSON.stringify([edited, back, otherBias, twin, await label(page)]));
      const p0 = await dbg(page), w = at < 0 ? null : p0.words.find((x) => p0.pen.order.some((e) => e[2] === x.piece && e[4] === 1));
      // the fast kernel can write the whole text within one round: nothing to pause then
      if (!w) console.log(`SKIP pause: tap, pen and paper while paused (stopped at ${at}, nothing written by the pen yet)`);
      else {
        const pt = await wordPoint(page, w);
        await page.mouse.click(pt.x, pt.y);
        await page.waitForTimeout(200);
        await page.click('#pg-redo');
        await L.until(async () => { const d = await dbg(page); return d.versions[w.piece] === 1 && d.rewriting.length === 0; }, 30000, 100);
        await L.until(async () => { const d = await dbg(page); return d.pen.log.filter((e) => e[2] === w.piece).length > p0.pen.log.filter((e) => e[2] === w.piece).length && !d.pen.cur; }, 15000, 100);
        const p1 = await dbg(page), a1 = await aheadCheck(page);
        L.check('pause: a tap while paused writes the piece again, by the pen, and the document stays paused', p1.pen.paused && p1.done === p0.done && a1.big === 0 && (await label(page)) === 'Fortsetzen', JSON.stringify([p1.pen.paused, p1.done, p0.done, a1]));
        await pick(page, 'pen', 'fueller');
        await pick(page, 'paper', 'kariert');
        await page.click('#gen-style-btn');
        await page.waitForTimeout(400);
        const a2 = await aheadCheck(page), p2 = await dbg(page);
        L.check('pause: pen and paper changed while paused, the pages show exactly what the pen wrote', a2.big === 0 && p2.pen.paused && p2.settings.paper === 'kariert', JSON.stringify(a2));
        // a double tap on "Fortsetzen" continues (its second tap lands on "Anhalten")
        await page.dblclick('#pg-write');
        await page.waitForTimeout(100);
        const p3a = await dbg(page);
        await idle(page);
        const p3 = await dbg(page), c3 = await canvasData(page, 0);
        L.check('pause: continued (by a double tap) after that, the document is complete and drawn right', (p3a.phase === 'writing' || p3a.done === p3a.total) && p3.placed === p3.total && c3.big === 0 && c3.diff === 0 && p3.versions[w.piece] === 1, JSON.stringify([p3a.phase, c3]));
      }
      // "Neu schreiben": everything anew with a new seed (paused before the first piece)
      await writeSeeded(page);
      await stopAt(page, 0);
      await pausedNow(page);
      const before = await dbg(page);
      await page.click('#pg-restart');
      await L.until(async () => { const d = await dbg(page); return d.phase === 'writing' && d.pen.asked > 0; }, 15000, 20);
      const anew = await dbg(page);
      L.check('"Neu schreiben": everything anew with a new seed, "Anhalten" while it writes', anew.seed !== before.seed && anew.pen.kept === 0 && anew.pen.asked === anew.total && anew.pen.stop === 'Anhalten' && await page.isHidden('#pg-restart'), JSON.stringify([anew.seed, before.seed, anew.pen.asked, anew.total, anew.pen.stop]));
    }
    L.check(`pause ${tag}: no page errors`, noErrors(errors).length === 0, noErrors(errors).join(' | '));
    await ctx.close();
  }
}

async function phoneDark(browser, server) {
  for (const [tag, viewport, scheme] of [['phone', { width: 412, height: 915 }, 'light'], ['tablet-dark', { width: 800, height: 1280 }, 'dark']]) {
    const hf = await modelRepo();
    // the phone can share files (as Android Chrome can): one more tool in the row
    const init = tag === 'phone' ? 'navigator.canShare = () => true; navigator.share = async () => {};' : undefined;
    const { page, ctx, cdp, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, viewport, colorScheme: scheme, init });
    await ready(page);
    await page.click('.gen-modes [data-mode="seite"]');
    await page.fill('#pg-text', LETTER);
    await page.click('#pg-write');
    await L.until(async () => (await page.textContent('#pg-busy-text')).includes('von'), 30000, 50);
    const rowH = await page.evaluate(() => document.querySelector('#gen-work .gen-row').getBoundingClientRect().height);
    L.check(`${tag}: while writing the status and the tools stay on one row`, rowH <= 50, String(rowH));
    await idle(page);
    const d = await dbg(page);
    L.check(`${tag}: written onto a page`, d.placed === d.total && (await inked(page)) > 200);
    L.check(`${tag}: no horizontal scrolling`, await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    const s = await smallTargets(page);
    L.check(`${tag}: touch targets at least 48 px`, s.length === 0, JSON.stringify(s));
    const w = d.words[d.words.length - 1];
    const pt = await wordPoint(page, w);
    await page.evaluate(() => window.scrollTo(0, 0));
    await L.pen(cdp).touchTap(pt.x, pt.y);
    await page.waitForTimeout(250);
    L.check(`${tag}: a finger tap marks the word's piece`, (await dbg(page)).pick === w.piece && await page.isVisible('#pg-redo'), JSON.stringify([(await dbg(page)).pick, w.piece]));
    if (tag === 'phone') L.check('phone: the PDF tool is short, sharing is offered as an icon', (await page.textContent('#pg-pdf')).includes('PDF') && await page.isHidden('#pg-pdf .pg-long') && await page.isVisible('#pg-share') && await page.isEnabled('#pg-share'));
    if (scheme === 'dark') {
      const bg = await page.evaluate(() => getComputedStyle(document.getElementById('pg-pick')).backgroundColor);
      L.check('dark app theme: the "Neu schreiben" bar is dark too', /rgb\((\d+)/.test(bg) && Number(bg.match(/\d+/)[0]) < 60, bg);
    }
    L.check(`${tag}: no page errors`, noErrors(errors).length === 0, noErrors(errors).join(' | '));
    await ctx.close();
  }
}

// A text with the line breaks of a 70-character source column: written as flowing
// paragraphs, with a note; the switch under Formatierung keeps the breaks.
const WRAPPED = `Die Würde des Menschen ist unantastbar. Sie zu achten und zu
schützen ist Verpflichtung aller staatlichen Gewalt. Das Deutsche Volk
bekennt sich darum zu unverletzlichen und unveräußerlichen
Menschenrechten als Grundlage jeder menschlichen Gemeinschaft, des
Friedens und der Gerechtigkeit in der Welt.`;
async function unwrap(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: FIXED_DAY });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', WRAPPED);
  await page.waitForTimeout(400);
  await page.click('#pg-write');
  await idle(page);
  // the rows of the page: how many words stand on each line
  const rows = async () => { const d = await dbg(page); const n = new Map(); for (const w of d.words) n.set(w.line, (n.get(w.line) || 0) + 1); return [...n.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]); };
  const flowing = await rows();
  L.check('unwrap: a text with the breaks of a source column flows: no row of one or two words before the last', flowing.length >= 4 && flowing.slice(0, -1).every((n) => n > 2), JSON.stringify(flowing));
  L.check('unwrap: the note line says so', /Kopierte Zeilenumbrüche zusammengeführt\./.test(await page.textContent('#pg-note')), await page.textContent('#pg-note'));
  await page.click('#pg-format');
  await page.setChecked('#pg-unwrap', false);
  await page.click('#pg-format');
  await page.click('#pg-write');
  await idle(page);
  const kept = await rows();
  L.check('unwrap: switched off, the breaks stay as typed (short rows again) and the note is gone', kept.length > flowing.length && kept.slice(0, -1).some((n) => n <= 2) && !/zusammengeführt/.test(await page.textContent('#pg-note')), JSON.stringify(kept));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  L.check('unwrap: the switch is remembered', (await page.isChecked('#pg-unwrap')) === false);
  L.check('unwrap: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** Two fingers zoom the pages (and Ctrl + wheel, a trackpad's pinch): the point under the
 *  fingers stays put, the pages are drawn anew at the new size, a tap still picks a word, a
 *  pinch is no tap, and the zoom's button goes back to 100 %. */
async function zoom(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  await writeSeeded(page);
  await idle(page);
  const d0 = await dbg(page);
  const w = d0.words[Math.floor(d0.words.length / 2)];
  const p0 = await wordPoint(page, w);
  const width = () => page.evaluate(() => document.querySelector('#pg-pages .pg-page').getBoundingClientRect().width);
  const canvasW = () => page.evaluate(async () => { await window.__hw.generate.painted(); return document.querySelector('#pg-pages .pg-page canvas').width; });
  const w0 = await width(), c0 = await canvasW();
  L.check('zoom: 100 % at first, no button for it', d0.zoom === 1 && await page.isHidden('#pg-zoom'));
  /** Two fingers about (x, y), from `from` px apart to `to` px apart (synthetic touches). */
  const pinch = (x, y, from, to, steps = 8) => page.evaluate(async ([cx, cy, a, b, n]) => {
    const st = document.getElementById('pg-stage'), target = document.querySelector('#pg-pages .pg-page');
    const pts = (d) => [new Touch({ identifier: 1, target, clientX: cx - d / 2, clientY: cy }), new Touch({ identifier: 2, target, clientX: cx + d / 2, clientY: cy })];
    const fire = (type, touches, changed) => target.dispatchEvent(new TouchEvent(type, { touches, targetTouches: touches, changedTouches: changed, bubbles: true, cancelable: true }));
    fire('touchstart', [pts(a)[0]], [pts(a)[0]]);
    fire('touchstart', pts(a), [pts(a)[1]]);
    let prevented = 0;
    for (let k = 1; k <= n; k++) {
      const t = pts(a + ((b - a) * k) / n);
      const ev = new TouchEvent('touchmove', { touches: t, targetTouches: t, changedTouches: t, bubbles: true, cancelable: true });
      target.dispatchEvent(ev);
      if (ev.defaultPrevented) prevented++;
      await new Promise((r) => requestAnimationFrame(r));
    }
    const t = pts(b);
    fire('touchend', [t[0]], [t[1]]);
    fire('touchend', [], [t[0]]);
    return { prevented, n };
  }, [x, y, from, to, steps]);
  const pr = await pinch(p0.x, p0.y, 100, 200);
  L.check('zoom: the browser neither pans nor zooms the app while two fingers pinch', pr.prevented === pr.n, JSON.stringify(pr));
  const d1 = await dbg(page);
  const p1 = await wordPoint(page, w);
  L.check('zoom: two fingers apart zoom the pages to 200 %', Math.abs(d1.zoom - 2) < 0.01 && !d1.zooming, String(d1.zoom));
  L.check('zoom: the pages are twice as wide', Math.abs((await width()) / w0 - 2) < 0.02, String((await width()) / w0));
  L.check('zoom: the word under the fingers stays under them', Math.hypot(p1.x - p0.x, p1.y - p0.y) < 3, JSON.stringify([p0, p1]));
  const sharp = await L.until(async () => (await canvasW()) > 1.8 * c0, 5000, 50).then(() => true, () => false);
  L.check('zoom: the pages are drawn anew at the new size (sharp)', sharp, JSON.stringify([c0, await canvasW()]));
  L.check('zoom: the pages scroll sideways now', await page.evaluate(() => { const st = document.getElementById('pg-stage'); return st.scrollWidth > st.clientWidth + 100; }));
  L.check('zoom: the button shows the zoom', await page.isVisible('#pg-zoom') && (await page.textContent('#pg-zoom')).trim() === '200 %', await page.textContent('#pg-zoom'));
  L.check('zoom: a pinch picks no word', d1.pick === null);
  L.check('zoom: the drawn page equals the page drawn whole', (await canvasData(page, 0)).diff === 0);
  // a tap on the zoomed page still picks its word
  await page.waitForTimeout(400);
  const p2 = await wordPoint(page, w);
  await page.mouse.click(p2.x, p2.y);
  L.check('zoom: a tap on the zoomed page picks the word', (await dbg(page)).pick === w.piece, JSON.stringify([(await dbg(page)).pick, w.piece]));
  await page.keyboard.press('Escape');
  // fingers together zoom out, not below 50 %
  await pinch(p2.x, p2.y, 300, 20);
  L.check('zoom: fingers together zoom out, to 50 % at the least', Math.abs((await dbg(page)).zoom - 0.5) < 0.01, String((await dbg(page)).zoom));
  // Ctrl + wheel (a trackpad's pinch) zooms in about the pointer, once the wheel rests
  const box = await page.locator('#pg-pages .pg-page').first().boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.keyboard.down('Control');
  for (let k = 0; k < 4; k++) { await page.mouse.wheel(0, -50); await page.waitForTimeout(20); }
  await page.keyboard.up('Control');
  await L.until(async () => !(await dbg(page)).zooming, 3000, 50);
  const zw = (await dbg(page)).zoom;
  L.check('zoom: Ctrl + wheel zooms in', zw > 0.9, String(zw));
  // the button: back to 100 %
  await pinch(p2.x, p2.y, 100, 250);
  await page.click('#pg-zoom');
  const d3 = await dbg(page);
  L.check('zoom: the button goes back to 100 %', d3.zoom === 1 && await page.isHidden('#pg-zoom') && Math.abs((await width()) - w0) < 1, JSON.stringify([d3.zoom, await width(), w0]));
  L.check('zoom: at 100 % nothing scrolls sideways', await page.evaluate(() => { const st = document.getElementById('pg-stage'); return st.scrollWidth <= st.clientWidth + 1; }));
  // a trackpad's slow pinch (many small Ctrl + wheel steps) leaves 100 %; one mouse notch zooms about 20 %
  const wheel = (dy, n) => page.evaluate(async ([d, k]) => {
    const t = document.querySelector('#pg-pages .pg-page'), r = t.getBoundingClientRect();
    for (let i = 0; i < k; i++) { t.dispatchEvent(new WheelEvent('wheel', { deltaY: d, ctrlKey: true, clientX: r.left + 100, clientY: r.top + 100, bubbles: true, cancelable: true })); await new Promise((f) => requestAnimationFrame(f)); }
  }, [dy, n]);
  const rested = () => L.until(async () => !(await dbg(page)).zooming, 3000, 50);
  await wheel(-3, 30); await rested();
  const slow = (await dbg(page)).zoom;
  L.check('zoom: a slow trackpad pinch (small Ctrl + wheel steps) zooms', slow > 2.2 && slow < 2.7, String(slow));
  await page.click('#pg-zoom');
  await wheel(100, 1); await rested();
  const notch = (await dbg(page)).zoom;
  L.check('zoom: one mouse notch zooms out about 20 %', notch > 0.78 && notch < 0.86, String(notch));
  await page.click('#pg-zoom');
  // Safari's own pinch (gesture events) zooms the pages, never the app
  const safari = await page.evaluate(async () => {
    const t = document.querySelector('#pg-pages .pg-page'), r = t.getBoundingClientRect();
    const fire = (type, scale) => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.assign(e, { scale, clientX: r.left + 150, clientY: r.top + 150 }); t.dispatchEvent(e); return e.defaultPrevented; };
    const p = [fire('gesturestart', 1)];
    for (let k = 1; k <= 6; k++) { p.push(fire('gesturechange', 1 + k * 0.25)); await new Promise((f) => requestAnimationFrame(f)); }
    p.push(fire('gestureend', 2.5));
    return p.every(Boolean);
  });
  const sz = (await dbg(page)).zoom;
  L.check('zoom: Safari\'s pinch zooms the pages and not the app', safari && Math.abs(sz - 2.5) < 0.01, JSON.stringify([safari, sz]));
  await page.click('#pg-zoom');
  L.check('zoom: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// ---------- the run: a piece that fails twice, an error on the way, the wake lock, a text of hours ----------

/** Engines whose first n writes of a piece matching re fail (the engine answers with an error, as for a
 *  piece it cannot write; the worker lives); every write of that piece is listed with its seed. */
const FAILING_PIECE = (re, n) => `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 });
{ const W = window.Worker;
  window.__failLeft = ${n}; window.__writes = [];
  window.Worker = class extends W {
    constructor(u, o) { super(u, o); this.__url = String(u); }
    postMessage(m, ...r) {
      if (/engine/.test(this.__url) && m && m.type === 'write' && ${re}.test(m.text)) {
        window.__writes.push(m.seed);
        if (window.__failLeft > 0) { window.__failLeft--; setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'error', id: m.id, message: 'simulated failure' } }), 30); return; }
      }
      return super.postMessage(m, ...r);
    }
  };
}`;
/** Every text the note line shows, in turn. */
const NOTE_LOG = `window.__notes = [];
addEventListener('DOMContentLoaded', () => { const n = document.getElementById('pg-note');
  new MutationObserver(() => { if (!n.hidden && n.textContent && window.__notes[window.__notes.length - 1] !== n.textContent) window.__notes.push(n.textContent); })
    .observe(n, { childList: true, characterData: true, subtree: true, attributes: true }); });`;
/** A wake lock that counts (navigator.wakeLock), and document.visibilityState to be set (window.__vis). */
const WAKE_LOCK = `{ const wake = window.__wake = { asked: 0, list: [], held: () => wake.list.filter((s) => !s.released).length };
  window.__vis = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__vis !== 'visible' });
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: async (type) => {
    wake.asked++;
    const s = { type, released: false, release: async () => { s.released = true; }, addEventListener() {}, removeEventListener() {} };
    wake.list.push(s);
    return s;
  } } }); }`;
const NO_WAKE_LOCK = `Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: undefined });`;
const simulated = (errors) => noErrors(errors).filter((e) => !/simulated/.test(e));
const halted = (page) => L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && !d.rewriting.length && (d.pen.paused || !d.pen.engaged) && !d.pen.cur; }, 60000, 100);

/** A piece that fails twice goes back once into the queue with its seed: the note says so at once, the
 *  pen goes on once it comes, and the pages are those of a run where nothing failed.  Failing again, the
 *  run pauses, and "Fortsetzen" writes it.  No wake lock in this browser: all the same. */
async function retryOnce(browser, server) {
  const hf = await modelRepo();
  const init = `${FIXED_DAY}\n${FAILING_PIECE('/Blumen/', 2)}\n${NOTE_LOG}\n${NO_WAKE_LOCK}`;
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  await writeSeeded(page);
  await idle(page);
  const d = await dbg(page);
  const writes = await page.evaluate(() => window.__writes);
  const notes = await page.evaluate(() => window.__notes);
  const failing = d.pieces.findIndex((t) => /Blumen/.test(t));
  const penned = new Set(d.pen.log.map((e) => e[2]));
  L.check('a piece fails twice: put back once, with its seed, and written', failing >= 0 && writes.length >= 3 && writes[0] === writes[1] && writes[1] === writes[2], JSON.stringify(writes));
  L.check('a piece fails twice: the note says so at once, and goes once it is written', notes.some((t) => /nicht geklappt.*gleich noch einmal/.test(t)) && (await page.isHidden('#pg-note')), JSON.stringify(notes));
  L.check('a piece fails twice: the whole text is written, the pen went on past it', d.placed === d.total && d.done === d.total && !d.pen.paused && !d.pen.engaged && [...Array(d.total).keys()].every((i) => penned.has(i)), JSON.stringify({ placed: d.placed, done: d.done, total: d.total, failing, penned: [...penned] }));
  L.check('a piece fails twice: Diagnose says so', /ein Stück ging zweimal nicht/.test(await page.evaluate(() => window.__hw.diag())));
  const c1 = await canvasData(page, 0);

  // the same text with the same seed, nothing failing: the same ink and pixels
  await page.evaluate(() => { window.__failLeft = 0; window.__writes = []; });
  await writeSeeded(page);
  await idle(page);
  const d2 = await dbg(page);
  const c2 = await canvasData(page, 0);
  L.check('a piece fails twice: the pages are those of a run where nothing failed', d2.seed === d.seed && JSON.stringify(d2.ink) === JSON.stringify(d.ink) && JSON.stringify(d2.words) === JSON.stringify(d.words) && c1.hash === c2.hash && c2.diff === 0, JSON.stringify([d.seed, d2.seed, c1.hash.slice(0, 8), c2.hash.slice(0, 8)]));

  // failing once put back too: paused (the message as before), and "Fortsetzen" writes it
  await page.evaluate(() => { window.__failLeft = 4; window.__writes = []; window.__notes = []; });
  await writeSeeded(page);
  await halted(page);
  const d3 = await dbg(page);
  const writes3 = await page.evaluate(() => window.__writes);
  L.check('it fails once put back too: the run pauses, the message as before', writes3.length === 4 && d3.pen.paused && d3.done < d3.total && !d3.ink[failing] && /Beim Schreiben ist etwas schiefgegangen/.test(await page.textContent('#pg-note')) && (await page.textContent('#pg-write')).trim() === 'Fortsetzen', JSON.stringify({ writes: writes3.length, done: d3.done, total: d3.total, note: await page.textContent('#pg-note') }));
  await page.click('#pg-write');
  await idle(page);
  const d4 = await dbg(page);
  L.check('... and "Fortsetzen" writes it: the same pages', d4.placed === d4.total && JSON.stringify(d4.ink) === JSON.stringify(d.ink) && (await page.isHidden('#pg-note')), JSON.stringify({ placed: d4.placed, total: d4.total }));
  L.check('retry: no page errors', simulated(errors).length === 0, simulated(errors).join(' | '));
  await ctx.close();
}

/** Engines whose every write is held back ms (a slow device) and listed by its text; the first n writes
 *  of a piece matching re fail (the worker lives). */
const SLOW_FAILING = (re, n, ms) => `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 });
{ const W = window.Worker;
  window.__failLeft = ${n}; window.__order = [];
  window.Worker = class extends W {
    constructor(u, o) { super(u, o); this.__url = String(u); }
    postMessage(m, ...r) {
      if (/engine/.test(this.__url) && m && m.type === 'write') {
        window.__order.push(m.text);
        if (${re}.test(m.text) && window.__failLeft > 0) { window.__failLeft--; setTimeout(() => this.onmessage && this.onmessage({ data: { type: 'error', id: m.id, message: 'simulated failure' } }), 30); return; }
        setTimeout(() => super.postMessage(m, ...r), ${ms});
        return;
      }
      return super.postMessage(m, ...r);
    }
  };
}`;

/** A text of many pieces written slowly (three engines): a piece near its start that fails twice is
 *  written again a few pieces on, not at the end of the queue, so the pages go on past it while the
 *  rest is still being written (at the end of a long text they stood at it for hours while the count
 *  went on).  Failing again, the run pauses at once, not once every other piece is written, and
 *  "Fortsetzen" writes the same pages. */
async function retrySoon(browser, server) {
  const hf = await modelRepo();
  const init = `${SLOW_FAILING('/^Birke$/', 2, 250)}\n${NOTE_LOG}\n${NO_WAKE_LOCK}`;
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await setAnimate(page, false);
  await page.fill('#pg-text', WORDS);
  // what the pages hold while it is written: [pieces written, pieces on the pages]
  const watch = () => page.evaluate(() => {
    window.__seen = [];
    const id = setInterval(() => {
      const d = window.__hw.generate.pageDebug();
      window.__seen.push([d.done, d.placed, d.total]);
      if (d.phase === 'idle' && window.__seen.length > 20) clearInterval(id);
    }, 40);
  });
  await watch();
  await writeSeeded(page);
  await idle(page);
  const d = await dbg(page);
  const order = await page.evaluate(() => window.__order);
  const seen = await page.evaluate(() => window.__seen);
  const notes = await page.evaluate(() => window.__notes);
  const failing = d.pieces.indexOf('Birke');
  const tries = order.map((t, k) => (t === 'Birke' ? k : -1)).filter((k) => k >= 0);
  const before = tries.length === 3 ? order.slice(0, tries[2]).filter((t) => t !== 'Birke').length : -1;
  L.check('a piece fails twice: written again a few pieces on, not at the end of the queue', failing === 1 && d.total >= 25 && tries.length === 3 && before >= 0 && before <= 16, JSON.stringify({ failing, total: d.total, tries, before }));
  const past = seen.filter(([done, placed, total]) => placed > failing + 1 && done <= total - 4);
  L.check('a piece fails twice: the pages go on past it while the rest is written', past.length > 0, JSON.stringify(seen.filter((x, k) => k % 5 === 0)));
  L.check('a piece fails twice: the note says it comes again soon, and goes', notes.some((t) => /nicht geklappt.*gleich noch einmal/.test(t)) && (await page.isHidden('#pg-note')), JSON.stringify(notes));
  L.check('a piece fails twice: the whole text written', d.placed === d.total && d.done === d.total && d.ink.every(Boolean), JSON.stringify({ placed: d.placed, done: d.done, total: d.total }));

  // failing once put back too: paused at once, with most of the text still to write; "Fortsetzen" writes it
  await page.evaluate(() => { window.__failLeft = 4; window.__order = []; window.__notes = []; });
  await writeSeeded(page);
  await halted(page);
  const d3 = await dbg(page);
  const tries3 = (await page.evaluate(() => window.__order)).filter((t) => t === 'Birke').length;
  L.check('it fails once put back too: the run pauses at once, the message as before', tries3 === 4 && d3.seed === d.seed && d3.pen.paused && d3.done <= d3.total / 2 && !d3.ink[failing] && /Beim Schreiben ist etwas schiefgegangen/.test(await page.textContent('#pg-note')) && (await page.textContent('#pg-write')).trim() === 'Fortsetzen', JSON.stringify({ tries: tries3, done: d3.done, total: d3.total, note: await page.textContent('#pg-note') }));
  L.check('... Diagnose says so', /ein Stück ging auch beim neuen Versuch nicht/.test(await page.evaluate(() => window.__hw.diag())));
  await page.click('#pg-write');
  await idle(page);
  const d4 = await dbg(page);
  L.check('... and "Fortsetzen" writes it: the pages of the run before', d4.placed === d4.total && JSON.stringify(d4.ink) === JSON.stringify(d.ink) && JSON.stringify(d4.words) === JSON.stringify(d.words) && (await page.isHidden('#pg-note')), JSON.stringify({ placed: d4.placed, total: d4.total }));
  L.check('retry soon: no page errors', simulated(errors).length === 0, simulated(errors).join(' | '));
  await ctx.close();
}

/** Something that throws on the way to writing (a text the plan cannot take, a worker that would not
 *  take the plan) is said in the note and in Diagnose; "Schreiben" works again, the wake lock goes. */
async function stopError(browser, server) {
  const hf = await modelRepo();
  const init = `${WAKE_LOCK}
{ const mm = window.matchMedia.bind(window); window.__throwAt = null;
  window.matchMedia = (q) => { if (q === window.__throwAt) throw new Error('simulated: no media'); return mm(q); };
  const W = window.Worker; window.__throwStart = false;
  window.Worker = class extends W {
    postMessage(m, ...r) { if (window.__throwStart && m && m.op === 'start') throw new Error('simulated: plan not taken'); return super.postMessage(m, ...r); }
  };
}`;
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  const failedNote = () => L.until(async () => /etwas schiefgegangen/.test(await page.textContent('#pg-note')), 30000, 50).then(() => true, () => false);
  const button = async () => (await page.isVisible('#pg-write')) && !(await page.isDisabled('#pg-write')) && (await page.isHidden('#pg-cancel')) ? (await page.textContent('#pg-write')).trim() : null;

  // before anything changed (after the parse and the plan)
  await page.evaluate(() => { window.__throwAt = '(pointer: coarse)'; });
  await page.click('#pg-write');
  const a = await failedNote();
  await page.evaluate(() => { window.__throwAt = null; });
  L.check('an error before writing begins: a note, idle, "Schreiben" works', a && (await dbg(page)).phase === 'idle' && (await button()) === 'Schreiben', await page.textContent('#pg-note'));
  L.check('an error before writing begins: Diagnose has it', /Schreiben \(Seite\): Error: simulated: no media/.test(await page.evaluate(() => window.__hw.diag())));

  // once writing began (the layout worker does not take the plan)
  await page.evaluate(() => { window.__throwStart = true; window.__wake.asked = 0; });
  await page.click('#pg-write');
  const b = await failedNote();
  await page.evaluate(() => { window.__throwStart = false; });
  await page.waitForTimeout(300);
  const wb = await page.evaluate(() => ({ asked: window.__wake.asked, held: window.__wake.held() }));
  L.check('an error once writing began: idle, nothing running, the wake lock let go', b && (await dbg(page)).phase === 'idle' && (await button()) === 'Schreiben' && wb.asked === 1 && wb.held === 0, JSON.stringify(wb));

  // and then written as ever, the screen kept on while it is
  await page.click('#pg-write');
  const held = await L.until(async () => (await dbg(page)).phase === 'writing' && (await page.evaluate(() => window.__wake.held())) === 1, 30000, 20).then(() => true, () => false);
  await idle(page);
  const d = await dbg(page);
  const wc = await page.evaluate(() => ({ asked: window.__wake.asked, held: window.__wake.held() }));
  L.check('afterwards the text is written as ever', d.placed === d.total && d.total >= 4 && (await page.isHidden('#pg-note')), JSON.stringify({ placed: d.placed, total: d.total, note: await page.textContent('#pg-note') }));
  L.check('wake lock: held while writing, let go once written', held && wc.asked === 2 && wc.held === 0, JSON.stringify(wc));
  L.check('errors on the way: no other page errors', simulated(errors).length === 0, simulated(errors).join(' | '));
  await ctx.close();
}

/** A text of 400 000 characters, ten times what the field took (about 22 000 pieces; one engine, each
 *  piece held back 1.5 s, so the run would take most of a day): writing starts, the time left is said
 *  in hours, the screen is kept on (asked for again when the page is shown again), and "Anhalten"
 *  pauses it at once with the count of what is written. */
const TEXT_400K = (() => {
  const words = 'Am Morgen gingen wir durch den stillen Wald hinunter zum See und sahen die ersten Boote auf dem Wasser treiben'.split(' ');
  let s = '', k = 0;
  while (s.length < 400000) { const line = []; for (let j = 0; j < 11; j++) line.push(words[(k++ * 7) % words.length]); s += `${line.join(' ')}${k % 88 === 0 ? '.\n\n' : '.\n'}`; }
  return s.slice(0, 400000);
})();
async function longRun(browser, server) {
  const hf = await modelRepo();
  const init = `${WAKE_LOCK}
Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
{ const W = window.Worker;
  window.Worker = class extends W {
    constructor(u, o) { super(u, o); this.__url = String(u); }
    postMessage(m, ...r) { if (/engine/.test(this.__url) && m && m.type === 'write') { setTimeout(() => super.postMessage(m, ...r), 1500); return; } return super.postMessage(m, ...r); }
  };
}`;
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.evaluate((t) => { const e = document.getElementById('pg-text'); e.value = t; e.dispatchEvent(new Event('input')); }, TEXT_400K);
  const t0 = Date.now();
  await page.click('#pg-write');
  await page.waitForSelector('#pg-cancel:not([hidden])', { timeout: 120000 });
  const startS = (Date.now() - t0) / 1000;
  let status = '';
  const hours = await L.until(async () => { status = await page.textContent('#pg-busy-text'); return /· noch etwa (eineinhalb|zwei|\d+) Stunden$/.test(status); }, 120000, 250).then(() => true, () => false);
  const short = await page.evaluate(() => [...document.querySelectorAll('#pg-busy-text span')].filter((e) => !e.classList.contains('pg-long')).map((e) => e.textContent).join(''));
  L.check(`400 000 characters: writing starts (${startS.toFixed(1)} s) and the time left is in hours`, hours && startS < 120, status);
  L.check('400 000 characters: on a phone the time left without "etwa"', /^\d+ von \d+ · noch (eineinhalb|zwei|\d+) Stunden$/.test(short), short);

  // the screen kept on; hidden, the browser lets the lock go, and shown again it is asked for again
  const w1 = await page.evaluate(() => ({ asked: window.__wake.asked, held: window.__wake.held() }));
  await page.evaluate(() => {
    window.__vis = 'hidden';
    for (const s of window.__wake.list) s.released = true;
    document.dispatchEvent(new Event('visibilitychange'));
    window.__vis = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(300);
  const w2 = await page.evaluate(() => ({ asked: window.__wake.asked, held: window.__wake.held() }));
  L.check('wake lock: held while writing, asked for again once the page is shown again', w1.asked === 1 && w1.held === 1 && w2.asked === 2 && w2.held === 1, JSON.stringify([w1, w2]));

  // "Anhalten": paused at once, the lock let go, the count is what is written
  const t1 = Date.now();
  await page.click('#pg-cancel');
  const stopped = await L.until(async () => /^Angehalten · \d+ von \d+$/.test(await page.textContent('#pg-info')), 60000, 100).then(() => true, () => false);
  const stopS = (Date.now() - t1) / 1000;
  const w3 = await page.evaluate(() => ({ asked: window.__wake.asked, held: window.__wake.held() }));
  L.check(`400 000 characters: "Anhalten" pauses (${stopS.toFixed(1)} s), the wake lock let go`, stopped && stopS < 60 && w3.held === 0, `${await page.textContent('#pg-info')} ${JSON.stringify(w3)}`);
  const d = await dbg(page);
  L.check('400 000 characters: the count is the pieces written', d.total > 20000 && d.done > 0 && d.done === d.ink.filter(Boolean).length && (await page.textContent('#pg-info')) === `Angehalten · ${d.done} von ${d.total}`, JSON.stringify({ done: d.done, total: d.total }));
  L.check('400 000 characters: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** The round arrow back to the pen: there while the writer has scrolled the pen out of view,
 *  pointing to it; a tap brings the view to the pen and it follows again; gone when paused. */
async function liveArrow(browser, server) {
  const hf = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: `${FIXED_DAY}\n${SLOW_ENGINE(220)}`, dsf: 1, viewport: { width: 1280, height: 560 } });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LONG);
  await writeSeeded(page);
  const top = () => page.evaluate(() => document.getElementById('pg-stage').scrollTop);
  const penInView = () => page.evaluate(() => {
    const d = window.__hw.generate.pageDebug(), st = document.getElementById('pg-stage');
    const cur = d.pen.cur; if (!cur) return null;
    const f = document.querySelectorAll('#pg-pages .pg-page')[cur[0]].getBoundingClientRect(), s = st.getBoundingClientRect();
    return f.bottom > s.top && f.top < s.bottom;
  });
  await L.until(async () => (await dbg(page)).pen.log.length >= 3, 60000, 60);
  L.check('arrow: hidden while the view follows the pen', (await dbg(page)).pen.follow && await page.isHidden('#pg-live'));
  // a pinch (here Safari's) while the view follows: the hand leads, the view lets go of the pen
  await page.evaluate(() => {
    const t = document.querySelector('#pg-pages .pg-page'), r = t.getBoundingClientRect();
    const fire = (type, scale) => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.assign(e, { scale, clientX: r.left + 100, clientY: r.top + 100 }); t.dispatchEvent(e); };
    fire('gesturestart', 1); fire('gesturechange', 1.5);
  });
  L.check('arrow: a pinch lets go of the pen', !(await dbg(page)).pen.follow);
  await page.evaluate(() => { const e = new Event('gestureend', { bubbles: true, cancelable: true }); Object.assign(e, { scale: 1.5, clientX: 300, clientY: 300 }); document.querySelector('#pg-pages .pg-page').dispatchEvent(e); });
  await page.click('#pg-zoom');
  await page.click('#pg-live').catch(() => {});
  await L.until(async () => (await dbg(page)).pen.follow, 5000, 50).catch(() => {});
  const box = await page.locator('#pg-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // scrolled far ahead of the pen: the arrow points up to it
  await page.mouse.wheel(0, 1600);
  const shown = await L.until(() => page.isVisible('#pg-live'), 3000, 50).then(() => true, () => false);
  const dir = await page.getAttribute('#pg-live', 'data-dir');
  L.check('arrow: scrolled away from the pen, the arrow is there and points up to it', shown && dir === 'up' && !(await dbg(page)).pen.follow, JSON.stringify([shown, dir]));
  const bb = await page.locator('#pg-live').boundingBox();
  L.check('arrow: in the middle of the pages, at the lower edge, a 48 px target', bb && Math.abs(bb.x + bb.width / 2 - (box.x + box.width / 2)) < 20 && bb.y + bb.height <= box.y + box.height && bb.y + bb.height > box.y + box.height - 80 && bb.width >= 48 && bb.height >= 48, JSON.stringify([bb, box]));
  const put = await top();
  await page.click('#pg-live');
  const back = await L.until(async () => (await dbg(page)).pen.follow && (await top()) < put - 20, 5000, 50).then(() => true, () => false);
  L.check('arrow: a tap brings the view back to the pen and it follows again', back && await page.isHidden('#pg-live'), JSON.stringify([put, await top()]));
  await L.until(async () => (await penInView()) === true, 5000, 50).catch(() => {});
  L.check('arrow: the pen is in view', (await penInView()) === true);
  // the pen further down, the view scrolled to the top: the arrow points down
  await L.until(async () => (await top()) > 250, 150000, 150).catch(() => {});
  // once the view's own smooth scroll has come to rest, the writer scrolls to the top
  const still = async () => { const a = await top(); await page.waitForTimeout(250); return a === (await top()); };
  await L.until(still, 5000, 0).catch(() => {});
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await L.until(async () => { await page.mouse.wheel(0, -100000); await page.waitForTimeout(100); return (await top()) < 5; }, 5000, 0).catch(() => {});
  const down = await L.until(async () => (await page.isVisible('#pg-live')) && (await page.getAttribute('#pg-live', 'data-dir')) === 'down', 3000, 50).then(() => true, () => false);
  L.check('arrow: the pen below the view, the arrow points down', down, String(await top()));
  await page.click('#pg-live');
  L.check('arrow: down to the pen, following again', await L.until(async () => (await dbg(page)).pen.follow && (await top()) > 200 && await page.isHidden('#pg-live'), 5000, 50).then(() => true, () => false));
  // paused: nothing is written live, no arrow
  await page.mouse.wheel(0, -100000);
  await L.until(() => page.isVisible('#pg-live'), 3000, 50).catch(() => {});
  await page.click('#pg-cancel');
  await L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.pen.paused && !d.pen.cur; }, 30000, 100);
  await page.waitForTimeout(200);
  L.check('arrow: paused, no arrow', await page.isHidden('#pg-live'));
  L.check('arrow: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// A text far longer than the text field takes (40 000 characters): one paragraph again and
// again, so that the engines write each of its pieces once and a stand-in gives the same ink
// back at once for every later piece of the same text (any other message goes to the engine).
const GARDEN = 'Im Garten stehen Ahorn, Birke und Eiche. Unter der Linde liegt ein Weg aus Kies. Am Abend singt die Amsel im Holunder, und der Wind geht durch die Tanne.';
const VERY_LONG = Array.from({ length: 400 }, () => GARDEN).join('\n\n');
const INSTANT_ENGINE = `{ const W = window.Worker, got = new Map();
  window.Worker = class extends W {
    constructor(u, o) { super(u, o); this.__url = String(u); this.__asked = new Map(); this.__f = null; }
    set onmessage(f) {
      if (!/engine/.test(this.__url)) { super.onmessage = f; return; }
      this.__f = f;
      super.onmessage = (e) => { const m = e.data; if (m && m.type === 'done' && this.__asked.has(m.id)) got.set(this.__asked.get(m.id), m.result); f(e); };
    }
    postMessage(m, t) {
      if (/engine/.test(this.__url) && m && m.type === 'write') {
        const r = got.get(m.text);
        if (r) { setTimeout(() => { if (this.__f) this.__f({ data: { type: 'done', id: m.id, result: structuredClone(r) } }); }); return; }
        this.__asked.set(m.id, m.text);
      }
      return t === undefined ? super.postMessage(m) : super.postMessage(m, t);
    }
  }; }`;

/** A text of 62 000 characters, Bleistift: every piece placed; the pen looks at few of its
 *  entries in a frame however long the text; pages far from the view give their canvas's
 *  memory back; a fling through all pages keeps the paint worker answering (a whole page is
 *  sent to it only when it has drawn the ones before), and the page then shown is right; in
 *  a hidden tab a flush does not wait for the pages held back, which are drawn once shown. */
async function longPages(browser, server) {
  const hf = await modelRepo();
  // the paint worker's answer waited for 1 s (+1 s) instead of 5 s: pages flung past queued
  // up in it would have it given up for slow
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: `${FIXED_DAY}\n${INSTANT_ENGINE}\nself.HW_TEST_LIMITS = { paintAnswer: 1000 };`, dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await pick(page, 'pen', 'bleistift');
  await page.click('#gen-style-btn');
  await page.evaluate((t) => { const e = document.getElementById('pg-text'); e.value = t; e.dispatchEvent(new Event('input', { bubbles: true })); }, VERY_LONG);
  // the pen held where it stands while all is written
  await page.evaluate(() => window.__hw.generate.pageDebug().pause(true));
  const t0 = Date.now();
  await writeSeeded(page);
  const writing = () => page.evaluate(() => !document.getElementById('pg-cancel').hidden);
  const shownPages = () => page.evaluate(() => document.querySelectorAll('#pg-pages .pg-page').length);
  await L.until(writing, 30000, 100);
  // once ten pages are laid out (their entries taken once, as any layout takes them), every
  // frame looks at what changed: the work counted from here on.  (On a busy machine every
  // piece can be written before that: the layout worker answers late, with many pages at once.)
  let pages = 0, jump = 0;
  await L.until(async () => (pages = await shownPages()) >= 10, 240000, 100);
  const from = await page.evaluate(() => { const g = window.__hw.generate.pageDebug(); return { work: g.pen.work, pages: g.pages, entries: g.pen.entries }; });
  // the most pages one look found added: the entries of the pages a layout adds (and of the
  // page it adds to) are taken in one frame
  const grown = async () => { const k = await shownPages(); jump = Math.max(jump, k - pages); pages = k; };
  await L.until(async () => { await grown(); return !(await writing()); }, 240000, 100);
  const written = Date.now() - t0;
  // laid out with every piece (cheap to ask: the whole debug view holds every word)
  await L.until(async () => { await grown(); return page.evaluate(() => /^\d+ Seiten/.test(document.getElementById('pg-info').textContent)); }, 60000, 100);
  await page.waitForTimeout(500);
  const d = await dbg(page);
  await grown();
  const chars = VERY_LONG.length;
  L.check('long text: every piece placed, many pages', chars > 60000 && d.placed === d.total && d.total > 2000 && d.pages > 20 && d.pen.engaged, JSON.stringify({ chars, placed: d.placed, total: d.total, pages: d.pages, written }));
  L.check('long text, the pen held while pages come: a frame looks at the pages added and a few more, not all', d.pen.entries > 5000 && d.pen.work < d.pen.entries / 4 + (jump + 1) * d.pen.entries / d.pages, JSON.stringify({ work: d.pen.work, entries: d.pen.entries, from, jump }));
  // all laid out, the pen still held, the view moved through the text: a frame looks at the
  // entries of the pages near it and the ones drawn
  for (const k of [0.25, 0.5, 0.75, 1].map((f) => Math.min(d.pages - 1, Math.round(f * d.pages)))) {
    await page.evaluate(async (k) => { document.getElementById('pg-stage').scrollTop = document.querySelectorAll('#pg-pages .pg-page')[k].offsetTop; await window.__hw.generate.painted(); }, k);
  }
  const still = (await dbg(page)).pen;
  L.check('long text, the pen held, the view moved: a frame looks at a few pages\' entries, not all', still.engaged && still.work > 0 && still.work < still.entries / 4, JSON.stringify({ work: still.work, entries: still.entries }));
  // let go: the pen, behind its deadline, writes all at once, in one frame
  const t1 = Date.now();
  await page.evaluate(() => window.__hw.generate.pageDebug().pause(false));
  await L.until(() => page.evaluate(() => document.getElementById('pg-now').hidden), 60000, 100);
  const burst = Date.now() - t1;
  const d2 = await dbg(page);
  L.check('long text, the pen let go: all written at once, its work linear in the entries', !d2.pen.engaged && d2.pen.work <= 6 * d2.pen.entries && burst < 20000, JSON.stringify({ work: d2.pen.work, entries: d2.pen.entries, burst }));

  // ---- scrolled through slowly: the pages behind give their memory back ----
  const sizes = () => page.evaluate(async () => {
    await window.__hw.generate.painted();
    const cs = [...document.querySelectorAll('#pg-pages .pg-page canvas')];
    return { n: cs.length, held: cs.filter((c) => c.width * c.height > 1).length, one: cs.filter((c) => c.width === 1 && c.height === 1).length, px: cs.reduce((s, c) => s + c.width * c.height, 0), page: Math.max(...cs.map((c) => c.width * c.height)), drawn: window.__hw.generate.pageDebug().drawn.filter(Boolean).length };
  });
  const n = d2.pages;
  for (let k = 0; k < n; k++) {
    await page.evaluate(async (k) => { const s = document.getElementById('pg-stage'); s.scrollTop = document.querySelectorAll('#pg-pages .pg-page')[k].offsetTop; await window.__hw.generate.painted(); }, k);
  }
  await page.waitForTimeout(300);
  const s1 = await sizes();
  // near the view: the page shown and one screen above and below it (three or four pages),
  // and three pages kept (KEEP_PAGES)
  L.check('long text, scrolled to the end: only the pages near and three kept hold a canvas, the rest is 1×1', s1.n === n && s1.held <= 8 && s1.one === n - s1.held && s1.drawn <= s1.held && s1.px <= 8 * s1.page * 1.05, JSON.stringify(s1));

  // ---- a fling from the top to the end, a page a frame ----
  await page.evaluate(async () => { document.getElementById('pg-stage').scrollTop = 0; await window.__hw.generate.painted(); });
  const fling = await page.evaluate(async () => {
    const g = window.__hw.generate, s = document.getElementById('pg-stage');
    for (const w of document.querySelectorAll('#pg-pages .pg-page')) { s.scrollTop = w.offsetTop; await new Promise((r) => requestAnimationFrame(r)); }
    const t = performance.now();
    await g.painted();
    return { ms: Math.round(performance.now() - t), mode: g.painter.status.mode, why: g.painter.status.why };
  });
  await page.waitForTimeout(300);
  const text = await page.evaluate(() => window.__hw.diag());
  L.check('long text, flung through: the paint worker still draws, nothing given up for slow', fling.mode === 'worker' && !/keine Antwort beim Zeichnen/.test(text), JSON.stringify(fling));
  const c = await canvasData(page, n - 1);
  L.check('long text, flung through: the last page is the page drawn whole', c.diff === 0 && c.big === 0 && c.w > 1, JSON.stringify(c));
  const s2 = await sizes();
  L.check('long text, flung through: still only the pages near and three kept hold a canvas', s2.held <= 8 && s2.px <= 8 * s2.page * 1.05, JSON.stringify(s2));

  // ---- a jump to the middle, and the tab hidden right after the frame that sent the first
  // whole pages there (FLIGHT of them; the others near wait): a hidden tab draws no frame, so
  // those pages wait for it to be shown, and a flush (painted) does not wait for them ----
  await page.evaluate(async () => { document.getElementById('pg-stage').scrollTop = 0; await window.__hw.generate.painted(); });
  const mid = Math.floor(n / 2);
  const away = await page.evaluate(async (k) => {
    const p = window.__hw.generate.painter, run = p.run, raf = window.requestAnimationFrame, frames = [];
    let sent = 0;
    const hidden = new Promise((res) => {
      p.run = (list, done) => {
        run.call(p, list, done);
        if (!done || sent) return;                  // done: whole pages for the paint worker
        sent = list.filter((st) => st.op === 'size').length;
        // hidden as a browser hides a tab: document.hidden, and no frame until it is shown again
        window.requestAnimationFrame = (f) => frames.push(f);
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
        res();
      };
    });
    document.getElementById('pg-stage').scrollTop = document.querySelectorAll('#pg-pages .pg-page')[k].offsetTop;
    try {
      await Promise.race([hidden, new Promise((r) => setTimeout(r, 10000))]);
      const t = performance.now();
      const flushed = await Promise.race([p.flush().then(() => true), new Promise((r) => setTimeout(() => r(false), 8000))]);
      return { sent, flushed, ms: Math.round(performance.now() - t), frames: frames.length, mode: p.status.mode };
    } finally {
      p.run = run;
      delete document.hidden;
      window.requestAnimationFrame = raf;
      document.dispatchEvent(new Event('visibilitychange'));
      for (const f of frames) raf(f);
    }
  }, mid);
  L.check('long text, the tab hidden while pages wait for the paint worker: a flush ends without a frame', away.sent === 2 && away.flushed && away.frames > 0 && away.mode === 'worker', JSON.stringify(away));
  // (a frame drawn in the paint worker reaches the page's canvas a little after its answer)
  const near = [mid - 1, mid, mid + 1];
  await L.until(() => page.evaluate((ks) => { const cs = document.querySelectorAll('#pg-pages .pg-page canvas'); return ks.every((i) => cs[i].width > 1); }, near), 10000, 100).catch(() => {});
  const shown = [];
  for (const i of near) { const c = await canvasData(page, i); shown.push({ i, w: c.w, diff: c.diff, big: c.big }); }
  L.check('long text, the tab shown again: the pages that waited are drawn whole', shown.every((c) => c.diff === 0 && c.big === 0 && c.w > 1), JSON.stringify({ shown, away }));
  L.check('long text: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// The layout worker's answers delayed by `delay` ms, or (window.__layManual) held until the
// test gives them (__layDeliver); its messages logged (__lay: piece, layout, answer with the
// page's time).  One engine; its result for each text in `hold` held until __engRelease(text).
const PACED = (hold, delay) => `Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
self.HW_TEST_LIMITS = { layout: 120000 };
{ const W = window.Worker, hold = new Set(${JSON.stringify(hold)});
  window.__lay = []; window.__layManual = false; window.__layHeld = []; window.__eng = new Map();
  window.__layDeliver = () => { const f = window.__layHeld.shift(); if (f) f(); return !!f; };
  window.__engRelease = (t) => { const f = window.__eng.get(t); if (f) { window.__eng.set(t, null); f(); } };
  window.Worker = class extends W {
    constructor(u, o) { super(u, o); this.__url = String(u); }
    postMessage(m, t) {
      if (/pen[.]js/.test(this.__url) && m && (m.op === 'layout' || m.op === 'piece')) window.__lay.push({ op: m.op, i: m.i, t: performance.now() });
      return t === undefined ? super.postMessage(m) : super.postMessage(m, t);
    }
    set onmessage(f) {
      if (!f) { super.onmessage = f; return; }
      if (/pen[.]js/.test(this.__url)) {
        super.onmessage = (e) => {
          const go = () => { window.__lay.push({ op: 'answer', t: performance.now() }); f(e); };
          if (window.__layManual) window.__layHeld.push(go); else setTimeout(go, ${delay});
        };
      } else if (/engine/.test(this.__url)) {
        super.onmessage = (e) => {
          const t = e.data && e.data.type === 'done' && e.data.result ? e.data.result.text : null;
          if (t !== null && hold.has(t) && !window.__eng.has(t)) { window.__eng.set(t, () => f(e)); return; }
          f(e);
        };
      } else super.onmessage = f;
    }
  };
}`;
const PACE_TEXT = WORDS.split('\n').slice(0, 10).join('\n');

/** Layout rounds while pieces arrive (page-view.js relayout): one at a time; the next one
 *  waits as long as the last took; a piece after a quiet spell, and the last piece while the
 *  next round waits its turn, are laid out at once. */
async function pacing(browser, server) {
  const hf = await modelRepo();
  const hold = PACE_TEXT.split('\n').slice(-3);
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: PACED(hold, 1000), dsf: 1 });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', PACE_TEXT);
  await page.click('#pg-write');
  const log = () => page.evaluate(() => window.__lay.slice());
  const now = () => page.evaluate(() => performance.now());
  const held = (t) => page.evaluate((x) => typeof window.__eng.get(x) === 'function', t);
  const release = (t) => page.evaluate((x) => window.__engRelease(x), t);
  const of = (lg, op, i) => lg.filter((e) => e.op === op && (i === undefined || e.i === i));
  const after = (lg, op, t) => lg.find((e) => e.op === op && e.t > t);
  // the pieces before the held ones laid out, every round answered, none for 3.5 s
  const quiet = async () => {
    const lg = await log(), t = await now(), asks = of(lg, 'layout'), ans = of(lg, 'answer'), pcs = of(lg, 'piece');
    return pcs.length === 7 && asks.length === ans.length && asks[asks.length - 1].t > pcs[pcs.length - 1].t && t - ans[ans.length - 1].t > 3500;
  };
  await L.until(async () => (await held(hold[0])) && (await quiet()), 180000, 200);
  await page.evaluate(() => { window.__layManual = true; });
  // a piece after a quiet spell: its round at once (round A, held by the test)
  await release(hold[0]);
  await L.until(async () => of(await log(), 'piece', 7).length && after(await log(), 'layout', of(await log(), 'piece', 7)[0].t - 1), 20000, 50);
  let lg = await log();
  const p7 = of(lg, 'piece', 7)[0], askA = after(lg, 'layout', p7.t - 1);
  L.check('pacing: a piece after a quiet spell is laid out at once', askA.t - p7.t < 1500, JSON.stringify([p7.t, askA.t]));
  // the next piece while A runs: asked for again, A still the only round
  await L.until(async () => (await held(hold[1])) && (await now()) - askA.t > 4000, 120000, 100);
  await release(hold[1]);
  await L.until(async () => (await held(hold[2])) && of(await log(), 'piece', 8).length > 0, 120000, 100);
  await page.waitForTimeout(300);
  lg = await log();
  L.check('pacing: one round at a time', !after(lg, 'layout', askA.t), JSON.stringify(lg.slice(-4)));
  // A answers: the next round waits about as long as A took (4 s and more)
  await page.evaluate(() => window.__layDeliver());
  const tAns = of(await log(), 'answer').pop().t;
  await page.waitForTimeout(800);
  lg = await log();
  L.check('pacing: while pieces arrive, the next round waits as long as the last one took', !after(lg, 'layout', askA.t), JSON.stringify(lg.slice(-4)));
  // the last piece comes while that round waits its turn: it starts at once, not when the wait is over
  await release(hold[2]);
  await L.until(async () => of(await log(), 'piece', 9).length > 0, 60000, 50);
  await L.until(async () => !!after(await log(), 'layout', tAns), 15000, 50).catch(() => {});
  lg = await log();
  const p9 = of(lg, 'piece', 9)[0], askB = after(lg, 'layout', tAns), waited = askB ? askB.t - p9.t : null;
  L.check('pacing: the round after the last piece does not wait', !!askB && waited < 1500, JSON.stringify({ waited, sinceAnswer: askB && askB.t - tAns, roundA: tAns - askA.t }));
  await page.evaluate(() => { window.__layManual = false; while (window.__layDeliver()); });
  await idle(page);
  const d = await dbg(page);
  L.check('pacing: every piece laid out', d.done === 10 && d.total === 10 && d.placed === 10, JSON.stringify({ done: d.done, total: d.total, placed: d.placed }));
  L.check('pacing: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

(async () => {
  const server = await L.start();
  const browser = await L.launch();
  try {
    const only = (process.env.PAGE_ONLY || '').split(',').filter(Boolean);
    // Groups 1 and 2: two lanes side by side each (each part has its own context).  A lane of
    // parts that keep the engines busy runs beside a lane of parts paced by the pen: two busy
    // lanes, or a third lane, make every part much slower on four cores.  run.cjs gives a run
    // 300 s and runs the groups one by one (PAGE_GROUP=1, 2, then 3); without PAGE_GROUP all
    // run here, one after the other.  A group takes as long as its longest lane, and each lane
    // of 1 and 2 already takes 200 s or more on a busy machine: the long text (main thread and
    // paint worker busy for 40 s) runs on its own.
    const GROUPS = {
      1: [[tablet, workersAgree, robustness, rich], [penWrites, penSlow, followBack]],
      2: [[table, unwrap, plainSame, penSwitch, phoneDark, zoom], [pause, update, liveArrow, pacing]],
      3: [[longPages]],
    };
    // the run of hours (PAGE_GROUP=run; a group of its own, as 1 and 2 are near their 300 s)
    GROUPS.run = [[retryOnce, stopError], [longRun, retrySoon]];
    const group = process.env.PAGE_GROUP;
    if (group && !GROUPS[group]) throw new Error(`PAGE_GROUP: ${Object.keys(GROUPS).join(' or ')}`);
    const lane = async (parts) => {
      for (const part of parts) {
        if (only.length && !only.includes(part.name)) continue;
        const t = Date.now();
        try { await part(browser, server); } catch (e) { console.error(e); L.check(`${part.name} ran without exception`, false, String(e)); }
        console.log(`   (${part.name}: ${Math.round((Date.now() - t) / 1000)} s)`);
      }
    };
    for (const g of group ? [group] : Object.keys(GROUPS)) await Promise.all(GROUPS[g].map(lane));
  } catch (e) {
    console.error(e); L.check('test ran without exception', false, String(e));
  } finally {
    await browser.close(); await server.close();
    for (const c of closers) await c().catch(() => {});
  }
  process.exit(L.summary() ? 0 : 1);
})();
