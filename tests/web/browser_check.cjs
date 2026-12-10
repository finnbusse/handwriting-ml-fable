// Writing in another browser: the two modes of "Schreiben" write a short text and the sheet has
// ink on it, without a page error.  Runs in the browser HW_BROWSER names (chromium, firefox,
// webkit) and uses nothing only Chromium has, so it is the check for Firefox and Safari
// (.github/workflows/browsers.yml).  Each case prints what it saw as one JSON line ("DIAG"),
// also when it fails: that line is what a failure in a browser not at hand is read from.
//
//   HW_BROWSER=firefox node tests/web/browser_check.cjs
//
// Needs the test model in tests/engine/fixtures (not in git); without it the file is skipped.
const fs = require('fs');
const path = require('path');
const http = require('http');
const L = require('./lib.cjs');

const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
if (!fs.existsSync(path.join(FIX, 'model.json')) || !fs.existsSync(path.join(FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; browser check not run');
  process.exit(process.env.HW_NEED_MODEL ? 1 : 0);
}
const BIN = fs.readFileSync(path.join(FIX, 'model.bin'));
const MAN = JSON.parse(fs.readFileSync(path.join(FIX, 'model.json'), 'utf8'));
const REPO = `/${L.FAKE_USER}/handwriting-fable-model/resolve/main/`;
const TEXT = 'Liebe Grüße aus dem Urlaub, das Wetter ist herrlich.';
const closers = [];
const zlib = require('zlib');

/** A screenshot's pixels (PNG, 8 bit, RGB or RGBA, not interlaced): { w, h, ch, data }. */
function png(buf) {
  let o = 8, w = 0, h = 0, type = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), name = buf.toString('latin1', o + 4, o + 8), body = buf.subarray(o + 8, o + 8 + len);
    if (name === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); type = body[9]; if (body[8] !== 8 || body[12] || (type !== 2 && type !== 6)) throw new Error('png kind'); }
    else if (name === 'IDAT') idat.push(body);
    o += 12 + len;
  }
  const ch = type === 6 ? 4 : 3, row = w * ch, raw = zlib.inflateSync(Buffer.concat(idat)), data = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (row + 1)], src = y * (row + 1) + 1, dst = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= ch ? data[dst + x - ch] : 0, b = y ? data[dst + x - row] : 0, c = x >= ch && y ? data[dst + x - row - ch] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      data[dst + x] = v & 255;
    }
  }
  return { w, h, ch, data };
}
/** Dark pixels of an element as the screen shows it (a screenshot, not a canvas read by script). */
async function onScreen(page, selector) {
  const el = page.locator(selector).first();
  if (!(await el.count()) || !(await el.isVisible())) return { dark: 0, w: 0, h: 0, none: true };
  const { w, h, ch, data } = png(await el.screenshot());
  let dark = 0;
  for (let i = 0; i < data.length; i += ch) if (data[i] + data[i + 1] + data[i + 2] < 330) dark++;
  return { dark, w, h };
}

/** The model repo as a mock; model.bin is redirected to another host, as Hugging Face does. */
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
    // (WebKit's driver cannot answer with a redirect: there the file comes straight away)
    if (file === 'model.bin') return L.BROWSER === 'webkit' ? { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: BIN } : { status: 302, headers: { location: `${cdn}/repos/ab/cd/model.bin?download=true` }, body: '' };
    return { status: 404 };
  };
}

const withLimit = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no result after ${ms / 1000} s`)), ms))]);

/** What the browser has of the things the app builds on. */
const features = (page) => page.evaluate(async () => {
  const has = (f) => { try { return !!f(); } catch (e) { return `throws ${e && e.name}`; } };
  const moduleWorker = await new Promise((res) => {
    try {
      const url = URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' }));
      const w = new Worker(url, { type: 'module' });
      const t = setTimeout(() => res('no answer'), 3000);
      w.onmessage = () => { clearTimeout(t); w.terminate(); res(true); };
      w.onerror = (e) => { clearTimeout(t); res(`error ${e && e.message}`); };
    } catch (e) { res(`throws ${e && e.name}`); }
  });
  return {
    ua: navigator.userAgent, cores: navigator.hardwareConcurrency, memory: navigator.deviceMemory,
    moduleWorker,
    offscreen: has(() => typeof OffscreenCanvas === 'function'),
    transfer: has(() => typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'),
    offscreen2d: has(() => new OffscreenCanvas(4, 4).getContext('2d')),
    path2d: has(() => new Path2D('M0 0L1 1')),
    indexedDB: has(() => indexedDB), caches: has(() => caches), sw: has(() => navigator.serviceWorker),
    controlled: has(() => navigator.serviceWorker.controller),
    wasm: has(() => WebAssembly.validate), compression: has(() => CompressionStream),
    secure: window.isSecureContext, dpr: window.devicePixelRatio,
  };
});

/** Ink on the quick sheet ("Zettel"): pixels of the worker-drawn strips, read through a copy. */
const sheetInk = (page) => page.evaluate(async () => {
  await window.__hw.generate.painted();
  const c = window.__hw.generate.inkCopy();
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] > 40) n++;
  return { n, w: c.width, h: c.height };
});
/** Ink on the pages ("Seite"): pixels unlike the paper, per page canvas. */
const pageInk = (page) => page.evaluate(async () => {
  await window.__hw.generate.painted();
  const out = [];
  for (const c of document.querySelectorAll('#pg-pages .pg-page canvas')) {
    if (!c.width) { out.push(-1); continue; }
    const t = Object.assign(document.createElement('canvas'), { width: c.width, height: c.height });
    t.getContext('2d').drawImage(c, 0, 0);
    const d = t.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    const bg = [d[0], d[1], d[2]];
    let n = 0;
    for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 120) n++;
    out.push(n);
  }
  return out;
});
const sheetState = (page) => page.evaluate(() => {
  const d = window.__hw.generate.debug();
  return { phase: d.phase, words: d.page ? d.page.words.length : 0, strokes: d.page ? d.page.strokes.length : 0, settled: d.settled, bad: d.bad };
});
const pageState = (page) => page.evaluate(() => {
  const d = window.__hw.generate.pageDebug();
  return { phase: d.phase, done: d.done, total: d.total, placed: d.placed, workers: d.workers, engaged: d.pen.engaged, paused: d.pen.paused, log: d.pen.log.length, order: d.pen.order.length };
});
const texts = (page) => page.evaluate(() => Object.fromEntries(['gen-note', 'gi-text', 'gm-text', 'pg-note', 'pg-info', 'pg-busy-text'].map((id) => { const e = document.getElementById(id); return [id, e && !e.hidden ? e.textContent.trim().slice(0, 160) : null]; })));

/**
 * One case: the app opened fresh, the model loaded, a text written in both modes.
 * opts: { name, serviceWorkers, init, pen }.
 */
async function writes(browser, server, opts) {
  const diag = { case: opts.name, browser: L.BROWSER, steps: [] };
  const messages = [], failed = [];
  let app = null;
  try {
    app = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: await modelRepo(), init: opts.init, dsf: opts.dsf || 1, viewport: opts.viewport, serviceWorkers: opts.serviceWorkers || 'block' });
    const { page } = app;
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) messages.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
    page.on('requestfailed', (r) => failed.push(`${r.url().slice(0, 120)} ${r.failure() ? r.failure().errorText : ''}`));
    page.on('worker', (w) => diag.steps.push(`worker ${w.url().split('/').pop()}`));
    if (opts.serviceWorkers === 'allow') {
      // the second visit: the page is served and controlled by the service worker, as on the Space
      await withLimit(page.evaluate(() => navigator.serviceWorker.ready.then(() => true)), 30000, 'service worker ready');
      await page.reload();
      await page.waitForFunction(() => window.__hw && window.__hw.generate);
    }
    diag.features = await features(page);
    await page.waitForSelector('#gen-work:not([hidden])', { timeout: 60000 });
    diag.steps.push('model ready');

    // ---- Zettel ----
    const blank = await onScreen(page, '#gen-paper');
    await page.fill('#gen-text', TEXT);
    await page.click('#gen-write');
    let s = null;
    await L.until(async () => { s = await sheetState(page); return s.phase === 'idle' && s.words > 0 && s.settled === s.strokes; }, 180000, 200).catch(() => {});
    diag.sheet = { ...(s || await sheetState(page)), ink: await withLimit(sheetInk(page), 20000, 'sheet ink').catch((e) => String(e.message)), texts: await texts(page) };
    L.check(`${opts.name}: Zettel writes the text`, diag.sheet.phase === 'idle' && diag.sheet.words > 0, JSON.stringify(diag.sheet));
    L.check(`${opts.name}: Zettel has ink on the sheet`, diag.sheet.ink && diag.sheet.ink.n > 300, JSON.stringify(diag.sheet.ink));
    const seen = await onScreen(page, '#gen-paper');
    diag.sheet.screen = { before: blank, after: seen };
    L.check(`${opts.name}: Zettel shows the ink on the screen`, seen.dark - blank.dark > 200, JSON.stringify(diag.sheet.screen));

    // ---- Seite ----
    await page.click('.gen-modes [data-mode="seite"]');
    if (opts.pen === false) {
      if (!(await page.isVisible('#gen-style'))) await page.click('#gen-style-btn');
      if (!(await page.isVisible('#gen-more'))) await page.click('#gen-more-btn');
      if (await page.isChecked('#pg-animate')) await page.click('label:has(#pg-animate)');
      await page.click('#gen-style-btn');
    }
    await page.fill('#pg-text', `${TEXT}\n\n# Liste\n- Brot\n- Milch`);
    await page.click('#pg-write');
    let p = null;
    await L.until(async () => { p = await pageState(page); return p.phase === 'idle' && p.total > 0 && p.done === p.total && !p.engaged; }, 240000, 250).catch(() => {});
    diag.pages = { ...(p || await pageState(page)), ink: await withLimit(pageInk(page), 20000, 'page ink').catch((e) => String(e.message)), texts: await texts(page) };
    L.check(`${opts.name}: Seite writes every piece`, diag.pages.phase === 'idle' && diag.pages.total > 0 && diag.pages.done === diag.pages.total && !diag.pages.engaged, JSON.stringify(diag.pages));
    L.check(`${opts.name}: Seite has ink on the page`, Array.isArray(diag.pages.ink) && diag.pages.ink[0] > 300, JSON.stringify(diag.pages.ink));
    await page.evaluate(() => { const s = document.getElementById('pg-stage'); if (s) s.scrollTop = 0; });
    await page.waitForTimeout(400);
    diag.pages.screen = await onScreen(page, '#pg-pages .pg-page');
    L.check(`${opts.name}: Seite shows the ink on the screen`, diag.pages.screen.dark > 200, JSON.stringify(diag.pages.screen));
    // the PDF of what is written
    const pdf = await withLimit((async () => { const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]); return fs.statSync(await dl.path()).size; })(), 30000, 'PDF').catch((e) => String(e.message));
    diag.pdfBytes = pdf;
    L.check(`${opts.name}: the PDF is saved`, typeof pdf === 'number' && pdf > 2000, String(pdf));
  } catch (e) {
    diag.exception = String(e && e.stack ? e.stack : e).slice(0, 600);
    // what the person has in front of them: the visible text, and what the page is waiting for
    diag.seen = app ? await app.page.evaluate(() => ({
      hash: location.hash, ready: !!window.__hwReady,
      text: (document.querySelector('main') || document.body).innerText.replace(/\s+/g, ' ').trim().slice(0, 500),
      auth: !!localStorage.getItem('hw.auth'),
      pending: performance.getEntriesByType('resource').filter((r) => !r.responseEnd).map((r) => r.name.slice(0, 90)).slice(0, 6),
    })).catch((x) => String(x.message).slice(0, 100)) : null;
    L.check(`${opts.name}: ran without exception`, false, diag.exception);
  }
  diag.errors = app ? app.errors.slice(0, 20) : [];
  diag.console = messages.slice(0, 30);
  diag.requestsFailed = failed.slice(0, 10);
  // (requests the mock does not answer are refused: each browser words that differently)
  const real = diag.errors.filter((e) => !/Failed to load resource|ERR_|Cross-Origin Request Blocked|NS_ERROR_CONNECTION_REFUSED/.test(e));
  L.check(`${opts.name}: no page errors`, real.length === 0, real.join(' | ').slice(0, 600));
  console.log(`DIAG ${JSON.stringify(diag)}`);
  if (app) {
    if (process.env.HW_SHOTS) await L.shot(app.page, `browser-${L.BROWSER}-${opts.name}`).catch(() => {});
    await app.ctx.close().catch(() => {});
  }
}

// Firefox as people have it set up: each variant is a set of about:config values
// (HW_FIREFOX_VARIANTS=1; the plain case only).
const VARIANTS = [
  { name: 'strict-privacy', prefs: { 'privacy.resistFingerprinting': true } },
  { name: 'no-module-workers', prefs: { 'dom.workers.modules.enabled': false } },
  { name: 'no-offscreen-canvas', prefs: { 'gfx.offscreencanvas.enabled': false } },
  { name: 'no-site-data', prefs: { 'network.cookie.cookieBehavior': 2 } },
  { name: 'no-wasm', prefs: { 'javascript.options.wasm': false } },
  { name: 'private-window', prefs: { 'browser.privatebrowsing.autostart': true } },
  { name: 'no-service-workers', prefs: { 'dom.serviceWorkers.enabled': false } },
  { name: 'fingerprint-protection', prefs: { 'privacy.fingerprintingProtection': true, 'browser.contentblocking.category': 'strict' } },
  // a graphics card's way of drawing, forced (the runners have none and draw in software otherwise)
  { name: 'forced-gpu', prefs: { 'gfx.webrender.software': false, 'layers.acceleration.force-enabled': true, 'gfx.canvas.accelerated': true, 'gfx.canvas.accelerated.force-enabled': true, 'webgl.force-enabled': true } },
];

(async () => {
  const server = await L.start();
  const only = (process.env.CHECK_ONLY || '').split(',').filter(Boolean);
  const cases = [
    { name: 'plain' },
    { name: 'no-pen', pen: false },
    // a desktop screen: Windows scales it by 100, 125 or 150 %
    { name: 'desktop-100', viewport: { width: 1920, height: 950 } },
    { name: 'desktop-125', viewport: { width: 1536, height: 730 }, dsf: 1.25 },
    { name: 'desktop-150', viewport: { width: 1280, height: 620 }, dsf: 1.5 },
    { name: 'fast-kernel', init: "if (!localStorage.getItem('hw.kernel')) localStorage.setItem('hw.kernel', 'wasm');" },
    // (WebKit's driver does not answer for Hugging Face once a service worker controls the page)
    ...(L.BROWSER === 'webkit' ? [] : [{ name: 'service-worker', serviceWorkers: 'allow' }]),
  ];
  try {
    const browser = await L.launch();
    console.log(`browser: ${L.BROWSER} ${browser.version()}`);
    for (const c of cases) if (!only.length || only.includes(c.name)) await writes(browser, server, c);
    await browser.close().catch(() => {});
    if (L.BROWSER === 'firefox' && process.env.HW_FIREFOX_VARIANTS) {
      for (const v of VARIANTS) {
        if (only.length && !only.includes(v.name)) continue;
        const b = await L.launch({ firefoxUserPrefs: v.prefs });
        await writes(b, server, { name: v.name });
        await b.close().catch(() => {});
      }
    }
  } catch (e) {
    console.error(e); L.check('check ran without exception', false, String(e));
  } finally {
    await server.close();
    for (const c of closers) await c();
  }
  process.exit(L.summary() ? 0 : 1);
})();
