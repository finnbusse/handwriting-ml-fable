// Writing when a worker fails: whatever goes wrong, the person gets the writing (drawn on the
// main thread, laid out there) or a card that says what is wrong, and the diagnostics say what
// happened.  Each fault is put in with an init script that swaps the worker the app asks for
// (paint-worker.js, pen.js, engine/worker.js) for one that fails, never answers, dies on a
// signal or draws nothing; what the person sees is read from screenshots (L.onScreen).
//
//   node tests/web/test_hardening.cjs            (HARDEN_GROUP=1 or 2: one half)
//
// Needs the test model in tests/engine/fixtures (not in git); without it the file is skipped.
const fs = require('fs');
const path = require('path');
const L = require('./lib.cjs');

if (!fs.existsSync(path.join(L.FIX, 'model.json')) || !fs.existsSync(path.join(L.FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; hardening tests not run');
  process.exit(0);
}

const SHEET = 'Liebe Grüße aus dem Urlaub, das Wetter ist herrlich und warm.';
const DOC = 'Liebe Grüße aus dem Urlaub, das Wetter ist herrlich.\n\nWir waren heute schon schwimmen und morgen geht es in die Berge.';

/**
 * An init script that swaps workers: rules [{ file, to?, body?, classic?, module? }] for a
 * worker whose URL ends in `file` ('' for all; module: only { type: 'module' } ones).  to: another
 * URL; body: the script (as a Blob; @ORIGIN@ is the page's origin); classic: started as a
 * classic worker (a module's `export` is then a SyntaxError, as in Firefox before 114).
 * limits: shorter waits (diag.js: limit).
 */
function faults(rules, limits = {}) {
  return `(() => {
    self.HW_TEST_LIMITS = ${JSON.stringify(limits)};
    const Real = window.Worker, rules = ${JSON.stringify(rules)};
    function Swapped(url, opts) {
      const u = String(url);
      for (const r of rules) {
        if (!u.split(/[?#]/)[0].endsWith(r.file) || (r.module && !(opts && opts.type === 'module'))) continue;
        if (r.to) url = new URL(r.to, location.href).href;
        if (r.body) url = URL.createObjectURL(new Blob([r.body.split('@ORIGIN@').join(location.origin)], { type: 'text/javascript' }));
        if (r.classic) opts = Object.assign({}, opts, { type: 'classic' });
        break;
      }
      return new Real(url, opts);
    }
    Swapped.prototype = Real.prototype;
    window.Worker = Swapped;
  })();`;
}
// The real paint worker until the page says "die" (a BroadcastChannel): then the next message
// throws (the worker's error event), or (hang) nothing is answered again, or (step) a drawing
// step fails inside the real worker, which reports it.
const DEATHS = {
  throw: "throw new Error('test: the paint worker dies');",
  hang: 'return;',
  step: "real({ data: { list: [{ op: 'no-such-step', id: e.data.list ? e.data.list[0].id : 'paper' }] } });",
};
const dying = (how) => `import '@ORIGIN@/js/generate/paint-worker.js';
  const real = self.onmessage;
  let dead = false;
  new BroadcastChannel('hw-test').onmessage = (e) => { if (e.data === 'die') dead = true; };
  self.onmessage = (e) => { if (!dead) { real(e); return; } ${DEATHS[how]} };`;
// A paint worker that answers everything, says it has drawn, and draws nothing.
const NEVER_DRAWS = `self.onmessage = (e) => {
  const m = e.data;
  if (m.probe) postMessage({ probed: null });
  else if (m.ask) postMessage(m.look ? { answer: m.ask, parts: Object.fromEntries(m.look.map((id) => [id, [{ n: 500, w: 400, h: 400 }]])) } : { answer: m.ask });
};`;
const SILENT = 'self.onmessage = () => {};';
const die = (page) => page.evaluate(() => new BroadcastChannel('hw-test').postMessage('die'));

const sheet = (page) => page.evaluate(() => { const d = window.__hw.generate.debug(); return { phase: d.phase, strokes: d.page ? d.page.strokes.length : 0, settled: d.settled }; });
const pages = (page) => page.evaluate(() => { const d = window.__hw.generate.pageDebug(); return { phase: d.phase, done: d.done, total: d.total, engaged: d.pen.engaged, paused: d.pen.paused, log: d.pen.log.length, label: d.pen.label }; });
const report = (page) => page.evaluate(() => window.__hw.diag());

/** Nothing written is lost on the Zettel: the ink as it stands against the same sheet drawn
 *  anew, whole (a resize redraws it: view.js), and the paper drawn.  big: pixels where one has
 *  ink and the other none; paper: drawn pixels of the paper canvas. */
const sheetWhole = (page) => page.evaluate(async () => {
  const g = window.__hw.generate;
  const read = (c) => c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  await g.painted();
  const a = read(g.inkCopy());
  window.dispatchEvent(new Event('resize'));
  await g.painted();
  const b = read(g.inkCopy());
  let big = 0, ink = 0;
  for (let j = 3; j < Math.max(a.length, b.length); j += 4) { if (Math.abs((a[j] || 0) - (b[j] || 0)) > 150) big++; if (b[j] > 40) ink++; }
  const lines = document.getElementById('gen-lines');
  const t = Object.assign(document.createElement('canvas'), { width: lines.width, height: lines.height });
  t.getContext('2d').drawImage(lines, 0, 0);
  const p = read(t);
  let paper = 0;
  for (let j = 3; j < p.length; j += 4) if (p[j]) paper++;
  return { big, ink, paper, same: a.length === b.length };
});
/** Nothing written is lost in Seite: page canvas i against the page drawn whole on the main
 *  thread (test_page_mode.cjs: canvasData); big: pixels that differ like ink from paper. */
const pageWhole = (page, i = 0) => page.evaluate(async (k) => {
  await window.__hw.generate.painted();
  const c = document.querySelectorAll('#pg-pages .pg-page canvas')[k];
  const read = (src) => { const t = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height }); t.getContext('2d').drawImage(src, 0, 0); return t.getContext('2d').getImageData(0, 0, src.width, src.height).data; };
  const a = read(c), b = read(window.__hw.generate.pageSnapshot(k));
  let big = 0;
  for (let j = 0; j < a.length; j += 4) if (Math.abs(a[j] - b[j]) + Math.abs(a[j + 1] - b[j + 1]) + Math.abs(a[j + 2] - b[j + 2]) > 150) big++;
  return { w: c.width, h: c.height, big };
}, i);

async function open(browser, server, init, o = {}) {
  const app = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: await L.modelRepo(), init, dsf: 1, viewport: o.viewport || { width: 1280, height: 800 } });
  app.pageErrors = [];
  app.page.on('pageerror', (e) => app.pageErrors.push(String(e)));
  if (o.ready !== false) await app.page.waitForSelector('#gen-work:not([hidden])', { timeout: 60000 });
  return app;
}

/** Writes SHEET on the Zettel; during: called once the pen has started.  Returns what the screen shows. */
async function writeSheet(page, during = null) {
  const blank = await L.onScreen(page, '#gen-paper');
  await page.fill('#gen-text', SHEET);
  await page.click('#gen-write');
  if (during) {
    await L.until(async () => { const s = await sheet(page); return s.settled > 0 || (s.phase === 'idle' && s.strokes > 0); }, 120000, 50);
    await during();
  }
  let s = null;
  await L.until(async () => { s = await sheet(page); return s.phase === 'idle' && s.strokes > 0 && s.settled === s.strokes; }, 120000, 100).catch(() => {});
  await page.evaluate(() => window.__hw.generate.painted());
  await page.waitForTimeout(300);
  const seen = await L.onScreen(page, '#gen-paper');
  return { s, ink: seen.dark - blank.dark };
}

/** Writes DOC in Seite; during(page): called once the pen has started. */
async function writePage(page, during = null) {
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', DOC);
  await page.click('#pg-write');
  if (during) {
    await L.until(async () => (await pages(page)).log > 0, 120000, 50);
    await during();
  }
  let p = null;
  await L.until(async () => { p = await pages(page); return p.phase === 'idle' && p.total > 0 && p.done === p.total && !p.engaged; }, 180000, 150).catch(() => {});
  await page.evaluate(() => window.__hw.generate.painted());
  await page.evaluate(() => { document.getElementById('pg-stage').scrollTop = 0; });
  await page.waitForTimeout(400);
  return { p, screen: await L.onScreen(page, '#pg-pages .pg-page') };
}

async function close(app, name) {
  L.check(`${name}: no uncaught page error`, app.pageErrors.length === 0, app.pageErrors.join(' | ').slice(0, 400));
  if (process.env.HW_SHOTS) await L.shot(app.page, `harden-${name}`).catch(() => {});
  await app.ctx.close();
}

const CASES = {
  // ---- group 1: the paint worker ----
  async baseline(browser, server) {
    const app = await open(browser, server, faults([]));
    const z = await writeSheet(app.page);
    L.check('baseline: Zettel has ink on the screen', z.ink > 200, JSON.stringify(z));
    await app.page.waitForTimeout(1500);       // the arrival check
    const r = await report(app.page);
    L.check('baseline: the worker draws, its frames arrive, no fallback', /Zeichnen: im Hintergrund/.test(r) && /Bilder aus dem Hintergrund kommen an/.test(r), r);
    const pg = await writePage(app.page);
    L.check('baseline: Seite has ink on the screen', pg.screen.dark > 200, JSON.stringify(pg.screen));
    await app.page.waitForTimeout(1500);
    const r2 = await report(app.page);
    L.check('baseline: Seite checked too, still in the worker', /Zeichnen: im Hintergrund/.test(r2) && (r2.match(/Bilder aus dem Hintergrund kommen an/g) || []).length === 2, r2);
    L.check('baseline: nothing remembered', (await app.page.evaluate(() => localStorage.getItem('hw.paintLost'))) === null);
    await close(app, 'baseline');
  },

  async unloadable(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', to: 'js/generate/paint-worker-gone.js' }]));
    const z = await writeSheet(app.page);
    L.check('script not loadable: Zettel ink on the screen', z.ink > 200, JSON.stringify(z));
    const pg = await writePage(app.page);
    L.check('script not loadable: Seite ink on the screen', pg.screen.dark > 200, JSON.stringify(pg));
    const r = await report(app.page);
    L.check('script not loadable: diagnostics say direct, worker error', /Zeichnen: direkt \(Worker-Fehler/.test(r), r);
    await app.page.click('a[data-route="einstellungen"]');
    await app.page.waitForSelector('#v-einstellungen:not([hidden])');
    const shown = (await app.page.textContent('#pt-note')).trim();
    L.check('script not loadable: Einstellungen say it in plain German, no error text', shown === 'Die App zeichnet gerade direkt, weil das Zeichnen im Hintergrund nicht geklappt hat.' && await app.page.isVisible('#pt-note') && !(await app.page.isVisible('#pt-retry')), shown);
    await close(app, 'unloadable');
  },

  async silent(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: SILENT }], { paintProbe: 1000 }));
    const z = await writeSheet(app.page);
    L.check('never answers: Zettel ink on the screen', z.ink > 200, JSON.stringify(z));
    const r = await report(app.page);
    L.check('never answers: diagnostics say direct, no answer', /Zeichnen: direkt \(keine Antwort vom Worker\)/.test(r), r);
    await close(app, 'silent');
  },

  async diesSheet(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: dying('throw') }]));
    const { page } = app;
    let mid = null;
    const z = await writeSheet(page, async () => { mid = await sheet(page); await die(page); });
    L.check('dies in the pen animation (Zettel): it was dying mid-text', mid && mid.phase === 'writing' || (mid && mid.settled < mid.strokes), JSON.stringify(mid));
    L.check('dies in the pen animation (Zettel): the text is written to its end', z.s && z.s.phase === 'idle' && z.s.settled === z.s.strokes, JSON.stringify(z.s));
    L.check('dies in the pen animation (Zettel): ink on the screen', z.ink > 200, JSON.stringify(z));
    const r = await report(page);
    L.check('dies (Zettel): diagnostics say direct, worker error', /Zeichnen: direkt \(Worker-Fehler/.test(r) && /Worker: Zeichnen: .*dies/.test(r), r);
    // what was written stays written: the canvases drawn here equal a full redraw
    const w = await sheetWhole(page);
    L.check('dies (Zettel): nothing lost, the ink equals the sheet drawn whole', w.same && w.big === 0 && w.ink > 1000, JSON.stringify(w));
    L.check('dies (Zettel): the paper is drawn again', w.paper > 1000, JSON.stringify(w));
    await close(app, 'dies-sheet');
  },

  async stepFails(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: dying('step') }]));
    const { page } = app;
    const z = await writeSheet(page, () => die(page));
    L.check('a drawing step throws in the worker: written to its end, ink on the screen', z.s && z.s.settled === z.s.strokes && z.ink > 200, JSON.stringify(z));
    const r = await report(page);
    L.check('a drawing step throws: the worker reports it, diagnostics say so', /Zeichnen: direkt \(Zeichenfehler im Worker: TypeError/.test(r), r);
    const w = await sheetWhole(page);
    L.check('a drawing step throws: nothing lost, ink and paper as drawn whole', w.same && w.big === 0 && w.ink > 1000 && w.paper > 1000, JSON.stringify(w));
    await close(app, 'step-fails');
  },

  async diesPage(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: dying('throw') }]));
    const { page } = app;
    let mid = null;
    const pg = await writePage(page, async () => { mid = await pages(page); await die(page); });
    L.check('dies in the pen (Seite): the pen was writing', mid && mid.engaged, JSON.stringify(mid));
    L.check('dies in the pen (Seite): every piece written, the pen done', pg.p && pg.p.done === pg.p.total && !pg.p.engaged, JSON.stringify(pg.p));
    L.check('dies in the pen (Seite): ink on the screen', pg.screen.dark > 200, JSON.stringify(pg.screen));
    const r = await report(page);
    L.check('dies (Seite): diagnostics say direct', /Zeichnen: direkt \(Worker-Fehler/.test(r), r);
    const w = await pageWhole(page, 0);
    L.check('dies (Seite): nothing lost, the page equals the page drawn whole', w.w > 0 && w.big === 0, JSON.stringify(w));
    await close(app, 'dies-page');
  },

  async diesPaused(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: dying('hang') }], { paintAnswer: 1500 }));
    const { page } = app;
    await page.click('.gen-modes [data-mode="seite"]');
    // (long enough that the pen has begun well before the last piece is written: with a
    // short document every piece was once done by then, and there was nothing to stop)
    await page.fill('#pg-text', [DOC, DOC, DOC, DOC].join('\n\n'));
    await page.click('#pg-write');
    await L.until(async () => (await pages(page)).log > 0, 120000, 50);
    await page.click('#pg-cancel');                          // Anhalten
    await L.until(async () => (await pages(page)).paused, 60000, 100).catch(() => {});
    const held = await pages(page);
    L.check('paused: "Fortsetzen" offered', held.paused && held.label === 'Fortsetzen', JSON.stringify(held));
    await die(page);                                         // it stops answering while paused
    await page.waitForTimeout(200);
    // an open flush resolves once the worker counts as lost
    const t0 = Date.now();
    const flushed = await page.evaluate(() => window.__hw.generate.painted().then(() => true));
    L.check('paused: an open flush resolves when the worker is lost', flushed && Date.now() - t0 < 10000, `${Date.now() - t0} ms`);
    await page.click('#pg-write');                           // Fortsetzen
    let p = null;
    await L.until(async () => { p = await pages(page); return p.phase === 'idle' && p.done === p.total && !p.engaged; }, 180000, 150).catch(() => {});
    L.check('paused, lost, continued: every piece written', p && p.done === p.total && !p.paused, JSON.stringify(p));
    await page.evaluate(() => { document.getElementById('pg-stage').scrollTop = 0; });
    await page.waitForTimeout(400);
    const seen = await L.onScreen(page, '#pg-pages .pg-page');
    L.check('paused, lost, continued: ink on the screen', seen.dark > 200, JSON.stringify(seen));
    const r = await report(page);
    L.check('paused: diagnostics say direct, no answer', /Zeichnen: direkt \(keine Antwort beim Zeichnen\)/.test(r), r);
    const w = await pageWhole(page, 0);
    L.check('paused, lost, continued: nothing lost, the page equals the page drawn whole', w.w > 0 && w.big === 0, JSON.stringify(w));
    await close(app, 'dies-paused');
  },

  async neverDraws(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: NEVER_DRAWS }]));
    const { page } = app;
    const z = await writeSheet(page);
    await L.until(async () => /Bilder kommen nicht an/.test(await report(page)), 15000, 200).catch(() => {});
    await page.evaluate(() => window.__hw.generate.painted());
    await page.waitForTimeout(300);
    const after = await L.onScreen(page, '#gen-paper');
    L.check('draws nothing: before the check the sheet stayed blank (the fault is real)', z.ink < 50, JSON.stringify(z));
    L.check('draws nothing: after the arrival check the ink is on the screen', after.dark > 200 + z.ink, JSON.stringify(after));
    const r = await report(page);
    L.check('draws nothing: diagnostics say direct, frames did not arrive', /Zeichnen: direkt \(Bilder kommen nicht an/.test(r), r);
    L.check('draws nothing: remembered on this device', !!(await page.evaluate(() => localStorage.getItem('hw.paintLost'))));
    await page.reload();
    await page.waitForFunction(() => window.__hwReady).then(() => page.evaluate(() => window.__hwReady));
    const r2 = await report(page);
    L.check('draws nothing: the next visit draws directly from the start', /Zeichnen: direkt \(auf diesem Gerät kamen die Bilder früher nicht an\)/.test(r2), r2);
    await page.click('a[data-route="einstellungen"]');
    await page.waitForSelector('#v-einstellungen:not([hidden])');
    const shown = (await page.textContent('#pt-note')).trim();
    L.check('draws nothing: Einstellungen say why, with "Nochmal versuchen" (Automatisch stays chosen)', /Bilder aus dem Hintergrund nicht ankamen\.$/.test(shown) && !/Automatisch/.test(shown) && await page.isVisible('#pt-retry') && (await page.getAttribute('#pt-list [data-paint="auto"]', 'aria-checked')) === 'true', shown);
    await page.click('#pt-retry');
    L.check('draws nothing: "Nochmal versuchen" forgets it and offers "Neu laden"', (await page.evaluate(() => localStorage.getItem('hw.paintLost'))) === null && await page.isVisible('#pt-reload-btn') && !(await page.isVisible('#pt-retry')));
    await close(app, 'never-draws');
  },

  async neverDrawsPage(browser, server) {
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: NEVER_DRAWS }]));
    const { page } = app;
    const pg = await writePage(page);
    await L.until(async () => /Bilder kommen nicht an/.test(await report(page)), 15000, 200).catch(() => {});
    await page.evaluate(() => window.__hw.generate.painted());
    await page.waitForTimeout(400);
    const after = await L.onScreen(page, '#pg-pages .pg-page');
    L.check('draws nothing (Seite): the arrival check fell back', /Zeichnen: direkt \(Bilder kommen nicht an \(page0#0\)\)/.test(await report(page)), await report(page));
    L.check('draws nothing (Seite): ink on the screen after it', after.dark > 200, JSON.stringify(after));
    await close(app, 'never-draws-page');
  },

  // ---- group 2: layout, engine, setting, diagnostics ----
  async layoutSilent(browser, server) {
    const app = await open(browser, server, faults([{ file: 'pen.js', body: SILENT }], { layout: 1500 }));
    const pg = await writePage(app.page);
    L.check('layout never answers: every piece written', pg.p && pg.p.done === pg.p.total && !pg.p.engaged, JSON.stringify(pg.p));
    L.check('layout never answers: ink on the screen', pg.screen.dark > 200, JSON.stringify(pg.screen));
    const r = await report(app.page);
    L.check('layout never answers: diagnostics say direct', /Layout: direkt \(keine Antwort beim Layout\)/.test(r), r);
    await close(app, 'layout-silent');
  },

  async engineGone(browser, server) {
    const app = await open(browser, server, faults([{ file: 'engine/worker.js', to: 'js/engine/worker-gone.js' }]), { ready: false });
    const { page } = app;
    await page.waitForSelector('#gen-model[data-kind="broken"]:not([hidden])', { timeout: 60000 });
    L.check('engine cannot load: the card says so, with a retry', (await page.textContent('#gm-text')).trim() === 'Das Modell konnte nicht gestartet werden.' && await page.isVisible('#gm-retry'));
    const r = await report(page);
    L.check('engine cannot load: diagnostics note it', /Modell: startet nicht/.test(r) && !/keine Modul-Worker/.test(r) && /Worker: Modell: /.test(r), r);
    await close(app, 'engine-gone');
  },

  async noModules(browser, server) {
    // every module worker fails as in Firefox before 114: the constructor takes it, the script does not run
    const app = await open(browser, server, faults([{ file: '', module: true, body: 'export {}; postMessage(1);', classic: true }]), { ready: false });
    const { page } = app;
    await page.waitForSelector('#gen-model[data-kind="old"]:not([hidden])', { timeout: 60000 });
    const text = (await page.textContent('#gm-text')).trim();
    L.check('no module workers: the card says the browser is too old and what to do', /zu alt/.test(text) && /Firefox auf Version 114 oder neuer/.test(text) && /Chrome oder Edge/.test(text), text);
    L.check('no module workers: no retry offered', !(await page.isVisible('#gm-retry')));
    const r = await report(page);
    L.check('no module workers: diagnostics', /Modell: startet nicht \(keine Modul-Worker\)/.test(r) && /Zeichnen: direkt/.test(r), r);
    await close(app, 'no-modules');
  },

  async direct(browser, server) {
    const app = await open(browser, server, faults([]));
    const { page } = app;
    await page.click('a[data-route="einstellungen"]');
    await page.waitForSelector('#v-einstellungen:not([hidden])');
    L.check('Zeichnen: Automatisch by default', (await page.getAttribute('#pt-list [data-paint="auto"]', 'aria-checked')) === 'true');
    await page.click('#pt-list [data-paint="direct"]');
    L.check('Zeichnen: Direkt chosen, kept', (await page.getAttribute('#pt-list [data-paint="direct"]', 'aria-checked')) === 'true' && (await page.evaluate(() => localStorage.getItem('hw.paint'))) === 'direct');
    L.check('Zeichnen: Direkt at once', (await page.evaluate(() => window.__hw.generate.painter.status.mode)) === 'direct');
    await page.click('a[data-route="schreiben"]');
    const z = await writeSheet(page);
    L.check('Direkt: Zettel ink on the screen', z.ink > 200, JSON.stringify(z));
    await page.reload();
    await page.waitForFunction(() => window.__hwReady).then(() => page.evaluate(() => window.__hwReady));
    L.check('Direkt: the next visit draws directly', /Zeichnen: direkt \(in den Einstellungen gewählt\)/.test(await report(page)));
    await page.click('a[data-route="einstellungen"]');
    await page.click('#pt-list [data-paint="auto"]');
    L.check('Automatisch again: kept, with "Neu laden"', (await page.evaluate(() => localStorage.getItem('hw.paint'))) === null && await page.isVisible('#pt-reload-btn'));
    if (process.env.SHOTS) await page.locator('section[aria-labelledby="g-paint"]').screenshot({ path: path.join(process.env.SHOTS, 'paint-setting.png') });
    await close(app, 'direct');
  },

  async diagnostics(browser, server) {
    // signed in, a writer with a first and a last name, both modes written: what is copied
    // has the facts and none of the person's things
    const WRITER = 'Mariella Beispiel';
    const app = await L.newApp(browser, server, { signedIn: true, hf: await L.modelRepo(), init: faults([]), dsf: 1, writer: WRITER });
    app.pageErrors = [];
    app.page.on('pageerror', (e) => app.pageErrors.push(String(e)));
    const { page, ctx } = app;
    await page.click('a[data-route="schreiben"]');
    await page.waitForSelector('#gen-work:not([hidden])', { timeout: 60000 });
    const z = await writeSheet(page);
    const pg = await writePage(page);
    L.check('Diagnose: written in both modes first', z.ink > 200 && pg.screen.dark > 200, JSON.stringify([z.ink, pg.screen]));
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
    // errors that name the account, the writer, an address and keys: none of it may be copied;
    // the browser's own words stay whole
    await page.evaluate((user) => {
      setTimeout(() => { throw new Error(`test: https://huggingface.co/${user}/x?token=1 failed for ${user} hf_secretvalue123`); });
      setTimeout(() => { throw new Error('test: model for Mariella failed, Bearer abcdefghijklmnopqrstuvwxyz0123'); });
      setTimeout(() => { throw new SyntaxError("Unexpected token 'export'"); });
    }, L.FAKE_USER);
    await page.waitForTimeout(300);
    app.pageErrors.length = 0;                     // (the ones thrown on purpose)
    await page.click('a[data-route="einstellungen"]');
    await page.waitForSelector('#v-einstellungen:not([hidden])');
    await page.click('#dg-copy');
    const text = await page.evaluate(() => navigator.clipboard.readText());
    const version = await page.evaluate(() => self.HW_CONFIG.version);
    L.check('Diagnose: copied as plain text', text === await report(page), text.slice(0, 200));
    L.check('Diagnose: version and painter decision', text.includes(`Handschrift ${version}`) && /Zeichnen: (im Hintergrund|direkt)/.test(text), text);
    L.check('Diagnose: browser, window, layout, model, storage, offline copy', ['Browser:', 'Fenster:', 'Layout:', 'Modell: bereit', 'Speicher: IndexedDB ja, localStorage ja', 'Offline-Kopie:'].every((k) => text.includes(k)), text);
    L.check('Diagnose: the error is there', /Fehler: .*test: x\b/.test(text), text);
    L.check('Diagnose: a browser message stays whole', text.includes("Unexpected token 'export'"), text);
    L.check('Diagnose: no token', !text.includes(L.FAKE_TOKEN) && !text.includes('hf_secretvalue123') && !/hf_[A-Za-z0-9]{4}/.test(text) && !text.includes('abcdefghijklmnop'), text);
    L.check('Diagnose: no user name', !text.includes(L.FAKE_USER), text);
    L.check('Diagnose: no writer name, nor a part of it', !text.includes('Mariella') && !text.includes('Beispiel'), text);
    L.check('Diagnose: no typed text', !['Urlaub', 'Grüße', 'schwimmen', 'Berge'].some((w) => text.includes(w)), text);
    L.check('Diagnose: notes under "Meldungen", with German names', /\nMeldungen:\n/.test(text) && /Zeichnen: im Hintergrund/.test(text.split('Meldungen:')[1] || '') && !/ (painter|engine|pool|layout): /.test(text), text);
    const shown = await page.evaluate(() => [...document.querySelectorAll('#dg-list dt')].map((d) => d.textContent));
    L.check('Diagnose in Einstellungen: only what Technische Werte lacks, then "Meldungen"', shown.slice(0, 5).join() === 'Zeichnen,Layout,Modell,Speicher,Meldungen' && !shown.includes('Browser') && !shown.includes('App'), shown.join());
    // where the clipboard is not allowed: the text in a field, marked
    await page.evaluate(() => {
      navigator.clipboard.writeText = () => Promise.reject(new DOMException('not allowed', 'NotAllowedError'));
      document.execCommand = () => false;
    });
    await page.click('#dg-copy');
    const field = await page.evaluate(() => { const t = document.getElementById('dg-text'); return { shown: !document.getElementById('dg-field').hidden, all: t.selectionStart === 0 && t.selectionEnd === t.value.length && t.value.length > 100, focused: document.activeElement === t, value: t.value }; });
    L.check('Diagnose without a clipboard: the text in a field, marked whole', field.shown && field.all && field.focused && field.value === await report(page), JSON.stringify(field).slice(0, 300));
    await close(app, 'diagnostics');
  },

  async arrivalRace(browser, server) {
    // a new text starts between the worker's look and the page's: no judgement, the next text is checked
    const app = await open(browser, server, faults([]));
    const { page } = app;
    await page.evaluate(() => {
      const p = window.__hw.generate.painter, real = p.verify;
      let once = false;
      p.verify = (ids) => { const r = real(ids); if (!once) { once = true; setTimeout(() => document.getElementById('gen-write').click(), 0); } return r; };
    });
    await page.fill('#gen-text', SHEET);
    await page.click('#gen-write');
    await L.until(async () => (await page.evaluate(() => window.__hw.generate.debug().runs)) >= 2, 120000, 100);
    let s = null;
    await L.until(async () => { s = await sheet(page); return s.phase === 'idle' && s.strokes > 0 && s.settled === s.strokes; }, 120000, 100).catch(() => {});
    await L.until(async () => /Bilder aus dem Hintergrund kommen an/.test(await report(page)), 15000, 200).catch(() => {});
    const r = await report(page);
    L.check('race: the worker kept, the second text checked and arrived', /Zeichnen: im Hintergrund/.test(r) && /Bilder aus dem Hintergrund kommen an/.test(r) && !/Bilder kommen nicht an/.test(r), r);
    L.check('race: nothing remembered', (await page.evaluate(() => localStorage.getItem('hw.paintLost'))) === null);
    await close(app, 'arrival-race');
  },

  async hangsCancel(browser, server) {
    // the worker stops answering in the pen animation and the person cancels: noticed then,
    // not only after the next text
    const app = await open(browser, server, faults([{ file: 'paint-worker.js', body: dying('hang') }], { paintAnswer: 1500 }));
    const { page } = app;
    await page.fill('#gen-text', `${SHEET} ${SHEET} ${SHEET}`);
    await page.click('#gen-write');
    await L.until(async () => (await sheet(page)).settled > 0, 120000, 50);
    await die(page);
    await page.click('#gen-cancel');
    await L.until(async () => /keine Antwort beim Zeichnen/.test(await report(page)), 10000, 200).catch(() => {});
    const r = await report(page);
    L.check('hangs, Abbrechen: noticed without another text', /Zeichnen: direkt \(keine Antwort beim Zeichnen\)/.test(r), r);
    const w = await sheetWhole(page);
    L.check('hangs, Abbrechen: what was written is on the sheet, whole', w.same && w.big === 0 && w.ink > 500, JSON.stringify(w));
    await close(app, 'hangs-cancel');
  },

  async slowPiece(browser, server) {
    // a piece that takes long but whose engine keeps reporting (worker.js: progress): no note
    const app = await open(browser, server, faults([{ file: 'engine/worker.js', body: `import '@ORIGIN@/js/engine/worker.js';
      const real = self.onmessage;
      let slowed = false;
      self.onmessage = (e) => {
        if (!slowed && e.data && e.data.type === 'write') {
          slowed = true;
          const t0 = Date.now();
          const tick = setInterval(() => {
            postMessage({ type: 'progress', id: e.data.id, attempt: 1, steps: 0 });
            if (Date.now() - t0 > 4500) { clearInterval(tick); real(e); }
          }, 100);
          return;
        }
        real(e);
      };` }], { stall: 2000 }));
    const { page } = app;
    await page.evaluate(() => {
      window.__stallSeen = false;
      const n = document.getElementById('gen-note');
      new MutationObserver(() => { if (/kommt nicht voran/.test(n.textContent)) window.__stallSeen = true; }).observe(n, { childList: true, characterData: true, subtree: true, attributes: true });
    });
    const z = await writeSheet(page);
    L.check('slow piece, engine reporting: written, ink on the screen', z.s && z.s.phase === 'idle' && z.s.settled === z.s.strokes && z.ink > 200, JSON.stringify(z));
    L.check('slow piece, engine reporting: no "kommt nicht voran"', !(await page.evaluate(() => window.__stallSeen)) && !/kein Stück fertig/.test(await report(page)));
    await close(app, 'slow-piece');
  },

  async stall(browser, server) {
    // the engine takes the model and then never answers a piece
    const app = await open(browser, server, faults([{ file: 'engine/worker.js', body: `import '@ORIGIN@/js/engine/worker.js';
      const real = self.onmessage;
      self.onmessage = (e) => { if (e.data && e.data.type === 'write') return; real(e); };` }], { stall: 2000 }));
    const { page } = app;
    await page.fill('#gen-text', 'Hallo');
    await page.click('#gen-write');
    await L.until(async () => /kommt nicht voran/.test(await page.textContent('#gen-note')), 15000, 100).catch(() => {});
    L.check('no progress: the note says so', /Das Schreiben kommt nicht voran/.test(await page.textContent('#gen-note')));
    await page.click('#gen-cancel');
    await L.until(async () => (await sheet(page)).phase === 'idle', 15000, 100).catch(() => {});
    L.check('no progress: Abbrechen ends it', (await sheet(page)).phase === 'idle' && await page.isVisible('#gen-write'));
    L.check('no progress: diagnostics note it', /kein Stück fertig/.test(await report(page)));
    await close(app, 'stall');
  },
};

const GROUPS = {
  1: ['baseline', 'unloadable', 'silent', 'diesSheet', 'stepFails', 'diesPage', 'diesPaused', 'neverDraws', 'arrivalRace'],
  2: ['neverDrawsPage', 'hangsCancel', 'layoutSilent', 'engineGone', 'noModules', 'direct', 'diagnostics', 'stall', 'slowPiece'],
};

(async () => {
  const server = await L.start();
  const only = (process.env.HARDEN_ONLY || '').split(',').filter(Boolean);
  const names = only.length ? only : process.env.HARDEN_GROUP ? GROUPS[process.env.HARDEN_GROUP] : [...GROUPS[1], ...GROUPS[2]];
  try {
    const browser = await L.launch();
    for (const n of names) {
      const t0 = Date.now();
      try { await CASES[n](browser, server); } catch (e) { L.check(`${n}: ran without exception`, false, String(e && e.stack ? e.stack : e).slice(0, 500)); }
      console.log(`   (${n}: ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
    await browser.close();
  } catch (e) {
    console.error(e); L.check('ran without exception', false, String(e));
  } finally {
    await server.close();
    await L.closeServers();
  }
  process.exit(L.summary() ? 0 : 1);
})();
