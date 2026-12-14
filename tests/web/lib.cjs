// Shared helpers for the web tests: browser, mocked Hugging Face, pen input via CDP.
const pw = require('playwright');
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { start } = require('./server.cjs');

const SHOTS = path.join(__dirname, 'screenshots');
const SCHEMA = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'docs', 'schema', 'hwline_v1.schema.json'), 'utf8'));
const FAKE_TOKEN = 'hf_test_dummy_token';
const FAKE_USER = 'testwriter';

let results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${name}${!cond && detail ? `  -- ${detail}` : ''}`);
}
function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  return failed.length === 0;
}

/** The browser under test: Chromium, or with HW_BROWSER=firefox | webkit one of the others
 *  (browser_check.cjs; the other test files drive the pen through Chromium's CDP). */
const BROWSER = process.env.HW_BROWSER || 'chromium';
async function launch(opts = {}) {
  if (!pw[BROWSER]) throw new Error(`HW_BROWSER: chromium, firefox or webkit, not ${BROWSER}`);
  return pw[BROWSER].launch(BROWSER === 'chromium' ? { args: ['--disable-gpu'] } : opts);
}

/**
 * New context + page with every huggingface.co request mocked.
 * hfHandler(route, request) may fulfill; anything unhandled gets a 599 abort.
 */
async function newApp(browser, server, opts = {}) {
  const ctx = await browser.newContext({
    viewport: opts.viewport || { width: 1280, height: 800 },
    deviceScaleFactor: opts.dsf || 2,
    colorScheme: opts.colorScheme || 'light',
    serviceWorkers: opts.serviceWorkers || 'block',
    locale: 'de-DE',
    acceptDownloads: true,
  });
  const hfLog = [];
  await ctx.route(/^https:\/\/([a-z0-9-]+\.)?huggingface\.co\//, async (route, request) => {
    const entry = { method: request.method(), url: request.url(), headers: request.headers(), body: request.postData() };
    hfLog.push(entry);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': '*' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (opts.hf) {
      const r = await opts.hf(entry);
      if (r === 'abort') return route.abort('internetdisconnected');
      if (r) return route.fulfill({ status: r.status, headers: Object.assign({ 'content-type': 'application/json' }, cors, r.headers || {}), body: r.body === undefined ? '{}' : (typeof r.body === 'string' || Buffer.isBuffer(r.body) ? r.body : JSON.stringify(r.body)) });
    }
    return route.abort('connectionrefused');
  });
  if (opts.routes) await opts.routes(ctx);      // more mocked hosts, set up before the page loads
  // HW_KERNEL=wasm: every test runs with "Rechenkern: Schnell" chosen (as kept from an earlier visit)
  if (process.env.HW_KERNEL) await ctx.addInitScript(`if (!localStorage.getItem('hw.kernel')) localStorage.setItem('hw.kernel', ${JSON.stringify(process.env.HW_KERNEL)});`);
  if (opts.init) await ctx.addInitScript(opts.init);
  if (opts.signedIn) {
    await ctx.addInitScript(([token, name]) => {
      if (!localStorage.getItem('hw.auth')) localStorage.setItem('hw.auth', JSON.stringify({ token, name, source: 'token', expiresAt: null }));
    }, [FAKE_TOKEN, FAKE_USER]);
  }
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const cdp = BROWSER === 'chromium' ? await ctx.newCDPSession(page) : null;
  await page.goto(opts.url || server.url + (opts.hash || ''));
  // (HW_NO_READY: an app whose start-up never finishes is still looked at, once its views stand)
  if (process.env.HW_NO_READY) await page.waitForFunction(() => window.__hw && window.__hw.generate);
  else await page.waitForFunction(() => window.__hwReady).then(() => page.evaluate(() => window.__hwReady));
  if (opts.writer) await setWriter(page, opts.writer);
  return { ctx, page, cdp, hfLog, errors };
}

/** First-run flow: type a name on the start screen and begin. Ends on the capture screen. */
async function setWriter(page, name) {
  await page.waitForSelector('#v-start:not([hidden])');
  await page.fill('#start-writer', name);
  await page.click('#start-go');
  await page.waitForSelector('#cap[data-state="write"]');
}

/** Switch to another person through the settings (known or new), then back to the capture screen. */
async function switchWriter(page, name) {
  await page.click('a[data-route="einstellungen"]');
  await page.waitForSelector('#v-einstellungen:not([hidden])');
  const known = await page.$(`#wr-list .choice:has-text("${name}")`);
  if (known) await known.click();
  else { await page.click('#wr-add'); await page.fill('#wr-input', name); await page.click('#wr-ok'); }
  await page.waitForTimeout(150);
  await page.click('a[data-route="erfassen"]');
  await page.waitForSelector('#cap[data-state="write"]');
}

/** Pen helper. Coordinates are viewport CSS px. Timestamps spaced like a 480 Hz pen. */
const pens = new WeakMap();
function pen(cdp) {
  if (pens.has(cdp)) return pens.get(cdp);   // one clock per page: timestamps never run backwards
  let clock = Date.now() / 1000;
  const send = (type, x, y, extra = {}) => {
    clock += 0.0021;
    return cdp.send('Input.dispatchMouseEvent', Object.assign({
      type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
      pointerType: 'pen', force: 0.5, tiltX: 0, tiltY: 20, twist: 0, timestamp: clock,
    }, extra));
  };
  const api = {
    /** points: [[x,y,pressure], ...]; first = down, last = up position (not stored). */
    async stroke(points, extra = {}) {
      const [x0, y0, p0] = points[0];
      await send('mousePressed', x0, y0, Object.assign({ force: p0 === undefined ? 0.5 : p0 }, extra));
      for (let i = 1; i < points.length - 1; i++) {
        const [x, y, p] = points[i];
        await send('mouseMoved', x, y, Object.assign({ force: p === undefined ? 0.5 : p }, extra));
      }
      const [xe, ye] = points[points.length - 1];
      await send('mouseReleased', xe, ye, Object.assign({ force: 0 }, extra));
      clock += 0.12;   // pen lifted between strokes
    },
    /** One contact in steps, for checks while the pen is down: hold() presses, then moves; lift() releases. */
    async hold(points, extra = {}) {
      for (const [x, y, p] of points) {
        await send(api.at ? 'mouseMoved' : 'mousePressed', x, y, Object.assign({ force: p === undefined ? 0.5 : p }, extra));
        api.at = [x, y];
      }
    },
    async lift(extra = {}) {
      const [x, y] = api.at;
      api.at = null;
      await send('mouseReleased', x, y, Object.assign({ force: 0 }, extra, { buttons: 0 }));
      clock += 0.12;
    },
    async touchTap(x, y) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    },
  };
  pens.set(cdp, api);
  return api;
}

/** A small glyph-like stroke (loop) starting at (x, y). */
function glyph(x, y, n = 10, h = 28, w = 18) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI * 1.6;
    pts.push([x + w * 0.5 * (1 - Math.cos(a)) + i * 0.137, y - h * 0.5 * Math.sin(a) - i * 0.051, 0.3 + 0.03 * i]);
  }
  return pts;
}

async function canvasRect(page) {
  return page.evaluate(() => { const r = document.getElementById('cap-canvas').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; });
}

/** Wait out the 300 ms button guard and the 250 ms double-activation guard. */
const settle = (page) => page.waitForTimeout(600);

/** Poll an async condition (page.waitForFunction does not await promises). */
async function until(fn, timeout = 10000, every = 50) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, every));
  }
}

async function lines(page) {
  return page.evaluate(() => window.__hw.store.allLines());
}

/** Minimal JSON-Schema check for the keywords used in hwline_v1.schema.json. */
function schemaErrors(value, schema = SCHEMA, at = '$') {
  const errs = [];
  const typeOk = (t, v) => (t === 'object' ? v !== null && typeof v === 'object' && !Array.isArray(v)
    : t === 'array' ? Array.isArray(v) : t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && Number.isFinite(v)
      : t === 'null' ? v === null : typeof v === t);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(t, value))) { errs.push(`${at}: type ${JSON.stringify(schema.type)}`); return errs; }
  }
  if ('const' in schema && value !== schema.const) errs.push(`${at}: const ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at}: enum ${JSON.stringify(schema.enum)}`);
  if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at}: minimum`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errs.push(`${at}: minItems`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errs.push(`${at}: maxItems`);
    if (schema.items) value.forEach((v, i) => errs.push(...schemaErrors(v, schema.items, `${at}[${i}]`)));
  } else if (value && typeof value === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errs.push(`${at}.${k}: required`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (k in value) errs.push(...schemaErrors(value[k], s, `${at}.${k}`));
  }
  return errs;
}

async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

// ---- the screen and a model repo (browser_check.cjs, test_hardening.cjs) ----

const zlib = require('zlib');
const http = require('http');
const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
const REPO = `/${FAKE_USER}/handwriting-fable-model/resolve/main/`;
const closers = [];
/** Closes the servers modelRepo() started. */
async function closeServers() { for (const c of closers.splice(0)) await c(); }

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

/** The model repo as a mock (the test model in tests/engine/fixtures); model.bin is
 *  redirected to another host, as Hugging Face does.  Returns the hf handler of newApp. */
async function modelRepo() {
  const BIN = fs.readFileSync(path.join(FIX, 'model.bin'));
  const MAN = JSON.parse(fs.readFileSync(path.join(FIX, 'model.json'), 'utf8'));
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
    if (u.pathname === '/api/whoami-v2') return { status: 200, body: { name: FAKE_USER } };
    if (!u.pathname.startsWith(REPO)) return null;
    const file = u.pathname.slice(REPO.length);
    if (file === 'model.json') return { status: 200, body: JSON.stringify(MAN) };
    if (file === 'trained_on.json') return { status: 200, body: { date: '2026-11-20', lines: 100 } };
    // (WebKit's driver cannot answer with a redirect: there the file comes straight away)
    if (file === 'model.bin') return BROWSER === 'webkit' ? { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: BIN } : { status: 302, headers: { location: `${cdn}/repos/ab/cd/model.bin?download=true` }, body: '' };
    return { status: 404 };
  };
}

module.exports = { png, onScreen, modelRepo, closeServers, FIX, BROWSER, setWriter, switchWriter, until, assert, launch, start, newApp, pen, glyph, canvasRect, settle, lines, schemaErrors, shot, check, summary, FAKE_TOKEN, FAKE_USER, SHOTS };
