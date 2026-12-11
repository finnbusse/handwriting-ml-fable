// Schreiben, page mode: the editor (editor-tools.js).  The text operations in Node; then
// in the browser the two layouts (text beside the pages, pages above the text), hiding
// the text, the large and small field, the on-screen keyboard (a shortened visual
// viewport), every mark tool, the list keys, undo, and "Nur Text".  Like
// test_format_help.cjs it runs on the app's own page and styles with stand-ins for
// page-view's settings, so no model is needed; with the test model in
// tests/engine/fixtures the real app is checked too.
const fs = require('fs');
const path = require('path');
const L = require('./lib.cjs');

const ROOT = require('./server.cjs').ROOT;
const INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
// three A4 pages, so that the document has something to scroll
const HARNESS = `<script type="module">
import { createEditor, applyTool } from './js/generate/editor-tools.js';
import { createFormatHelp } from './js/generate/format-help.js';
document.body.dataset.route = 'schreiben';
for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'v-schreiben';
document.getElementById('gen').dataset.mode = 'seite';
document.getElementById('gen-stage').hidden = true;
document.getElementById('pg-stage').hidden = false;
document.getElementById('gen-work').hidden = false;
const pages = document.getElementById('pg-pages');
for (let i = 0; i < 3; i++) { const p = document.createElement('div'); p.className = 'pg-page'; pages.insertBefore(p, document.getElementById('pg-pick')); }
const ed = window.__ed = { format: 'markdown', inputs: 0, types: [], notes: [], applyTool };
document.getElementById('pg-text').addEventListener('input', (e) => { ed.inputs++; ed.types.push(e.inputType); });
ed.editor = createEditor({ text: document.getElementById('pg-text'), root: document.getElementById('gen'), format: () => ed.format, note: (m) => ed.notes.push(m) });
// what showCaret lays out: the characters of every hidden copy of the field put into the page
ed.probed = 0;
new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) for (const t of n.nodeName === 'TEXTAREA' ? [n] : n.querySelectorAll ? n.querySelectorAll('textarea') : []) ed.probed += t.value.length; })
  .observe(document.body, { childList: true });
createFormatHelp({ text: document.getElementById('pg-text'), getFormat: () => 'auto', setFormat: () => {}, onText: () => {} });
// Stil as view.js opens it
const style = document.getElementById('gen-style'), styleBtn = document.getElementById('gen-style-btn');
styleBtn.addEventListener('click', () => { style.hidden = !style.hidden; styleBtn.setAttribute('aria-expanded', String(!style.hidden)); });
window.__hwReady = true;
</script>`;
const PAGE = INDEX.replace(/<script type="module" src="js\/main\.js"><\/script>/, HARNESS);
// The on-screen keyboard shortens the visual viewport and leaves the layout: a stand-in
// whose height the test sets (Chromium here has no keyboard to open).
const FAKE_VV = `(() => {
  const real = window.visualViewport; if (!real) return;
  const f = new EventTarget();
  for (const k of ['width', 'offsetLeft', 'pageLeft', 'pageTop', 'scale']) Object.defineProperty(f, k, { get: () => real[k] });
  Object.defineProperty(f, 'height', { get: () => f.h ?? real.height });
  Object.defineProperty(f, 'offsetTop', { get: () => f.top ?? real.offsetTop });
  real.addEventListener('resize', () => f.dispatchEvent(new Event('resize')));
  Object.defineProperty(window, 'visualViewport', { get: () => f, configurable: true });
  window.__vv = f;
})();`;

async function open(browser, server, opts = {}) {
  return L.newApp(browser, server, {
    init: FAKE_VV, ...opts,
    url: server.url.replace('index.html', 'editor.html'),
    routes: (ctx) => ctx.route('**/editor.html', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE })),
  });
}

// ---------- the text operations, in Node ----------

async function pure() {
  const { applyTool, listKey, TOOLS } = await import('../../web/js/generate/editor-tools.js');
  // «» mark the selection
  const parse = (s) => { const a = s.indexOf('«'), b = s.indexOf('»') - 1; return [s.replace('«', '').replace('»', ''), a, b]; };
  const show = (r) => r && r.text.slice(0, r.start) + '«' + r.text.slice(r.start, r.end) + '»' + r.text.slice(r.end);
  const tool = (t, s, f) => { const [x, a, b] = parse(s); return show(applyTool(t, x, a, b, f)); };
  const key = (k, s, f) => { const [x, a, b] = parse(s); return show(listKey(k, x, a, b, f)); };
  const cases = [
    // [tool, before, after, format]
    ['bold', 'ein «Wort» hier', 'ein **«Wort»** hier'], ['bold', 'ein **«Wort»** hier', 'ein «Wort» hier'],
    ['bold', 'ein Wo«»rt', 'ein **Wo«»rt**'], ['bold', 'ein **Wo«»rt**', 'ein Wo«»rt'], ['bold', 'x «»', 'x **«»**'], ['bold', 'x **«»**', 'x «»'],
    ['bold', '«eins\nzwei»', '**«eins**\n**zwei»**'], ['bold', '«**eins**\n**zwei**»', '«eins\nzwei»'],
    ['underline', 'a «b c »d', 'a *«b c»* d'], ['underline', 'a *«b c»* d', 'a «b c» d'],
    ['mark', '- [ ] «Aufgabe»', '- [ ] ==«Aufgabe»=='], ['mark', '==«gelb»=={grün}', '«gelb»'],
    ['color', '«Wort»', '[«Wort»]{rot}'], ['color', '[«Wort»]{rot}', '[«Wort»]{blau}'], ['color', '[«Wort»]{blau}', '[«Wort»]{grün}'], ['color', '[«Wort»]{grün}', '«Wort»'],
    ['heading', 'Ti«»tel', '# Ti«»tel'], ['heading', '## Ti«»tel', 'Ti«»tel'], ['heading', '- Ti«»tel', '# Ti«»tel'], ['heading', '«a\nb»', '# «a\n# b»'],
    ['list', '«a\nb\nc»', '- «a\n- b\n- c»'], ['list', '«- a\n- b»', '«a\nb»'], ['list', '«»', '- «»'], ['list', '- [ ] x«»', '- x«»'], ['list', '  1. x«»', '  - x«»'],
    ['check', 'x«»', '- [ ] x«»'], ['check', '- [ ] x«»', '- [x] x«»'], ['check', '- [x] x«»', 'x«»'], ['check', '- x«»', '- [ ] x«»'],
    ['box', '«a\n\nb»', '> «a\n>\n> b»'], ['box', '«> a\n>\n> b»', '«a\n\nb»'], ['box', '«»', '> «»'],
    ['center', 'Ti«»tel', '{mitte} Ti«»tel'], ['center', '{mitte} Ti«»tel', 'Ti«»tel'], ['center', '# Ti«»tel', '# {mitte} Ti«»tel'], ['center', '- a«»', '{mitte} a«»'],
    ['arrow', 'A«»', 'A -> «»'], ['arrow', 'A «» B', 'A -> «»B'], ['date', 'Heute: «»', 'Heute: {datum} «»'],
    ['bold', '«Wort»', '\\textbf{«Wort»}', 'latex'], ['bold', '\\textbf{«Wort»}', '«Wort»', 'latex'], ['underline', '\\underline{W«»ort}', 'W«»ort', 'latex'],
    ['mark', 'ein «Wort»', 'ein \\hl{«Wort»}', 'latex'], ['color', '«Wort»', '\\textcolor{red}{«Wort»}', 'latex'], ['color', '\\textcolor{red}{«Wort»}', '\\textcolor{blue}{«Wort»}', 'latex'],
    ['color', '\\textcolor{green}{«Wort»}', '«Wort»', 'latex'], ['heading', 'Ti«»tel', '\\section{Ti«»tel}', 'latex'], ['heading', '\\section{Ti«»tel}', 'Ti«»tel', 'latex'],
    ['heading', '\\item a«»', '\\section{a«»}', 'latex'], ['list', '«a\nb»', '\\item «a\n\\item b»', 'latex'], ['list', '\\item «a»', '«a»', 'latex'],
    ['check', 'x«»', '\\item[$\\square$] x«»', 'latex'], ['check', '\\item[$\\square$] x«»', '\\item[$\\checkmark$] x«»', 'latex'], ['check', '\\item[$\\checkmark$] x«»', 'x«»', 'latex'],
    ['box', '«a\nb»', '\\begin{framed}\n«a\nb»\n\\end{framed}', 'latex'], ['box', '\\begin{framed}\n«a\nb»\n\\end{framed}', '«a\nb»', 'latex'],
    ['center', 'x«»', '\\begin{center}\nx«»\n\\end{center}', 'latex'], ['arrow', 'A«»', 'A $\\rightarrow$ «»', 'latex'], ['date', 'am «»', 'am \\today{} «»', 'latex'],
    // a Markdown mark opens and closes only at a word's edge: a selection inside a word takes the word
    ['bold', 'Foto«synth»ese', '**«Fotosynthese»**'], ['underline', '«Foto»synthese ist', '*«Fotosynthese»* ist'], ['mark', 'Foto«synth»ese', '==«Fotosynthese»=='],
    // * and ** together: *** is both, a second tap takes one of them off, a mark is never cut
    ['underline', '«**fett**»', '***«fett»***'], ['underline', '***«fett»***', '**«fett»**'], ['underline', 'a **fe«»tt** b', 'a ***fe«»tt*** b'],
    ['underline', '«**a** b»', '***«a*** *b»*'], ['bold', 'a **sehr fe«»tt** b', 'a **sehr** fe«»tt b'], ['bold', '**Wort**«»', 'Wort«»'], ['bold', '«**a**»', '«a»'],
    ['bold', '«x \\textbf{a}» y', '\\textbf{«x \\textbf{a}»} y', 'latex'], ['bold', '\\textbf{«x \\textbf{a}»} y', '«x \\textbf{a}» y', 'latex'],
    ['heading', 'a}b«»', 'a}b«»', 'latex'], ['heading', '\\section{a} % x«»', 'a % x«»', 'latex'], ['heading', 'a % x«»', '\\section{a} % x«»', 'latex'],
    // an arrow or the date go after a selection, which stays
    ['arrow', 'A «B»', 'A B -> «»'], ['date', '«eins\nzwei»', 'eins\nzwei {datum} «»'],
  ];
  const bad = cases.filter(([t, a, b, f]) => tool(t, a, f) !== b).map(([t, a, b, f]) => `${t}${f ? `/${f}` : ''}: ${JSON.stringify(a)} -> ${JSON.stringify(tool(t, a, f))}, wanted ${JSON.stringify(b)}`);
  L.check(`node: ${cases.length} tool cases (on a selection, a caret, several lines, off again, Markdown and LaTeX)`, !bad.length, bad.join(' | '));
  // what the star tools write is read as marks: no star is left over in the handwriting
  const { parseMarkup } = await import('../../web/js/generate/markup.js');
  const stray = cases.filter(([t, , b, f]) => !f && (t === 'bold' || t === 'underline') && !/«»\*/.test(b))
    .map(([, , b]) => b.replace(/[«»]/g, '')).filter((x) => parseMarkup(x, 'markdown').blocks.some((k) => (k.lines || []).flat().some((sp) => sp.text.includes('*'))));
  L.check('node: the star tools\' Markdown reads without a stray star', !stray.length, stray.join(' | '));
  L.check('node: every tool is covered', TOOLS.every((t) => cases.some((c) => c[0] === t && !c[3]) && cases.some((c) => c[0] === t && c[3] === 'latex')));
  const keys = [
    ['Enter', '- a«»', '- a\n- «»'], ['Enter', '- «»', '«»'], ['Enter', '  - [ ] a«»', '  - [ ] a\n  - [ ] «»'], ['Enter', '- [x] a«»', '- [x] a\n- [ ] «»'],
    ['Enter', '1. a«»', '1. a\n2. «»'], ['Enter', 'a) a«»', 'a) a\nb) «»'], ['Enter', '- a«»b', '- a\n- «»b'], ['Enter', '> a«»', '> a\n> «»'], ['Enter', '> «»', '«»'],
    ['Enter', 'Text«»', null], ['Enter', '«»- a', null], ['Enter', '# Titel«»', null], ['Enter', '- «a»', null],
    ['Tab', '- a«»', '  - a«»'], ['Tab', '    - a«»', null], ['Tab', '«- a\n- b»', '«  - a\n  - b»'], ['Tab', 'Text«»', null],
    ['ShiftTab', '  - a«»', '- a«»'], ['ShiftTab', '«- a\n  - b»', '«- a\n- b»'], ['ShiftTab', 'Text«»', null], ['ShiftTab', '- a«»', null],
    ['Enter', '1. Apfel«» Birne', '1. Apfel\n2. «»Birne'],
    ['Enter', '\\item a«»', '\\item a\n\\item «»', 'latex'], ['Enter', '\\item «»', '«»', 'latex'], ['Enter', '\\item[$\\checkmark$] a«»', '\\item[$\\checkmark$] a\n\\item[$\\square$] «»', 'latex'],
    ['Tab', '\\item a«»', null, 'latex'], ['Enter', '- a«»', null, 'text'],
  ];
  const badKeys = keys.filter(([k, a, b, f]) => key(k, a, f) !== b).map(([k, a, b, f]) => `${k}: ${JSON.stringify(a)} -> ${JSON.stringify(key(k, a, f))}, wanted ${JSON.stringify(b)}`);
  L.check(`node: ${keys.length} list key cases (Enter goes on and ends a list, Tab and Shift+Tab move a level)`, !badKeys.length, badKeys.join(' | '));
  // "Textdatei öffnen": the encodings a text file comes in
  const { decodeText } = await import('../../web/js/generate/editor-tools.js');
  const de = 'Grüße aus Köln – „gut“ €';
  const files = [
    ['UTF-8', Buffer.from(de, 'utf8'), de], ['UTF-8 with BOM', Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(de, 'utf8')]), de],
    ['Windows-1252', Buffer.from([0x47, 0x72, 0xFC, 0xDF, 0x65, 0x20, 0x96, 0x20, 0x84, 0x67, 0x75, 0x74, 0x93, 0x20, 0x80]), 'Grüße – „gut“ €'],
    ['UTF-16LE with BOM', Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(de, 'utf16le')]), de],
    ['UTF-16BE with BOM', Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(de, 'utf16le').swap16()]), de],
    ['no text (a NUL)', Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x00, 0x00]), null], ['empty', Buffer.alloc(0), ''],
  ];
  const badFiles = files.filter(([, b, want]) => decodeText(b) !== want).map(([name, b]) => `${name}: ${JSON.stringify(decodeText(b))}`);
  L.check(`node: text files read as UTF-8, UTF-16 and Windows-1252, no text refused (${files.length} cases)`, !badFiles.length, badFiles.join(' | '));
}

// ---------- the browser ----------

const box = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); if (!e || !e.offsetParent) return null; const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
const val = (page) => page.inputValue('#pg-text');
const sel = (page) => page.evaluate(() => { const t = document.getElementById('pg-text'); return [t.selectionStart, t.selectionEnd]; });
/** Value and selection, written with «» as in the Node cases. */
const state = (page) => page.evaluate(() => { const t = document.getElementById('pg-text'), v = t.value; return v.slice(0, t.selectionStart) + '«' + v.slice(t.selectionStart, t.selectionEnd) + '»' + v.slice(t.selectionEnd); });
async function put(page, s) {
  const a = s.indexOf('«'), b = s.indexOf('»') - 1;
  await page.evaluate(([v, x, y]) => { const t = document.getElementById('pg-text'); t.value = v; t.focus(); t.setSelectionRange(x, y); }, [s.replace('«', '').replace('»', ''), a, b]);
}
const overflow = (page) => page.evaluate(() => {
  const out = [...document.querySelectorAll('#v-schreiben *')].filter((e) => e.offsetParent && !e.closest('.pg-marks') && !e.closest('.sr-only') && e.getBoundingClientRect().right > innerWidth + 0.5).map((e) => e.id || e.className);
  // (the top bar is not part of the page mode: at 360 px it is 19 px too wide, as it was before)
  const v = document.getElementById('v-schreiben');
  return { page: v.scrollWidth > v.clientWidth + 1, out };
});
const small = (page) => page.evaluate(() => [...document.querySelectorAll('#pg-marks button, #pg-editor-btn, #pg-size-btn, #pg-open, #pg-open-wide, #pg-write')]
  .filter((e) => e.offsetParent).map((e) => e.getBoundingClientRect()).filter((r) => r.height < 47.5 || r.width < 47.5).length);

async function wide(browser, server) {
  const { page, ctx, errors } = await open(browser, server, { viewport: { width: 1280, height: 800 } });
  const t = await box(page, '#pg-text'), st = await box(page, '#pg-stage'), w = await box(page, '#pg-write'), bar = await box(page, '#gen-work .gen-row');
  const m = await box(page, '#pg-marks');
  L.check('1280x800: text on the left, pages on the right, beside each other', t && st && t.right < st.left && t.width >= 320 && t.width <= 560 && Math.abs(t.width / (st.right - t.left) - 0.4) < 0.06, JSON.stringify([t, st]));
  L.check('1280x800: the text field fills its column from the top of the pages down to the tools', Math.abs(t.top - st.top) < 8 && m && Math.abs(m.top - t.bottom) < 8 && m.bottom <= st.bottom + 1 && t.height > 500, JSON.stringify([t, m, st]));
  L.check('1280x800: one bar below both: Schreiben at the right end of the text\'s half, the pages\' tools under the pages', w && bar && w.top >= st.bottom - 1 && Math.abs(w.right - t.right) < 2 && bar.left >= st.left - 14 && Math.abs((w.top + w.bottom) / 2 - (bar.top + bar.bottom) / 2) < 3, JSON.stringify([w, bar]));
  const scroll = await page.evaluate(() => { const s = document.getElementById('pg-stage'); s.scrollTop = 400; return { inner: s.scrollHeight > s.clientHeight + 100 && s.scrollTop > 0, page: document.scrollingElement.scrollHeight <= innerHeight + 1 }; });
  L.check('1280x800: the pages scroll inside their column, the page itself does not', scroll.inner && scroll.page, JSON.stringify(scroll));
  const o = await overflow(page);
  L.check('1280x800: nothing reaches past the right edge', !o.page && !o.out.length, JSON.stringify(o));
  L.check('1280x800: the new controls are 48 px targets', (await small(page)) === 0);

  // Formatierung and Stil open over their own half without moving anything
  await page.click('#pg-format');
  const fp = await box(page, '#pg-format-panel'), t2 = await box(page, '#pg-text'), st2 = await box(page, '#pg-stage');
  L.check('1280x800: Formatierung opens over the text\'s half, above the bar, nothing moves', fp && fp.left >= t.left - 1 && fp.right <= t.right + 1 && fp.bottom <= w.top && fp.top >= st.top - 1 && t2.height === t.height && st2.height === st.height, JSON.stringify([fp, t]));
  const fs2 = await page.evaluate(() => { const p = document.getElementById('pg-format-panel'); return p.scrollHeight > p.clientHeight ? getComputedStyle(p).overflowY : 'fits'; });
  L.check('1280x800: Formatierung scrolls inside itself', fs2 === 'auto' || fs2 === 'fits', fs2);
  await page.click('#gen-style-btn');
  const sp = await box(page, '#gen-style'), st3 = await box(page, '#pg-stage');
  L.check('1280x800: Stil opens over the pages\' half, above the bar, nothing moves', sp && sp.left >= st.left - 14 && sp.right <= st.right + 14 && sp.bottom <= w.top && st3.height === st.height && !(await page.isVisible('#pg-format-panel')), JSON.stringify(sp));
  const cols = await page.evaluate(() => getComputedStyle(document.querySelector('.gen-style-main')).gridTemplateColumns.split(' ').length);
  L.check('1280x800: Stil in the pages\' half has its options one under the other', cols === 1, String(cols));
  await page.click('#gen-style-btn');
  // the tool row runs on out of sight: its end fades, and it starts again from the left
  const fade = await page.evaluate(() => document.getElementById('pg-marks').dataset.fade);
  await page.evaluate(() => { const m = document.getElementById('pg-marks'); m.scrollLeft = m.scrollWidth; m.dispatchEvent(new Event('scroll')); });
  const fade2 = await page.evaluate(() => document.getElementById('pg-marks').dataset.fade);
  L.check('1280x800: the tool row fades at the end that runs on (right, then left once scrolled)', fade === 'r' && fade2 === 'l', `${fade} ${fade2}`);

  // hide and show
  await page.click('#pg-editor-btn');
  const hid = { text: await page.isHidden('#pg-text'), marks: await page.isHidden('#pg-marks'), fmt: await page.isHidden('#pg-format'), write: await box(page, '#pg-write'), stage: await box(page, '#pg-stage') };
  L.check('hidden: the pages take the width, Schreiben stays in the bar', hid.text && hid.marks && hid.fmt && hid.write && hid.write.bottom <= 800 && hid.stage.width > st.width + 250 && (await page.getAttribute('#pg-editor-btn', 'aria-expanded')) === 'false', JSON.stringify(hid));
  const pg = await box(page, '.pg-page');
  L.check('hidden: the pages sit in the middle of the window', pg && Math.abs(pg.left - (1280 - pg.right)) < 24, JSON.stringify(pg));
  await page.reload();
  await page.waitForFunction(() => window.__hwReady);
  L.check('hidden: still hidden after a reload', await page.isHidden('#pg-text') && (await page.getAttribute('#gen', 'data-editor')) === 'hidden');
  await page.click('#pg-editor-btn');
  const back = await box(page, '#pg-text');
  L.check('shown again: the text where it was, and so after a reload', back && Math.abs(back.width - t.width) < 1 && (await page.reload(), await page.waitForFunction(() => window.__hwReady), await page.isVisible('#pg-text')));

  // the keyboard: a visual viewport of 420 px
  await page.fill('#pg-text', Array.from({ length: 60 }, (_, i) => `Zeile ${i + 1}`).join('\n'));
  await page.evaluate(() => { const x = document.getElementById('pg-text'); x.focus(); x.setSelectionRange(x.value.length, x.value.length); x.scrollTop = 0; window.__vv.h = 420; window.__vv.dispatchEvent(new Event('resize')); });
  await page.waitForTimeout(250);
  const kb = await page.evaluate(() => { const x = document.getElementById('pg-text'), r = x.getBoundingClientRect(); return { write: document.getElementById('pg-write').getBoundingClientRect().bottom, text: r.bottom, caret: x.scrollTop + x.clientHeight >= x.scrollHeight - 30, page: document.scrollingElement.scrollTop }; });
  L.check('keyboard (1280x800, 420 px visible): Schreiben and the field end above it, the caret is in view', kb.write <= 420 && kb.text <= 420 && kb.caret, JSON.stringify(kb));
  await page.evaluate(() => { window.__vv.h = null; window.__vv.dispatchEvent(new Event('resize')); });
  await page.waitForTimeout(150);
  L.check('keyboard closed: the layout as before', Math.abs((await box(page, '#pg-text')).height - t.height) < 1);
  L.check('wide: no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

async function narrow(browser, server) {
  for (const [tag, viewport, colorScheme] of [['800x1280', { width: 800, height: 1280 }, 'light'], ['360x740', { width: 360, height: 740 }, 'dark']]) {
    const { page, ctx, errors } = await open(browser, server, { viewport, colorScheme });
    const st = await box(page, '#pg-stage'), c = await box(page, '.pg-composer');
    L.check(`${tag}: pages above, the text below, as before`, st && c && st.bottom <= c.top && (await page.isHidden('#pg-marks')) && (await page.isHidden('#pg-editor-btn')) && (await page.isVisible('#pg-size-btn')));
    await page.click('#pg-text');
    const row = await box(page, '#gen-work .gen-row'), mk = await box(page, '#pg-marks'), c2 = await box(page, '.pg-composer');
    L.check(`${tag}: typing, the mark tools take the status row's place, the field keeps its room`, !row && mk && mk.bottom <= c2.top && Math.abs(c2.height - c.height) < 1 || (!row && mk && c2.height >= c.height), JSON.stringify([row, mk, c, c2]));
    const scroll = await page.evaluate(() => { const s = document.getElementById('pg-stage'); return s.scrollHeight > s.clientHeight && document.scrollingElement.scrollHeight <= innerHeight + 1; });
    L.check(`${tag}: the pages scroll inside their column, the page itself does not`, scroll);
    const o = await overflow(page);
    L.check(`${tag}: nothing reaches past the right edge (the tool row scrolls sideways)`, !o.page && !o.out.length, JSON.stringify(o));
    L.check(`${tag}: the new controls are 48 px targets`, (await small(page)) === 0);
    // large and small
    const h0 = (await box(page, '#pg-text')).height;
    await page.click('#pg-size-btn');
    const big = await box(page, '#pg-text');
    L.check(`${tag}: large: the field takes about half of the height, the focus stays in it`, Math.abs(big.height - viewport.height / 2) < 30 && (await page.evaluate(() => document.activeElement.id)) === 'pg-text', `${h0} -> ${big.height}`);
    await page.evaluate(() => document.activeElement.blur());
    L.check(`${tag}: large stays large away from the keyboard`, Math.abs((await box(page, '#pg-text')).height - big.height) < 1);
    await page.click('#pg-size-btn');
    L.check(`${tag}: small again`, (await box(page, '#pg-text')).height < 100 && (await page.getAttribute('#pg-size-btn', 'aria-label')) === 'Textfeld vergrößern');
    // a long paste while the field has the focus
    await page.click('#pg-text');
    await page.evaluate(() => { const x = document.getElementById('pg-text'); x.value = Array.from({ length: 40 }, (_, i) => `Zeile ${i + 1}`).join('\n'); x.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' })); });
    L.check(`${tag}: a long paste makes the field large by itself`, (await page.getAttribute('#gen', 'data-field')) === 'big');
    // the keyboard: 320 px of the height go to it
    const vh = viewport.height - 320;
    await page.evaluate((h) => { const x = document.getElementById('pg-text'); x.focus(); x.setSelectionRange(x.value.length, x.value.length); x.scrollTop = 0; window.__vv.h = h; window.__vv.dispatchEvent(new Event('resize')); }, vh);
    await page.waitForTimeout(250);
    const kb = await page.evaluate(() => { const x = document.getElementById('pg-text'), r = x.getBoundingClientRect(), w = document.getElementById('pg-write').getBoundingClientRect(); return { write: w.bottom, wtop: w.top, top: r.top, text: r.bottom, h: r.height, caret: x.scrollTop + x.clientHeight >= x.scrollHeight - 30 }; });
    L.check(`${tag}: keyboard (${vh} px visible): the large field is half of that, Schreiben above the keyboard, the caret in view`, kb.write <= vh && kb.text <= vh && kb.top >= 0 && Math.abs(kb.h - vh / 2) < 30 && kb.caret, JSON.stringify(kb));
    await page.evaluate(() => { window.__vv.h = null; window.__vv.dispatchEvent(new Event('resize')); });
    await page.click('#pg-size-btn');
    L.check(`${tag}: no page errors`, errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  // large, then Stil or Formatierung opened: Schreiben stays on the screen (the pages may
  // shrink to a strip in a 600 px window, as they do there with the small field)
  for (const [tag, viewport] of [['899x600', { width: 899, height: 600 }], ['360x740', { width: 360, height: 740 }], ['600x960', { width: 600, height: 960 }]]) {
    const { page, ctx } = await open(browser, server, { viewport });
    await page.fill('#pg-text', Array.from({ length: 40 }, (_, i) => `Zeile ${i + 1} mit etwas mehr Text`).join('\n'));
    await page.click('#pg-size-btn');
    await page.evaluate(() => document.activeElement.blur());      // away from the text, the status row with Stil is back
    const c = await box(page, '.pg-composer'), t = await box(page, '#pg-text');
    L.check(`${tag}: large: the text over the whole width of its box, Schreiben under it`, t.width > c.width - 40 && (await box(page, '#pg-write')).top >= t.bottom - 1, JSON.stringify([t, c]));
    const bad = [];
    for (const btn of ['#gen-style-btn', '#pg-format']) {
      await page.click(btn);
      const w = await box(page, '#pg-write'), st = await box(page, '#pg-stage');
      if (!w || w.bottom > viewport.height + 0.5 || !st || st.height < 20 || (await page.evaluate(() => document.scrollingElement.scrollTop)) > 0) bad.push(`${btn}: ${JSON.stringify([w, st])}`);
      await page.click(btn);
    }
    L.check(`${tag}: large, with Stil or Formatierung open, Schreiben and the pages stay on the screen`, !bad.length, bad.join(' | '));
    await ctx.close();
  }
}

async function tools(browser, server) {
  const { page, ctx, errors } = await open(browser, server, { viewport: { width: 1280, height: 800 } });
  const tap = async (t) => { await page.click(`#pg-marks [data-tool="${t}"]`); };
  // the browser's own undo in a field only typed in: all of it, a deletion back to empty too
  await page.focus('#pg-text');
  await page.keyboard.type('erste Zeile');
  await page.keyboard.press('Enter');
  await page.keyboard.type('zweite');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Control+z');
  const undel = await val(page);
  await page.keyboard.press('Control+z');
  L.check('typed, all deleted: Strg+Z brings it back, and goes on back through the typing', undel === 'erste Zeile\nzweite' && 'erste Zeile\nzweite'.startsWith(await val(page)) && (await val(page)) !== undel, JSON.stringify([undel, await val(page)]));
  // a text set by a script (as "Beispiel einsetzen" does): Chromium's steps from before no
  // longer fit it, and its redo would put old text in at the end
  await page.keyboard.type(' und mehr');
  await page.evaluate(() => { const t = document.getElementById('pg-text'); t.value = 'Neuer Text'; t.setSelectionRange(10, 10); });
  const hist = [];
  for (const k of ['Control+z', 'Control+z', 'Control+z', 'Control+Shift+z', 'Control+Shift+z', 'Control+y']) { await page.keyboard.press(k); hist.push(await val(page)); }
  await page.keyboard.type('!');
  await page.keyboard.press('Control+z');
  const typedOn = await val(page);
  await page.keyboard.press('Control+z');
  L.check('a text set by a script: Strg+Z and Strg+Umschalt+Z change nothing; what is typed after it is undone, and no further', hist.every((v) => v === 'Neuer Text') && typedOn === 'Neuer Text' && (await val(page)) === 'Neuer Text', JSON.stringify([hist, typedOn, await val(page)]));
  const steps = [
    // [tool, before, after]: on a selection, on a caret, on several lines, and off again
    ['bold', 'ein «Wort» hier', 'ein **«Wort»** hier'], ['bold', null, 'ein «Wort» hier'],
    ['underline', 'ein Wo«»rt', 'ein *Wo«»rt*'], ['underline', null, 'ein Wo«»rt'],
    ['mark', '«eins\nzwei»', '==«eins==\n==zwei»=='], ['mark', null, '«eins\nzwei»'],
    ['color', '«Wort»', '[«Wort»]{rot}'], ['color', null, '[«Wort»]{blau}'], ['color', null, '[«Wort»]{grün}'], ['color', null, '«Wort»'],
    ['heading', 'Ti«»tel', '# Ti«»tel'], ['heading', null, 'Ti«»tel'],
    ['list', '«a\nb»', '- «a\n- b»'], ['list', null, '«a\nb»'],
    ['check', 'x«»', '- [ ] x«»'], ['check', null, '- [x] x«»'], ['check', null, 'x«»'],
    ['box', '«a\nb»', '> «a\n> b»'], ['box', null, '«a\nb»'],
    ['center', 'Ti«»tel', '{mitte} Ti«»tel'], ['center', null, 'Ti«»tel'],
    ['arrow', 'A«»', 'A -> «»'], ['date', 'am «»', 'am {datum} «»'],
  ];
  const bad = [];
  let inputs = 0;
  for (const [t, before, after] of steps) {
    if (before !== null) await put(page, before);
    const n0 = await page.evaluate(() => window.__ed.inputs);
    await tap(t);
    const got = await state(page), n1 = await page.evaluate(() => window.__ed.inputs);
    if (got !== after) bad.push(`${t}: ${JSON.stringify(got)} wanted ${JSON.stringify(after)}`);
    if (n1 > n0) inputs++;
  }
  L.check(`every tool in the page: ${steps.length} taps on a selection, a caret, several lines, and off again`, !bad.length, bad.join(' | '));
  L.check('every tap fires the input event typing fires', inputs === steps.length, `${inputs} of ${steps.length}`);
  L.check('after a tap the focus is still in the text', (await page.evaluate(() => document.activeElement.id)) === 'pg-text');

  // undo
  await page.fill('#pg-text', 'ein Wort');
  await page.evaluate(() => document.getElementById('pg-text').setSelectionRange(4, 8));
  await tap('bold');
  await page.keyboard.press('Control+z');
  L.check('undo after a tool brings the text back (the browser\'s own undo)', (await val(page)) === 'ein Wort', await val(page));
  await page.keyboard.press('Control+Shift+z');
  L.check('and redo puts the mark back', (await val(page)) === 'ein **Wort**', await val(page));

  // LaTeX
  await page.evaluate(() => { window.__ed.format = 'latex'; window.__ed.editor.refresh(); });
  await put(page, 'ein «Wort»');
  await tap('bold');
  await tap('heading');
  L.check('LaTeX: the tools write what markup.js reads as LaTeX', (await state(page)) === '\\section{ein \\textbf{«Wort»}}', await state(page));

  // the list keys
  await page.evaluate(() => { window.__ed.format = 'markdown'; window.__ed.editor.refresh(); });
  await page.fill('#pg-text', '');
  await page.focus('#pg-text');
  await page.keyboard.type('- eins');
  await page.keyboard.press('Enter'); await page.keyboard.type('zwei');
  await page.keyboard.press('Tab'); await page.keyboard.press('Enter'); await page.keyboard.type('drei');
  await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter'); await page.keyboard.press('Enter'); await page.keyboard.type('Ende');
  L.check('Enter goes on with the list, Tab and Shift+Tab move a level, Enter on an empty item ends it', (await val(page)) === '- eins\n  - zwei\n- drei\nEnde', JSON.stringify(await val(page)));
  await page.fill('#pg-text', '- [x] erledigt');
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  L.check('Enter after a ticked box opens an empty one', (await val(page)) === '- [x] erledigt\n- [ ] ');
  await page.keyboard.press('Shift+Enter');
  L.check('Shift+Enter is a plain line break', (await val(page)) === '- [x] erledigt\n- [ ] \n');
  await page.fill('#pg-text', 'Text');
  await page.keyboard.press('End'); await page.keyboard.press('Tab');
  L.check('Tab outside a list keeps its meaning (the focus moves on)', (await val(page)) === 'Text' && (await page.evaluate(() => document.activeElement.id)) !== 'pg-text');

  // Nur Text
  await page.evaluate(() => { window.__ed.format = 'text'; window.__ed.editor.refresh(); });
  L.check('"Nur Text": no tools', await page.isHidden('#pg-marks'));
  await page.fill('#pg-text', '- eins');
  await page.keyboard.press('End'); await page.keyboard.press('Enter');
  L.check('"Nur Text": Enter is a plain line break', (await val(page)) === '- eins\n');
  L.check('tools: no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

// ---------- long texts ----------

/** n characters of notes: paragraphs of 3 to 40 words (many wrap over several lines), a
 *  heading now and then, blank lines between. */
function longText(n) {
  const words = 'Licht Wasser Zelle Energie Pflanze Sauerstoff Garten Stadt Brücke Winter Abend Kloster Prüfung und die der mit für ist auf dem'.split(' ');
  let seed = 3;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const out = [];
  for (let i = 0, len = 0; len < n; i++) {
    const p = Array.from({ length: 3 + Math.floor(rnd() * 40) }, () => words[Math.floor(rnd() * words.length)]).join(' ');
    out.push(i % 7 === 0 ? `## ${p.slice(0, 30)}` : p);
    len += p.length + 2;
  }
  return out.join('\n\n').slice(0, n);
}

/** The keyboard opened (420 px visible) with the caret at pos and the field scrolled to its
 *  top: where the field scrolled to, where the caret's line says it must (a hidden copy of
 *  the field with all of the text up to the caret, as for a short text), and the
 *  characters laid out to find it. */
async function caretAt(page, pos) {
  await page.evaluate((p) => {
    const x = document.getElementById('pg-text');
    window.__vv.h = null; window.__vv.top = null; window.__vv.dispatchEvent(new Event('resize'));
    x.focus(); x.setSelectionRange(p, p); x.scrollTop = 0;
    window.__ed.probed = 0;
    window.__vv.h = 420; window.__vv.dispatchEvent(new Event('resize'));
  }, pos);
  await page.waitForTimeout(250);
  return page.evaluate(() => {
    const x = document.getElementById('pg-text'), cs = getComputedStyle(x), lh = parseFloat(cs.lineHeight) || 25;
    const probed = window.__ed.probed;
    const p = document.createElement('textarea');
    p.style.cssText = `position:absolute;visibility:hidden;left:-9999px;top:0;height:0;box-sizing:border-box;border:0;overflow:hidden;white-space:pre-wrap;width:${x.clientWidth}px;padding:0 ${cs.paddingRight} 0 ${cs.paddingLeft};font:${cs.font};line-height:${lh}px`;
    p.value = x.value.slice(0, x.selectionEnd);
    document.body.append(p);
    const y = Math.max(p.scrollHeight, lh);
    p.remove();
    const h = x.clientHeight - 2 * parseFloat(cs.paddingTop);
    return { top: x.scrollTop, want: y > h ? Math.min(y - h, x.scrollHeight - x.clientHeight) : 0, probed };
  });
}

async function long(browser, server) {
  const { page, ctx, errors } = await open(browser, server, { viewport: { width: 1280, height: 800 } });
  // a mark over all of a long text goes in at once: one input event (Chromium fires one per
  // line through its editing, and took half a minute for this)
  const big = longText(400000);
  await page.evaluate((v) => { const t = document.getElementById('pg-text'); t.value = v; t.focus(); t.select(); window.__ed.inputs = 0; }, big);
  let t0 = Date.now();
  await page.click('#pg-marks [data-tool="bold"]');
  const ms = Date.now() - t0;
  const all = await page.evaluate((v) => {
    const t = document.getElementById('pg-text'), want = window.__ed.applyTool('bold', v, 0, v.length, 'markdown');
    window.__orig = v; window.__want = want.text;
    return { same: t.value === want.text, length: t.value.length, sel: [t.selectionStart, t.selectionEnd, want.start, want.end], inputs: window.__ed.inputs };
  }, big);
  L.check(`bold over all of 400 000 characters: right, one input event, in ${ms} ms (under 10 s)`, all.same && all.inputs === 1 && all.sel[0] === all.sel[2] && all.sel[1] === all.sel[3] && ms < 10000, JSON.stringify(all));
  // that clears the browser's undo; the editor's own takes it back and puts it in again
  const now = () => page.evaluate(() => { const t = document.getElementById('pg-text'); return { orig: t.value === window.__orig, want: t.value === window.__want, length: t.value.length, sel: [t.selectionStart, t.selectionEnd], inputs: window.__ed.inputs, type: window.__ed.types[window.__ed.types.length - 1] }; });
  await page.evaluate(() => { window.__ed.inputs = 0; });
  t0 = Date.now();
  await page.keyboard.press('Control+z');
  const back = await now(), backMs = Date.now() - t0;
  L.check(`Strg+Z after it: the 400 000 characters as they were, selected as before, one input event (${backMs} ms)`, back.orig && back.sel[0] === 0 && back.sel[1] === big.length && back.inputs === 1 && back.type === 'historyUndo' && backMs < 5000, JSON.stringify(back));
  await page.keyboard.press('Control+Shift+z');
  const fore = await now();
  L.check('Strg+Umschalt+Z: the mark in again', fore.want && fore.sel[0] === all.sel[2] && fore.sel[1] === all.sel[3] && fore.type === 'historyRedo', JSON.stringify(fore));
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+y');
  L.check('Strg+Z, then Strg+Y: in again too', (await now()).want);
  await page.keyboard.press('Control+End');
  await page.keyboard.type('x');
  const typedX = (await now()).length;
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  L.check('a letter typed after it: Strg+Z takes the letter back (the browser), then the mark (the editor)', typedX === all.length + 1 && (await now()).orig);
  // what Chromium still keeps from before (its steps no longer fit the text) is not let through
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  const under = await now();
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Control+y');
  const over = await now();
  L.check('Strg+Z past them changes nothing; Strg+Umschalt+Z puts the mark in again and no old text after it', under.orig && over.want, JSON.stringify([under, over]));
  // many lines of a long text: at once too (100 lines of 400 000 characters: over a second through Chromium's editing)
  const hundred = await page.evaluate((v) => {
    const t = document.getElementById('pg-text'), a = v.indexOf('\n', 200000) + 1;
    let b = a;
    for (let i = 0; i < 100; i++) b = v.indexOf('\n', b + 1);
    t.value = v; t.focus(); t.setSelectionRange(a, b); window.__ed.inputs = 0;
    return { a, b, want: window.__ed.applyTool('list', v, a, b, 'markdown').text };
  }, big);
  t0 = Date.now();
  await page.click('#pg-marks [data-tool="list"]');
  const h = await page.evaluate((w) => ({ same: document.getElementById('pg-text').value === w, inputs: window.__ed.inputs }), hundred.want);
  L.check(`a list over 100 lines of 400 000 characters: one input event (${Date.now() - t0} ms)`, h.same && h.inputs === 1, JSON.stringify(h));
  // Everyday edits keep the browser's editing and its undo: what was typed before stays
  // undoable too.  30 lines typed after a word, all selected, Liste:
  await page.fill('#pg-text', '');
  await page.focus('#pg-text');
  await page.keyboard.type('Hallo Welt');
  await page.keyboard.press('Enter');
  const shopping = Array.from({ length: 30 }, (_, i) => `Einkauf ${i + 1}`).join('\n');
  await page.keyboard.insertText(shopping);
  const typed = await val(page);
  await page.keyboard.press('Control+a');
  await page.evaluate(() => { window.__ed.inputs = 0; });
  await page.click('#pg-marks [data-tool="list"]');
  const listed = await page.evaluate(() => ({ v: document.getElementById('pg-text').value, inputs: window.__ed.inputs }));
  await page.keyboard.press('Control+z');
  const z1 = await val(page);
  await page.keyboard.press('Control+z');
  const z2 = await val(page);
  L.check('a list over 31 typed lines: through the browser\'s editing; Strg+Z takes it back, a second Strg+Z what was typed before',
    listed.v === typed.split('\n').map((s) => `- ${s}`).join('\n') && listed.inputs > 1 && z1 === typed && z2 !== typed && typed.startsWith(z2), JSON.stringify({ listed: listed.inputs, z1: z1.length, z2: z2.length, typed: typed.length }));
  // a letter of 2 500 characters with one line break, all of it made bold
  const letter = `Liebe Oma,\n${'wir waren heute im Garten und haben viel gelacht. '.repeat(50)}`;
  await page.fill('#pg-text', letter);
  const before = await val(page);
  await page.keyboard.press('Control+a');
  await page.click('#pg-marks [data-tool="bold"]');
  const bolded = await val(page);
  await page.keyboard.press('Control+z');
  L.check(`bold over a letter of ${before.length} characters: Strg+Z takes it back (the browser's own undo)`, bolded !== before && (await val(page)) === before, JSON.stringify([before.length, bolded.length]));

  // The caret of a long text, with the keyboard: found where a hidden copy of all of the
  // text up to it says, but only what changed is laid out again
  const text = longText(60000);
  await page.fill('#pg-text', text);
  const mid = text.indexOf(' ', text.indexOf('\n', 45000) + 40);           // inside a paragraph
  const a = await caretAt(page, mid);
  L.check('long text, caret deep in a paragraph: the field scrolls exactly to its line', a.want > 10000 && Math.abs(a.top - a.want) <= 1, JSON.stringify(a));
  const again = await page.evaluate(async () => {
    window.__ed.probed = 0;
    window.__vv.h = null; window.__vv.dispatchEvent(new Event('resize'));           // closed
    await new Promise((r) => setTimeout(r, 100));
    window.__vv.h = 420; window.__vv.dispatchEvent(new Event('resize'));            // open again, nothing typed
    await new Promise((r) => setTimeout(r, 100));
    return window.__ed.probed;
  });
  L.check('keyboard closed and opened again, nothing typed: nothing laid out', again === 0, String(again));
  // a font that came in since (the web font after the one before it: the same font string)
  const font = await page.evaluate(async () => {
    window.__ed.probed = 0;
    document.fonts.dispatchEvent(new Event('loadingdone'));
    window.__vv.h = null; window.__vv.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 100));
    window.__vv.h = 420; window.__vv.dispatchEvent(new Event('resize'));
    await new Promise((r) => setTimeout(r, 100));
    return window.__ed.probed;
  });
  L.check(`a font loaded since: measured again (${font} characters)`, font > 40000, String(font));
  const pan = await page.evaluate(async () => {
    const x = document.getElementById('pg-text');
    x.scrollTop = 0;
    for (const top of [40, 80, 120]) { window.__vv.top = top; window.__vv.dispatchEvent(new Event('scroll')); await new Promise((r) => requestAnimationFrame(() => setTimeout(r))); }
    window.__vv.top = null;
    return { top: x.scrollTop, kb: getComputedStyle(document.getElementById('gen')).getPropertyValue('--pg-kb').trim() };
  });
  L.check('the view panned under the open keyboard: the caret is not looked for again', pan.top === 0 && pan.kb === '260px', JSON.stringify(pan));
  await page.keyboard.type('x');
  const b = await caretAt(page, mid + 1);
  L.check(`a letter typed, the keyboard opened again: only the caret's paragraph laid out (${b.probed} characters, ${a.probed} the first time)`, Math.abs(b.top - b.want) <= 1 && b.probed < 5000 && a.probed > 40000, JSON.stringify([a, b]));
  const line = text.indexOf('\n\n', 55000) + 2;                               // at the start of a line
  const c = await caretAt(page, line);
  const d = await caretAt(page, text.length + 1);                              // at the end
  L.check('long text, caret at the start of a line and at the end: exact', Math.abs(c.top - c.want) <= 1 && Math.abs(d.top - d.want) <= 1, JSON.stringify([c, d]));
  L.check('long: no page errors', errors.length === 0, errors.join(' | '));
  await ctx.close();
}

// ---------- "Textdatei öffnen" ----------

async function file(browser, server) {
  const pick = async (page, btn, f) => { const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click(btn)]); await fc.setFiles(f); await page.waitForTimeout(150); };
  const state = (page) => page.evaluate(() => { const t = document.getElementById('pg-text'); return { v: t.value, sel: [t.selectionStart, t.selectionEnd], inputs: window.__ed.inputs, type: window.__ed.types[window.__ed.types.length - 1], notes: window.__ed.notes.slice() }; });
  {
    const { page, ctx, errors } = await open(browser, server, { viewport: { width: 1280, height: 800 } });
    const b = await box(page, '#pg-open-wide'), t = await box(page, '#pg-text');
    L.check('1280x800: "Textdatei öffnen" above the text\'s right edge (the Formatierung row has no room)', b && t && Math.abs(b.right - t.right) < 2 && b.bottom <= t.top + 1 && b.height >= 47.5 && await page.isHidden('#pg-open'), JSON.stringify([b, t]));
    L.check('the file input takes text files', (await page.getAttribute('#pg-file', 'accept')) === '.txt,.md,.tex,text/plain');
    await page.fill('#pg-text', 'mein Text');
    await page.evaluate(() => { window.__ed.inputs = 0; });
    // a text in the field: a question first; Behalten (and Escape) keep it
    const brief = { name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from('Grüße aus Köln\r\nzweite Zeile', 'latin1') };
    await pick(page, '#pg-open-wide', brief);
    const asked = await page.evaluate(() => { const d = document.getElementById('pg-file-ask'); return d && d.open ? { title: d.querySelector('h2').textContent, text: d.querySelector('p').textContent, focus: document.activeElement.id } : null; });
    L.check('a file opened over a text: the question "Text ersetzen?" with the file\'s name, Behalten focused', asked && asked.title === 'Text ersetzen?' && asked.text.includes('„brief.txt“') && asked.focus === 'pg-file-keep', JSON.stringify(asked));
    await page.click('#pg-file-keep');
    const kept = await state(page);
    L.check('Behalten: the field\'s text stays, no input event', kept.v === 'mein Text' && kept.inputs === 0 && !(await page.evaluate(() => document.getElementById('pg-file-ask').open)), JSON.stringify(kept));
    await pick(page, '#pg-open-wide', brief);
    await page.keyboard.press('Escape');
    L.check('Escape: kept too', (await state(page)).v === 'mein Text' && !(await page.evaluate(() => document.getElementById('pg-file-ask').open)));
    await pick(page, '#pg-open-wide', brief);
    await page.click('#pg-file-replace');
    await page.waitForTimeout(100);
    const s1 = await state(page);
    L.check('Ersetzen: its text in place of the field\'s, line breaks as typed, one input event as a paste, the caret at the start', s1.v === 'Grüße aus Köln\nzweite Zeile' && s1.inputs === 1 && s1.type === 'insertFromPaste' && s1.sel[0] === 0 && s1.sel[1] === 0, JSON.stringify(s1));
    // the text it replaced comes back with Strg+Z (the browser's own undo is gone with the value)
    await page.focus('#pg-text');
    await page.keyboard.press('Control+z');
    const s1b = await state(page);
    await page.keyboard.press('Control+Shift+z');
    const s1c = await state(page);
    L.check('Strg+Z: the text it replaced is back; Strg+Umschalt+Z: the file\'s again', s1b.v === 'mein Text' && s1b.type === 'historyUndo' && s1c.v === s1.v && s1c.type === 'historyRedo', JSON.stringify([s1b, s1c]));
    await page.click('#pg-editor-btn');
    L.check('text put away: "Textdatei öffnen" goes with it', await page.isHidden('#pg-open-wide'));
    await page.click('#pg-editor-btn');
    L.check('file, wide: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  {
    const { page, ctx, errors } = await open(browser, server, { viewport: { width: 390, height: 844 } });
    const b = await box(page, '#pg-open'), f = await box(page, '#pg-format');
    L.check('390x844: "Textdatei öffnen" in the Formatierung row, after it', b && f && Math.abs(b.top - f.top) < 1 && b.left > f.right && b.height >= 47.5 && await page.isHidden('#pg-open-wide'), JSON.stringify([b, f]));
    // more than the Android clipboard hands on (about 1 MB)
    const huge = longText(1200000);
    await page.evaluate(() => { window.__ed.inputs = 0; });
    let t0 = Date.now();
    await pick(page, '#pg-open', { name: 'skript.md', mimeType: 'text/markdown', buffer: Buffer.from(huge, 'utf8') });
    await L.until(() => page.evaluate((n) => document.getElementById('pg-text').value.length === n, huge.length), 30000, 100).catch(() => {});
    const s2 = await page.evaluate((h) => ({ same: document.getElementById('pg-text').value === h, inputs: window.__ed.inputs }), huge);
    L.check(`a file of 1 200 000 characters comes in whole, as one input event (${Date.now() - t0} ms)`, s2.same && s2.inputs === 1, JSON.stringify(s2));
    await page.fill('#pg-text', 'bleibt');
    await page.evaluate(() => { window.__ed.inputs = 0; });
    await pick(page, '#pg-open', { name: 'bild.txt', mimeType: 'text/plain', buffer: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x00, 0x0D, 0x0A]) });
    const s3 = await state(page);
    L.check('no text in the file: the field stays as it was, the note says why, nothing asked', s3.v === 'bleibt' && s3.inputs === 0 && s3.notes.includes('Diese Datei kann ich nicht als Text lesen.') && !(await page.evaluate(() => document.getElementById('pg-file-ask')?.open)), JSON.stringify(s3));
    // a log picked by mistake: over 2 MB is not read (it would be kept as the text)
    await pick(page, '#pg-open', { name: 'protokoll.txt', mimeType: 'text/plain', buffer: Buffer.alloc(2 * 1024 * 1024 + 1, 0x61) });
    const s4 = await state(page);
    L.check('a file over 2 MB: the field stays as it was, the note says why', s4.v === 'bleibt' && s4.inputs === 0 && s4.notes.includes('Diese Datei ist zu groß für das Textfeld (höchstens 2 MB).'), JSON.stringify({ ...s4, v: s4.v.slice(0, 20) }));
    L.check('file, narrow: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
}

// ---------- the real app (needs the test model) ----------

async function app(browser, server) {
  const FIX = path.resolve(__dirname, '..', 'engine', 'fixtures');
  if (!fs.existsSync(path.join(FIX, 'model.json'))) { console.log('SKIP app part: tests/engine/fixtures has no model'); return; }
  const http = require('http');
  const BIN = fs.readFileSync(path.join(FIX, 'model.bin')), MAN = fs.readFileSync(path.join(FIX, 'model.json'), 'utf8');
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/octet-stream', 'access-control-allow-origin': '*', 'content-length': BIN.length }); res.end(BIN); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const REPO = `/${L.FAKE_USER}/handwriting-fable-model/resolve/main/`;
  const hf = async (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/api/whoami-v2') return { status: 200, body: { name: L.FAKE_USER } };
    if (!u.pathname.startsWith(REPO)) return null;
    const file = u.pathname.slice(REPO.length);
    if (file === 'model.json') return { status: 200, body: MAN };
    if (file === 'trained_on.json') return { status: 200, body: { date: '2026-11-20', lines: 100 } };
    if (file === 'model.bin') return { status: 302, headers: { location: `http://127.0.0.1:${srv.address().port}/m/model.bin` }, body: '' };
    return { status: 404 };
  };
  const { page, ctx, errors } = await L.newApp(browser, server, { hash: '#/schreiben', signedIn: true, hf });
  await page.waitForSelector('#gen-work:not([hidden])', { timeout: 30000 });
  L.check('app, Zettel: no editor, the composer as before', await page.isHidden('#pg-marks') && await page.isVisible('#gen-text') && (await page.evaluate(() => getComputedStyle(document.getElementById('gen')).display)) === 'flex');
  await page.click('.gen-modes [data-mode="seite"]');
  L.check('app, Seite at 1280x800: the text beside the pages, the tools shown', (await page.evaluate(() => getComputedStyle(document.getElementById('gen')).display)) === 'grid' && await page.isVisible('#pg-marks'));
  await page.fill('#pg-text', '\\section{Titel}');
  await page.waitForTimeout(100);
  await put(page, '\\section{Titel}\n«x»');
  await page.click('#pg-marks [data-tool="bold"]');
  L.check('app: a LaTeX text gets LaTeX marks', (await val(page)) === '\\section{Titel}\n\\textbf{x}', await val(page));
  await page.click('#pg-format');
  await page.click('#pg-format-panel [data-v="text"]');
  L.check('app: "Nur Text" hides the tools', await page.isHidden('#pg-marks'));
  await page.click('#pg-format-panel [data-v="auto"]');
  L.check('app: "Automatisch" brings them back', await page.isVisible('#pg-marks'));
  L.check('app: no page errors', errors.filter((e) => !/Failed to load resource|ERR_/.test(e)).length === 0, errors.join(' | '));
  await ctx.close();
  await new Promise((r) => { srv.closeAllConnections(); srv.close(r); });
}

(async () => {
  const server = await L.start();
  const browser = await L.launch();
  try {
    await pure();
    await wide(browser, server);
    await narrow(browser, server);
    await tools(browser, server);
    await long(browser, server);
    await file(browser, server);
    await app(browser, server);
  } catch (e) {
    console.error(e); L.check('test ran without exception', false, String(e));
  } finally {
    await browser.close(); await server.close();
  }
  process.exit(L.summary() ? 0 : 1);
})();
