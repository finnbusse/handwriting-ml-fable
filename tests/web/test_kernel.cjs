// "Rechenkern" in Einstellungen: the choice and where it is kept, "Tempo messen", the
// fallback to JavaScript with its reason (no SIMD, kernel.wasm missing or cut off, a failed
// self-check), switching while a text is being written, two tabs, a measuring worker that
// dies, a pool where only some engines run the kernel, and the kernel offline.
// Needs the small test model in tests/engine/fixtures (not in git); without it the file is skipped.
// SHOTS=<dir>: screenshots of the section go there (not into tests/web/screenshots).
const fs = require('fs');
const path = require('path');
const http = require('http');
const L = require('./lib.cjs');

const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
if (!fs.existsSync(path.join(FIX, 'model.json')) || !fs.existsSync(path.join(FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; Rechenkern tests not run');
  process.exit(0);
}
const BIN = fs.readFileSync(path.join(FIX, 'model.bin'));
const MAN = JSON.parse(fs.readFileSync(path.join(FIX, 'model.json'), 'utf8'));
const REPO = `/${L.FAKE_USER}/handwriting-fable-model/resolve/main/`;
const ENGINE = path.resolve(__dirname, '..', '..', 'web', 'js', 'engine');
const KERNEL_JS = fs.readFileSync(path.join(ENGINE, 'kernel.js'), 'utf8');
const WASM = fs.readFileSync(path.join(ENGINE, 'kernel.wasm'));
const WORKER_JS = fs.readFileSync(path.join(ENGINE, 'worker.js'), 'utf8');

const closers = [];
async function modelRepo() {
  const st = { offline: false };
  const srv = http.createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    res.writeHead(200, Object.assign({ 'content-type': 'application/octet-stream', 'content-length': BIN.length }, cors));
    res.end(BIN);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  const cdn = `http://127.0.0.1:${srv.address().port}`;
  st.handler = async (req) => {
    if (st.offline) return 'abort';
    const u = new URL(req.url);
    if (u.pathname === '/api/whoami-v2') return { status: 200, body: { name: L.FAKE_USER } };
    if (!u.pathname.startsWith(REPO)) return null;
    const file = u.pathname.slice(REPO.length);
    if (file === 'model.json') return { status: 200, body: JSON.stringify(MAN) };
    if (file === 'trained_on.json') return { status: 200, body: { date: '2026-11-20', lines: 100 } };
    if (file === 'model.bin') return { status: 302, headers: { location: `${cdn}/m/model.bin` }, body: '' };
    return { status: 404 };
  };
  return st;
}

const ready = (page) => page.waitForSelector('#gen-work:not([hidden])', { timeout: 30000 });
const counts = (page) => page.evaluate(async () => (await import('./js/generate/engine-client.js')).piecesByKernel());
const zettelIdle = (page) => L.until(async () => (await page.evaluate(() => window.__hw.generate.debug().phase)) === 'idle', 90000, 100);
async function writeZettel(page, text) {
  await page.fill('#gen-text', text);
  await page.click('#gen-write');
  await page.waitForTimeout(200);
  await zettelIdle(page);
}
const settings = async (page) => { await page.click('a[data-route="einstellungen"]'); await page.waitForSelector('#v-einstellungen:not([hidden])'); await page.waitForTimeout(150); };
const schreiben = async (page) => { await page.click('a[data-route="schreiben"]'); await ready(page); };
const checked = (page) => page.evaluate(() => [...document.querySelectorAll('#kn-list [data-kernel]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.kernel).join());
const note = async (page) => ((await page.isVisible('#kn-note')) ? (await page.textContent('#kn-note')).trim() : '');
const snap = async (page, name) => {
  if (!process.env.SHOTS) return;
  fs.mkdirSync(process.env.SHOTS, { recursive: true });
  await page.locator('section[aria-labelledby="g-kernel"]').screenshot({ path: path.join(process.env.SHOTS, `kernel-${name}.png`) });
};
const noErrors = (errors) => errors.filter((e) => !/Failed to load resource|ERR_|kernel\.wasm|differs from JavaScript|no WebAssembly SIMD/.test(e));
const kernelSource = (from, to) => async (ctx) => {
  await ctx.route(/\/js\/engine\/kernel\.js$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: KERNEL_JS.replace(from, to) }));
};
// a choice kept from an earlier visit (an init script runs on every load: it only fills an empty slot)
const stored = (kind) => `if (!localStorage.getItem('hw.kernel')) localStorage.setItem('hw.kernel', '${kind}');`;

async function choiceAndSpeed(browser, server) {
  const repo = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler });
  await ready(page);
  await settings(page);
  L.check('default: Bisher chosen, Schnell offered, no note', (await checked(page)) === 'js' && !(await page.isDisabled('#kn-list [data-kernel="wasm"]')) && (await note(page)) === '');
  await snap(page, 'default');
  await schreiben(page);
  await writeZettel(page, 'Liebe Grüße');
  let c = await counts(page);
  L.check('Bisher: the pieces are written with JavaScript', c.js > 0 && c.wasm === 0, JSON.stringify(c));

  await settings(page);
  await page.click('#kn-list [data-kernel="wasm"]');
  L.check('Schnell chosen: marked, kept on the device', (await checked(page)) === 'wasm' && (await page.evaluate(() => localStorage.getItem('hw.kernel'))) === 'wasm');
  const t0 = Date.now();
  await page.click('#kn-measure');
  L.check('Tempo messen: busy while it measures', (await page.isDisabled('#kn-measure')) && /Misst/.test(await page.textContent('#kn-speed')));
  await L.until(async () => !(await page.isDisabled('#kn-measure')), 60000, 100);
  const speed = (await page.textContent('#kn-speed')).trim();
  const m = speed.match(/^Bisher ([\d ]+) · Schnell ([\d ]+) Schritte\/s \((\d+,\d)-mal\)$/);
  L.check('Tempo messen: steps a second of both and the ratio', !!m && +m[2].replace(/ /g, '') > +m[1].replace(/ /g, ''), speed);
  console.log(`     ${speed} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  await snap(page, 'measured');

  await schreiben(page);
  await writeZettel(page, 'Viele Grüße aus Köln');
  c = await counts(page);
  L.check('Schnell: the next text is written with WebAssembly', c.wasm > 0, JSON.stringify(c));
  await page.reload();
  await page.waitForFunction(() => window.__hwReady);
  await ready(page);
  await settings(page);
  L.check('reload: Schnell still chosen', (await checked(page)) === 'wasm');
  L.check('Technische Werte: the kernel in use', /Rechenkern/.test(await page.textContent('#diag')));
  await schreiben(page);
  await writeZettel(page, 'Guten Morgen');
  c = await counts(page);
  L.check('reload: written with WebAssembly at once', c.wasm > 0 && c.js === 0, JSON.stringify(c));
  L.check('no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

async function switchWhileWriting(browser, server) {
  const repo = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.waitForTimeout(300);
  const text = 'Ahorn Birke Eiche Esche Linde Ulme Weide Pappel Kiefer Fichte Tanne Buche Erle Hasel Eibe Kirsche Apfel Birne'.split(' ').join('\n');
  await page.fill('#pg-text', text);
  await page.click('#pg-write');
  await L.until(async () => (await counts(page)).js >= 2, 60000, 50);
  await settings(page);
  await page.click('#kn-list [data-kernel="wasm"]');       // while the pages are being written
  await schreiben(page);
  const busy = (await page.evaluate(() => window.__hw.generate.pageDebug().phase)) === 'writing';
  await L.until(async () => (await page.evaluate(() => window.__hw.generate.pageDebug().phase)) === 'idle', 180000, 150);
  const c1 = await counts(page);
  L.check('switched while writing: the text finishes with the kernel it started with', busy && c1.wasm === 0 && c1.js >= text.split('\n').length, JSON.stringify(c1));
  L.check('switched while writing: every piece written', !/schiefgegangen/.test(await page.textContent('#pg-note')), await page.textContent('#pg-note'));
  // right after: the engines start anew with the choice before the next text
  await page.fill('#pg-text', 'Wald und Wiese');
  await page.click('#pg-write');
  await page.waitForTimeout(300);
  await L.until(async () => (await page.evaluate(() => window.__hw.generate.pageDebug().phase)) === 'idle', 120000, 150);
  const c2 = await counts(page);
  L.check('the next text: written with the new choice', c2.wasm > 0 && c2.js === c1.js, JSON.stringify([c1, c2]));
  L.check('no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

async function fallback(browser, server, name, routes, reason) {
  const repo = await modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler, init: stored('wasm'), routes });
  await ready(page);
  await writeZettel(page, 'Liebe Grüße');
  const c = await counts(page);
  L.check(`${name}: written with JavaScript`, c.js > 0 && c.wasm === 0, JSON.stringify(c));
  await settings(page);
  await L.until(async () => (await note(page)) !== '', 5000, 50).catch(() => {});
  const n = await note(page);
  L.check(`${name}: Schnell not available, with the reason`, n === `Schnell ist auf diesem Gerät nicht verfügbar: ${reason}.` && (await page.isDisabled('#kn-list [data-kernel="wasm"]')) && (await checked(page)) === 'js', n);
  await page.click('#kn-measure');
  await L.until(async () => !(await page.isDisabled('#kn-measure')), 60000, 100);
  const speed = (await page.textContent('#kn-speed')).trim();
  L.check(`${name}: Tempo messen measures Bisher alone`, /^Bisher [\d ]+ Schritte\/s · Schnell nicht verfügbar$/.test(speed), speed);
  await snap(page, name.replace(/\W+/g, '-'));
  L.check(`${name}: no page errors`, noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// A choice made in another tab: shown there without a reload, its next text written with it.
async function twoTabs(browser, server) {
  const repo = await modelRepo();
  const { page: a, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler });
  await ready(a);
  await writeZettel(a, 'Liebe Grüße');
  await settings(a);
  const b = await ctx.newPage();
  await b.goto(server.url + '#/einstellungen');
  await b.waitForFunction(() => window.__hwReady);
  await b.click('#kn-list [data-kernel="wasm"]');
  await L.until(async () => (await checked(a)) === 'wasm', 5000, 50).catch(() => {});
  L.check('two tabs: the other tab shows the new choice without a reload', (await checked(a)) === 'wasm');
  await b.close();
  await schreiben(a);
  const c0 = await counts(a);
  await writeZettel(a, 'Viele Grüße');
  const c1 = await counts(a);
  L.check('two tabs: its next text is written with it', c1.wasm > c0.wasm && c1.js === c0.js, JSON.stringify([c0, c1]));
  L.check('two tabs: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

// The worker of "Tempo messen" fails while it measures: the button comes back with a short line.
async function benchDies(browser, server, name, instead) {
  const repo = await modelRepo();
  const routes = (ctx) => ctx.route(/\/js\/engine\/worker\.js$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript',
    body: WORKER_JS.replace("self.postMessage({ type: 'bench', ...bench() })", instead) }));
  const { page, ctx } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler, routes });
  await ready(page);
  await settings(page);
  const t0 = Date.now();
  await page.click('#kn-measure');
  await L.until(async () => !(await page.isDisabled('#kn-measure')), 60000, 200).catch(() => {});
  const line = (await page.textContent('#kn-speed')).trim();
  L.check(`Tempo messen, ${name}: the button comes back, the line says it could not measure`, !(await page.isDisabled('#kn-measure')) && line === 'Das Messen hat nicht geklappt.', `${line} after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await ctx.close();
}

// Two engines asked for the kernel, one fell back for memory: Schnell stays chosen, the note says how it is.
async function partOfPool(browser, server) {
  const repo = await modelRepo();
  const routes = async (ctx) => {
    await ctx.route(/\/js\/engine\/worker\.js\?short$/, (route) => route.fulfill({ status: 200, contentType: 'application/javascript',
      body: WORKER_JS.replace('try { kernel = await loadKernel(model);', "try { throw Object.assign(new Error('short of memory'), { reason: 'memory' });") }));
    await ctx.route(/\/fx\/model\.(json|bin)$/, (route) => route.fulfill({ status: 200, body: route.request().url().endsWith('json') ? JSON.stringify(MAN) : BIN }));
  };
  const { page, ctx } = await L.newApp(browser, server, { hash: '#/einstellungen', signedIn: true, hf: repo.handler, init: stored('wasm'), routes });
  const st = await page.evaluate(async () => {
    const c = await import('./js/generate/engine-client.js');
    const man = await (await fetch('fx/model.json')).json(), buf = await (await fetch('fx/model.bin')).arrayBuffer();
    window.__eng = [c.createEngine(man, buf, { kernel: 'wasm', follow: false }),
      c.createEngine(man, buf, { kernel: 'wasm', follow: false, workerUrl: new URL('js/engine/worker.js?short', location.href) })];
    await Promise.all(window.__eng.map((e) => e.ready));
    return { status: await c.kernelStatus(), kernels: window.__eng.map((e) => e.kernel) };
  });
  L.check('part of a pool: still available, the part counted', st.status.ok && st.status.part && st.status.part.wasm === 1 && st.status.part.of === 2 && st.status.part.reason === 'memory' && st.kernels.join() === 'wasm,js', JSON.stringify(st));
  await L.until(async () => (await note(page)) !== '', 5000, 50).catch(() => {});
  const n = await note(page);
  L.check('part of a pool: Schnell chosen, the note says so in one sentence', n === 'Schnell rechnet nur auf 1 von 2 Kernen, die übrigen mit Bisher: zu wenig Speicher.' && (await checked(page)) === 'wasm', n);
  await page.evaluate(() => window.__eng[1].terminate());
  await L.until(async () => (await note(page)) === '', 5000, 50).catch(() => {});
  L.check('part of a pool: the note goes with the engine that fell back', (await note(page)) === '');
  await page.evaluate(() => window.__eng[0].terminate());
  await ctx.close();
}

async function offline(browser, server) {
  const repo = await modelRepo();
  const { page, ctx } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf: repo.handler, serviceWorkers: 'allow', init: stored('wasm') });
  await ready(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.waitForFunction(() => window.__hwReady);
  await ready(page);
  L.check('offline: the page is controlled by the service worker', await page.evaluate(() => !!navigator.serviceWorker.controller));
  repo.offline = true;
  await ctx.setOffline(true);
  await page.reload();
  await page.waitForFunction(() => window.__hwReady);
  await ready(page);
  await writeZettel(page, 'Ohne Netz');
  const c = await counts(page);
  L.check('offline: written with WebAssembly, kernel.wasm from the cache', c.wasm > 0 && c.js === 0, JSON.stringify(c));
  await settings(page);
  L.check('offline: Schnell available', (await note(page)) === '' && (await checked(page)) === 'wasm');
  await ctx.setOffline(false);
  await ctx.close();
}

(async () => {
  const server = await L.start();
  const browser = await L.launch();
  try {
    await choiceAndSpeed(browser, server);
    await switchWhileWriting(browser, server);
    await fallback(browser, server, 'no SIMD', kernelSource('export function simdSupported() {', 'export function simdSupported() { return false;'), 'dieser Browser kann kein WebAssembly SIMD');
    await fallback(browser, server, 'kernel.wasm missing', (ctx) => ctx.route(/kernel\.wasm$/, (r) => r.fulfill({ status: 404, body: 'not found' })), 'die Datei lässt sich nicht laden');
    await fallback(browser, server, 'kernel.wasm cut off', (ctx) => ctx.route(/kernel\.wasm$/, (r) => r.fulfill({ status: 200, contentType: 'application/wasm', body: WASM.subarray(0, WASM.length >> 1) })), 'die Datei lässt sich nicht laden');
    await fallback(browser, server, 'self-check fails', kernelSource('CHECK_LIMIT = 1e-3', 'CHECK_LIMIT = -1'), 'die Selbstprüfung ist fehlgeschlagen');
    await twoTabs(browser, server);
    await benchDies(browser, server, 'an error', "(() => { throw new Error('bench broke'); })()");
    await benchDies(browser, server, 'the worker gone', 'self.close()');
    await partOfPool(browser, server);
    await offline(browser, server);
  } catch (e) {
    console.error(e);
    L.check('no exception', false, String(e && e.stack || e));
  } finally {
    await browser.close();
    for (const c of closers) await c();
    await server.close();
  }
  process.exit(L.summary() ? 0 : 1);
})();
