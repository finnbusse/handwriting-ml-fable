// Seite: "PDF herunterladen" and "Teilen" (page-view.js, pdf.js).  The file is made page by
// page while the tool tapped counts the pages, one file at a time, kept for the other tool;
// sharing with one tap where the PDF is made quickly, "PDF teilen" for a second tap where it
// took longer than the tap's activation lasts, and a file too large to share sent to the
// download.  Headless Chromium has no navigator.share: an init script stands in for it and
// does what Chromium does (it refuses without the tap's activation, or above the share
// limit), and can slow down the compression of every page (a slow phone).
// Needs the small test model in tests/engine/fixtures (not in git); without it the file is skipped.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const L = require('./lib.cjs');

if (!fs.existsSync(path.join(L.FIX, 'model.json')) || !fs.existsSync(path.join(L.FIX, 'model.bin'))) {
  console.log('SKIP: tests/engine/fixtures has no model.json / model.bin; PDF share tests not run');
  process.exit(0);
}

// navigator.share as Chromium answers it, each call recorded with the tap's activation at the
// moment of the call; CompressionStream counted (one per page of a PDF) and, with
// window.__slowPdf set, every page's compression waiting that many ms.  The page also notes
// what both tools show at every change (window.__tools): while a slow file is made the test
// must not look itself, as Playwright's page.evaluate counts as a user gesture and would
// renew the tap's activation (page.waitForFunction polls inside the page and does not).
const INIT = `(() => {
  window.__share = []; window.__cs = 0; window.__slowPdf = 0; window.__tools = [];
  const look = (b) => ({ text: [...b.children].filter((c) => c.tagName === 'SPAN' && getComputedStyle(c).display !== 'none').map((c) => c.textContent).join(' ').trim(), label: b.getAttribute('aria-label'), disabled: b.disabled });
  addEventListener('DOMContentLoaded', () => {
    const share = document.getElementById('pg-share'), pdf = document.getElementById('pg-pdf');
    if (!share || !pdf) return;
    const mo = new MutationObserver(() => window.__tools.push({ share: look(share), pdf: look(pdf) }));
    for (const b of [share, pdf]) mo.observe(b, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  const max = () => (self.HW_TEST_LIMITS && self.HW_TEST_LIMITS.shareBytes) || 50 * 1024 * 1024;
  navigator.canShare = (d) => !!(d && Array.isArray(d.files));
  navigator.share = async (d) => {
    const active = navigator.userActivation ? navigator.userActivation.isActive : null;
    const f = d.files[0];
    const bytes = new Uint8Array(await f.arrayBuffer());
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map((v) => v.toString(16).padStart(2, '0')).join('');
    window.__share.push({ active, name: f.name, type: f.type, size: f.size, title: d.title, hash, head: String.fromCharCode(...bytes.slice(0, 5)) });
    if (!active) throw new DOMException('Must be handling a user gesture to perform a share request.', 'NotAllowedError');
    if (f.size > max()) throw new DOMException('Files too large to share.', 'NotAllowedError');
  };
  const CS = window.CompressionStream;
  window.CompressionStream = function (format) {
    window.__cs++;
    const cs = new CS(format), ms = window.__slowPdf;
    if (!ms) return cs;
    let first = true;
    const slow = new TransformStream({ async transform(chunk, ctl) { if (first) { first = false; await new Promise((r) => setTimeout(r, ms)); } ctl.enqueue(chunk); } });
    return { writable: cs.writable, readable: cs.readable.pipeThrough(slow) };
  };
})();`;

// Two pages from a handful of pieces: a letter with a page break ({seite}).
const LETTER = 'Liebe Anna,\nvielen Dank für die Blumen.\n{seite}\nViele Grüße\nBen';

const ready = (page) => page.waitForSelector('#gen-work:not([hidden])', { timeout: 30000 });
const dbg = (page) => page.evaluate(() => window.__hw.generate.pageDebug());
const idle = (page, timeout = 240000) => L.until(async () => { const d = await dbg(page); return d.phase === 'idle' && d.rewriting.length === 0 && !d.pen.engaged; }, timeout, 250);
const noErrors = (errors) => errors.filter((e) => !/Failed to load resource|ERR_/.test(e));
const openStyle = async (page) => { if (!(await page.isVisible('#gen-style'))) await page.click('#gen-style-btn'); };
const pick = async (page, key, value) => { await openStyle(page); await page.click(`.gen-choice[data-k="${key}"][data-v="${value}"]`); await page.waitForTimeout(150); await page.click('#gen-style-btn'); };
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** The words a tool shows (its state while a PDF is made, or its own), its name, whether it is off. */
const tool = (page, id) => page.evaluate((k) => {
  const b = document.getElementById(k);
  const shown = [...b.children].filter((c) => c.tagName === 'SPAN' && getComputedStyle(c).display !== 'none').map((c) => c.textContent).join(' ');
  return { text: shown.trim(), label: b.getAttribute('aria-label'), disabled: b.disabled };
}, id);
const shared = (page) => page.evaluate(() => window.__share.slice());
/** Waits, without a user gesture, until "PDF teilen" stands or the file is shared; then what the tools showed meanwhile. */
const quietly = async (page, n) => {
  await page.waitForFunction((k) => document.getElementById('pg-share').getAttribute('aria-label') === 'PDF teilen' || window.__share.length > k, n, { timeout: 40000, polling: 100 }).catch(() => {});
  return page.evaluate(() => window.__tools.splice(0));
};
const made = (page) => page.evaluate(() => window.__cs);

async function share(browser, server) {
  const hf = await L.modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: INIT });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  await idle(page);
  const d0 = await dbg(page);
  L.check('a letter of two pages, written', d0.pages === 2 && d0.placed === d0.total && d0.total >= 4, JSON.stringify([d0.pages, d0.placed, d0.total]));
  L.check('Teilen is offered where files can be shared', await page.isVisible('#pg-share') && await page.isEnabled('#pg-share'));
  const pages = d0.pages;
  const downloads = [];
  page.on('download', (d) => downloads.push(d));
  const download = async () => { const n = downloads.length; await page.click('#pg-pdf'); await L.until(() => downloads.length > n, 30000, 50); const d = downloads[downloads.length - 1]; return { name: d.suggestedFilename(), data: fs.readFileSync(await d.path()) }; };

  // ---- one tap: made quickly, shared at once ----
  let cs = await made(page);
  await page.click('#pg-share');
  await L.until(async () => (await shared(page)).length === 1, 30000, 50).catch(() => {});
  let s = await shared(page);
  const one = s[0] || {};
  L.check('one tap: shared at once, with the tap\'s activation', s.length === 1 && one.active === true, JSON.stringify(s));
  L.check('one tap: a PDF named with the date, the title of the text', /^handschrift-\d{4}-\d\d-\d\d\.pdf$/.test(one.name) && one.type === 'application/pdf' && one.head === '%PDF-' && /Liebe Anna/.test(one.title || ''), JSON.stringify(one));
  L.check('one tap: made once, a page at a time', (await made(page)) - cs === pages, String((await made(page)) - cs));
  let t = await tool(page, 'pg-share');
  L.check('one tap: "Teilen" again afterwards, on', t.label === 'Teilen' && !t.disabled && !(await tool(page, 'pg-pdf')).disabled, JSON.stringify(t));
  cs = await made(page);
  const dl1 = await download();
  L.check('the download takes the file just shared: the same bytes, not made again', sha(dl1.data) === one.hash && dl1.name === one.name && (await made(page)) === cs, JSON.stringify([dl1.name, dl1.data.length, one.size]));

  // ---- a slow PDF: no share without the activation, "PDF teilen" for the next tap ----
  await pick(page, 'pen', 'fueller');              // another look: the file is made anew
  await page.evaluate(() => { window.__slowPdf = 4000; window.__tools = []; });
  cs = await made(page);
  const tapped = Date.now();
  await page.click('#pg-share');
  const seen = await quietly(page, 1);
  const took = Date.now() - tapped;
  const during = seen.find((x) => /^PDF … 1 \/ 2$/.test(x.share.text));
  L.check('slow: the tool tapped counts the pages, both tools wait', !!during && during.share.disabled && during.pdf.disabled && /PDF herunterladen/.test(during.pdf.text), JSON.stringify(during || seen.slice(-4)));
  s = await shared(page);
  t = await tool(page, 'pg-share');
  L.check('slow: made in more than the 5 s a tap counts', took > 6000, String(took));
  L.check('slow: not shared without the activation', s.length === 1, JSON.stringify(s.slice(1)));
  L.check('slow: "PDF teilen" ready for the next tap, on', t.label === 'PDF teilen' && t.text === 'PDF teilen' && !t.disabled, JSON.stringify(t));
  L.check('slow: the toast says to tap again', /PDF teilen/.test(await page.textContent('#toast')), await page.textContent('#toast'));
  cs = await made(page);
  await page.click('#pg-share');
  await L.until(async () => (await shared(page)).length === 2, 10000, 50).catch(() => {});
  s = await shared(page);
  const two = s[1] || {};
  L.check('slow: the next tap shares the file made, with its own activation, at once', s.length === 2 && two.active === true && two.hash !== one.hash && (await made(page)) === cs, JSON.stringify(s.slice(1)));
  t = await tool(page, 'pg-share');
  L.check('slow: "Teilen" again after sharing', t.label === 'Teilen' && !t.disabled, JSON.stringify(t));
  const t0 = Date.now();
  const dl2 = await download();
  L.check('slow: the download takes the kept file at once', sha(dl2.data) === two.hash && (await made(page)) === cs && Date.now() - t0 < 3000, JSON.stringify([Date.now() - t0, dl2.data.length]));

  // ---- one PDF at a time: a double tap makes one file, saved once ----
  await pick(page, 'pen', 'bleistift');
  await page.evaluate(() => { window.__slowPdf = 1500; });
  cs = await made(page);
  const before = downloads.length;
  await page.dblclick('#pg-pdf');
  await L.until(async () => downloads.length > before, 30000, 50).catch(() => {});
  await page.waitForTimeout(2500);                // a second file would be on its way by now
  L.check('double tap: one file made and saved', downloads.length === before + 1 && (await made(page)) - cs === pages, JSON.stringify([downloads.length - before, (await made(page)) - cs]));
  t = await tool(page, 'pg-pdf');
  L.check('double tap: the tool shows its own words again, on', /PDF herunterladen/.test(t.text) && !t.disabled && !t.label, JSON.stringify(t));

  // ---- too large to share: said plainly, the download offered ----
  await page.evaluate(() => { window.__slowPdf = 0; self.HW_TEST_LIMITS = { shareBytes: 2000 }; });
  const n = (await shared(page)).length;
  await page.click('#pg-share');
  await L.until(async () => /zu groß zum Teilen/.test(await page.textContent('#pg-note')), 15000, 50).catch(() => {});
  const noteText = await page.textContent('#pg-note');
  L.check('too large: not shared', (await shared(page)).length === n);
  L.check('too large: the note says so, with the size, and points to the download', /^Das PDF ist mit [\d,]+ (KB|MB) zu groß zum Teilen\. Herunterladen geht immer\./.test(noteText.trim()) && await page.isVisible('#pg-note'), noteText);
  t = await tool(page, 'pg-share');
  L.check('too large: "Teilen" stays as it was, both tools on', t.label === 'Teilen' && !t.disabled && !(await tool(page, 'pg-pdf')).disabled, JSON.stringify(t));
  await page.evaluate(() => { self.HW_TEST_LIMITS = {}; });

  L.check('no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

/** On a phone the tools are little more than their icons: the count and "PDF teilen" show there too. */
async function phone(browser, server) {
  const hf = await L.modelRepo();
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf, init: INIT, viewport: { width: 412, height: 915 } });
  await ready(page);
  await page.click('.gen-modes [data-mode="seite"]');
  await page.fill('#pg-text', LETTER);
  await page.click('#pg-write');
  await idle(page);
  L.check('phone: Teilen is an icon', (await tool(page, 'pg-share')).text === '', JSON.stringify(await tool(page, 'pg-share')));
  await page.evaluate(() => { window.__slowPdf = 3500; window.__tools = []; });
  await page.click('#pg-share');
  const seen = await quietly(page, 0);
  L.check('phone: the short count beside the icon', seen.some((x) => /^1 \/ 2$/.test(x.share.text) && x.share.disabled), JSON.stringify(seen.slice(-4)));
  const t = await tool(page, 'pg-share');
  L.check('phone: "PDF teilen" in words', t.text === 'PDF teilen' && !t.disabled, JSON.stringify(t));
  L.check('phone: no horizontal scrolling with the longer tool', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.click('#pg-share');
  await L.until(async () => (await shared(page)).length === 1, 10000, 50).catch(() => {});
  const s = await shared(page);
  L.check('phone: the second tap shares', s.length === 1 && s[0].active === true, JSON.stringify(s));
  L.check('phone: no page errors', noErrors(errors).length === 0, noErrors(errors).join(' | '));
  await ctx.close();
}

(async () => {
  const server = await L.start();
  const browser = await L.launch();
  try {
    const only = (process.env.PDF_ONLY || '').split(',').filter(Boolean);
    for (const part of [share, phone]) {
      if (only.length && !only.includes(part.name)) continue;
      const t = Date.now();
      try { await part(browser, server); } catch (e) { console.error(e); L.check(`${part.name} ran without exception`, false, String(e)); }
      console.log(`   (${part.name}: ${Math.round((Date.now() - t) / 1000)} s)`);
    }
  } catch (e) {
    console.error(e); L.check('test ran without exception', false, String(e));
  } finally {
    await browser.close(); await server.close();
    await L.closeServers().catch(() => {});
  }
  process.exit(L.summary() ? 0 : 1);
})();
