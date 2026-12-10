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
const L = require('./lib.cjs');

const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
if (!fs.existsSync(path.join(FIX, 'model.json')) || !fs.existsSync(path.join(FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; browser check not run');
  process.exit(process.env.HW_NEED_MODEL ? 1 : 0);
}
const TEXT = 'Liebe Grüße aus dem Urlaub, das Wetter ist herrlich.';
const { png, onScreen, modelRepo } = L;

// CHECK_REPEAT=n: every chosen case n times, the sheet ("Zettel") only: for something that
// goes wrong once in many starts.
const REPEAT = Math.max(1, Number(process.env.CHECK_REPEAT) || 1), QUICK = REPEAT > 1;

const withLimit = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no result after ${ms / 1000} s`)), ms))]);

/** What the browser has of the things the app builds on. */
const features = (page) => page.evaluate(async () => {
  const has = (f) => { try { return !!f(); } catch (e) { return `throws ${e && e.name}`; } };
  const moduleWorker = await new Promise((res) => {
    try {
      // a line only a module can run: Firefox before 114 takes { type: 'module' } and then runs
      // the script as a classic one, so a plain postMessage would answer there too
      const url = URL.createObjectURL(new Blob(['export const x = 1; postMessage(x);'], { type: 'text/javascript' }));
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
/** A canvas read back by script, read again (up to 4 times, 400 ms apart) until good: Firefox
 *  155 read a handed-over canvas back blank once between reads with its ink. */
async function again(read, good) {
  let v = await read();
  for (let i = 0; i < 3 && !good(v); i++) { await new Promise((r) => setTimeout(r, 400)); v = await read(); }
  return v;
}
const sheetState = (page) => page.evaluate(() => {
  const d = window.__hw.generate.debug();
  return { phase: d.phase, words: d.page ? d.page.words.length : 0, strokes: d.page ? d.page.strokes.length : 0, settled: d.settled, bad: d.bad };
});
const pageState = (page) => page.evaluate(() => {
  const d = window.__hw.generate.pageDebug();
  return { phase: d.phase, done: d.done, total: d.total, placed: d.placed, workers: d.workers, engaged: d.pen.engaged, paused: d.pen.paused, log: d.pen.log.length, order: d.pen.order.length };
});
/** How the sheets are drawn, once the arrival check after a text has had its time
 *  (paint-worker.js: verify): the Diagnose line "Zeichnen", its notes, and whether this device
 *  remembers that the worker's frames did not arrive. */
const painting = async (page) => {
  await page.waitForTimeout(1500);
  return page.evaluate(() => {
    const r = window.__hw.diag();
    let lost = null;
    try { lost = localStorage.getItem('hw.paintLost'); } catch (_) { lost = null; }
    return { line: (r.match(/^Zeichnen: .*$/m) || [''])[0], arrived: /Bilder aus dem Hintergrund kommen an/.test(r), notArrived: /Bilder kommen nicht an/.test(r), lost };
  });
};
/** A browser that can hand canvases to a module worker keeps the worker, and a healthy one is
 *  never taken for one whose frames do not arrive (that would make it draw directly for good). */
function checkPainting(name, mode, paint, features) {
  L.check(`${name}: ${mode}: the worker's frames not taken for lost`, !paint.notArrived && !paint.lost, JSON.stringify(paint));
  const can = features && features.offscreen === true && features.transfer === true && features.moduleWorker === true;
  if (can) L.check(`${name}: ${mode}: draws in the background`, paint.line === 'Zeichnen: im Hintergrund', JSON.stringify(paint));
}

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
    await page.evaluate(() => window.__hwReady).catch(() => null);
    if (opts.noStorage || await page.isVisible('#v-nostore').catch(() => false)) {
      // nothing can be kept here: the app says so instead of starting.  Expected with site data
      // switched off, and in a private window of Firefox before 115 (no IndexedDB there).
      const ua = await page.evaluate(() => navigator.userAgent);
      const fx = /Firefox\/(\d+)/.exec(ua);
      L.check(`${opts.name}: only a browser known for it has no storage`, !!opts.noStorage || (!!opts.private && !!fx && +fx[1] < 115), ua);
      await page.waitForSelector('#v-nostore:not([hidden])', { timeout: 60000 });
      diag.card = { text: (await page.textContent('#v-nostore h1')).trim() };
      diag.noStore = true;
      L.check(`${opts.name}: says that nothing can be stored here`, /nichts gespeichert/.test(diag.card.text), JSON.stringify(diag.card));
      L.check(`${opts.name}: nothing else is shown`, await page.evaluate(() => [...document.querySelectorAll('.view')].every((v) => v.hidden || v.id === 'v-nostore')), '');
      throw Object.assign(new Error('done'), { done: true });
    }
    diag.features = await features(page);
    const lacks = typeof diag.features.moduleWorker === 'string' && diag.features.moduleWorker !== 'no answer';
    if (lacks) {
      // no module workers: the engine cannot start, and the card says why (no retry offered).
      // Only Firefox before 114, or the variant that switches them off, may lack them.
      // (Firefox from about 150 on has no switch for them any more: then it writes as usual.)
      const fx = /Firefox\/(\d+)/.exec(diag.features.ua || '');
      L.check(`${opts.name}: only a browser known for it lacks module workers`, !!opts.oldBrowser || (!!fx && +fx[1] < 114), `${diag.features.moduleWorker} | ${diag.features.ua}`);
      await page.waitForSelector('#gen-model[data-kind="old"]:not([hidden])', { timeout: 60000 });
      diag.card = { text: (await page.textContent('#gm-text')).trim(), retry: await page.isVisible('#gm-retry') };
      L.check(`${opts.name}: says the browser is too old, names what to do`, /zu alt/.test(diag.card.text) && /Firefox auf Version 114/.test(diag.card.text) && /Chrome oder Edge/.test(diag.card.text), JSON.stringify(diag.card));
      L.check(`${opts.name}: no retry for a browser too old`, !diag.card.retry, JSON.stringify(diag.card));
      diag.report = await page.evaluate(() => window.__hw.diag());
      L.check(`${opts.name}: the diagnostics name it`, /Modell: startet nicht \(keine Modul-Worker\)/.test(diag.report), diag.report);
      throw Object.assign(new Error('done'), { done: true });
    }
    await page.waitForSelector('#gen-work:not([hidden])', { timeout: 60000 });
    diag.steps.push('model ready');

    // ---- Zettel ----
    const blank = await onScreen(page, '#gen-paper');
    await page.fill('#gen-text', TEXT);
    await page.click('#gen-write');
    let s = null;
    await L.until(async () => { s = await sheetState(page); return s.phase === 'idle' && s.words > 0 && s.settled === s.strokes; }, 180000, 200).catch(() => {});
    diag.sheet = { ...(s || await sheetState(page)), ink: await withLimit(again(() => sheetInk(page), (v) => v.n > 300), 20000, 'sheet ink').catch((e) => String(e.message)), texts: await texts(page) };
    L.check(`${opts.name}: Zettel writes the text`, diag.sheet.phase === 'idle' && diag.sheet.words > 0, JSON.stringify(diag.sheet));
    L.check(`${opts.name}: Zettel has ink on the sheet`, diag.sheet.ink && diag.sheet.ink.n > 300, JSON.stringify(diag.sheet.ink));
    // A frame of the worker reaches the screen a moment after it is drawn, and this look comes
    // right after the last stroke: it can still see the blank sheet (Firefox 155 on Linux at
    // 150 %: 1 of about 75 starts, the ink was there on the next look).  Late is noted in
    // lateMs; a sheet still blank after 3 s fails.
    let seen = await onScreen(page, '#gen-paper'), lateMs = 0;
    for (const t0 = Date.now(); !(seen.dark - blank.dark > 200) && Date.now() - t0 < 3000;) {
      await page.waitForTimeout(300);
      seen = await onScreen(page, '#gen-paper');
      lateMs = Date.now() - t0;
    }
    diag.sheet.screen = { before: blank, after: seen, lateMs };
    if (!(seen.dark - blank.dark > 200)) {
      // Blank on the screen for good though it is written: does a new display of the
      // canvases bring it?  (what the canvases are, for the record)
      const canvases = () => page.evaluate(() => [...document.querySelectorAll('#gen-paper canvas')].map((c) => { const r = c.getBoundingClientRect(); return [c.width, c.height, Math.round(r.width), Math.round(r.height), Math.round(r.top)]; }));
      const more = { canvases: await canvases() };
      await page.waitForTimeout(1500);
      more.later = (await onScreen(page, '#gen-paper')).dark;
      await page.evaluate(() => { for (const c of document.querySelectorAll('#gen-paper canvas')) c.style.transform = 'translateZ(0)'; });
      await page.waitForTimeout(400);
      more.nudged = (await onScreen(page, '#gen-paper')).dark;
      await page.evaluate(() => { for (const c of document.querySelectorAll('#gen-paper canvas')) c.style.transform = ''; window.dispatchEvent(new Event('resize')); });
      await page.waitForTimeout(800);
      more.resized = (await onScreen(page, '#gen-paper')).dark;
      more.ink = await sheetInk(page).catch((e) => String(e.message));
      diag.sheet.screen.more = more;
    }
    L.check(`${opts.name}: Zettel shows the ink on the screen`, seen.dark - blank.dark > 200, JSON.stringify(diag.sheet.screen));
    diag.sheet.paint = await painting(page);
    checkPainting(opts.name, 'Zettel', diag.sheet.paint, diag.features);
    if (QUICK) throw Object.assign(new Error('done'), { done: true });   // repeated: the sheet only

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
    diag.pages = { ...(p || await pageState(page)), ink: await withLimit(again(() => pageInk(page), (v) => v[0] > 300), 20000, 'page ink').catch((e) => String(e.message)), texts: await texts(page) };
    L.check(`${opts.name}: Seite writes every piece`, diag.pages.phase === 'idle' && diag.pages.total > 0 && diag.pages.done === diag.pages.total && !diag.pages.engaged, JSON.stringify(diag.pages));
    L.check(`${opts.name}: Seite has ink on the page`, Array.isArray(diag.pages.ink) && diag.pages.ink[0] > 300, JSON.stringify(diag.pages.ink));
    await page.evaluate(() => { const s = document.getElementById('pg-stage'); if (s) s.scrollTop = 0; });
    await page.waitForTimeout(400);
    diag.pages.screen = await onScreen(page, '#pg-pages .pg-page');
    L.check(`${opts.name}: Seite shows the ink on the screen`, diag.pages.screen.dark > 200, JSON.stringify(diag.pages.screen));
    diag.pages.paint = await painting(page);
    checkPainting(opts.name, 'Seite', diag.pages.paint, diag.features);
    // the PDF of what is written
    const pdf = await withLimit((async () => { const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#pg-pdf')]); return fs.statSync(await dl.path()).size; })(), 30000, 'PDF').catch((e) => String(e.message));
    diag.pdfBytes = pdf;
    L.check(`${opts.name}: the PDF is saved`, typeof pdf === 'number' && pdf > 2000, String(pdf));
  } catch (e) {
    if (!(e && e.done)) {         // (done: the case ended early on purpose, oldBrowser)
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
  }
  diag.errors = app ? app.errors.slice(0, 20) : [];
  diag.console = messages.slice(0, 30);
  diag.requestsFailed = failed.slice(0, 10);
  // (requests the mock does not answer are refused: each browser words that differently)
  // (and a browser without module workers reports each worker script it could not run)
  const real = diag.errors.filter((e) => !/Failed to load resource|ERR_|Cross-Origin Request Blocked|NS_ERROR_CONNECTION_REFUSED/.test(e))
    .filter((e) => !(diag.card && /SyntaxError|^Error$/.test(e.trim())))
    // (and one whose storage is switched off refuses the test's own sign-in and the app's first look)
    // (console.error of the reason arrives as "JSHandle@object")
    .filter((e) => !(diag.noStore && /insecure|SecurityError|^Error$|JSHandle@/i.test(e.trim())));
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
  // (the engine cannot start without them: the case expects the card that says so)
  { name: 'no-module-workers', prefs: { 'dom.workers.modules.enabled': false }, oldBrowser: true },
  { name: 'no-offscreen-canvas', prefs: { 'gfx.offscreencanvas.enabled': false } },
  // (nothing can be kept there: the case expects the screen that says so)
  { name: 'no-site-data', prefs: { 'network.cookie.cookieBehavior': 2 }, noStorage: true },
  { name: 'no-wasm', prefs: { 'javascript.options.wasm': false } },
  { name: 'private-window', prefs: { 'browser.privatebrowsing.autostart': true }, private: true },
  // (no variant with dom.serviceWorkers.enabled=false: Playwright's Firefox then does not answer
  // for Hugging Face, so the sign-in never arrives and the app rightly asks for it.  A browser
  // without service workers is the private window above.)
  { name: 'fingerprint-protection', prefs: { 'privacy.fingerprintingProtection': true, 'browser.contentblocking.category': 'strict' } },
  // a graphics card's way of drawing, forced (the runners have none and draw in software otherwise)
  { name: 'forced-gpu', prefs: { 'gfx.webrender.software': false, 'layers.acceleration.force-enabled': true, 'gfx.canvas.accelerated': true, 'gfx.canvas.accelerated.force-enabled': true, 'webgl.force-enabled': true } },
];

// A paint worker that comes up 5 s late (a slow start): everything asked of it waits, in order.
const LATE_PAINT = `{
  const W = window.Worker;
  window.Worker = function (url, o) {
    if (!/paint-worker\\.js/.test(String(url))) return new W(url, o);
    const fake = { onmessage: null, onerror: null, onmessageerror: null, q: [], real: null, dead: false,
      postMessage(m, t) { if (this.real) this.real.postMessage(m, t || []); else this.q.push([m, t || []]); },
      terminate() { this.dead = true; if (this.real) this.real.terminate(); } };
    setTimeout(() => {
      if (fake.dead) return;
      const r = new W(url, o);
      r.onmessage = (e) => fake.onmessage && fake.onmessage(e);
      r.onerror = (e) => fake.onerror && fake.onerror(e);
      r.onmessageerror = (e) => fake.onmessageerror && fake.onmessageerror(e);
      fake.real = r;
      for (const [m, t] of fake.q) r.postMessage(m, t);
      fake.q = [];
    }, 5000);
    return fake;
  };
}`;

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
    // the paint worker starts late: what it draws must still show
    { name: 'late-paint-worker', init: LATE_PAINT, viewport: { width: 1280, height: 620 }, dsf: 1.5 },
  ];
  try {
    const browser = await L.launch();
    console.log(`browser: ${L.BROWSER} ${browser.version()}`);
    for (const c of cases) {
      if (only.length && !only.includes(c.name)) continue;
      for (let k = 0; k < REPEAT; k++) await writes(browser, server, REPEAT > 1 ? { ...c, name: `${c.name}#${k + 1}` } : c);
    }
    await browser.close().catch(() => {});
    if (L.BROWSER === 'firefox' && process.env.HW_FIREFOX_VARIANTS) {
      for (const v of VARIANTS) {
        if (only.length && !only.includes(v.name)) continue;
        if (QUICK) continue;                 // (repeats: the plain cases only)
        // A browser that does not come up or never ends must not hold up the rest (Firefox 140
        // with forced-gpu on a runner without a graphics card ran into the job's limit twice).
        let b = null;
        try {
          await withLimit((async () => {
            b = await L.launch({ firefoxUserPrefs: v.prefs });
            await writes(b, server, { name: v.name, oldBrowser: v.oldBrowser, noStorage: v.noStorage, private: v.private });
          })(), 300000, `${v.name}: the case`);
        } catch (e) { L.check(`${v.name}: finished in time`, false, String(e && e.message)); }
        if (b) await withLimit(b.close(), 15000, 'closing the browser').catch(() => {});
      }
    }
  } catch (e) {
    console.error(e); L.check('check ran without exception', false, String(e));
  } finally {
    await server.close();
    await L.closeServers();
  }
  process.exit(L.summary() ? 0 : 1);
})();
