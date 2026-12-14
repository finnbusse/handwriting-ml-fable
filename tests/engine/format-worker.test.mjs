// The format a long text of the page mode is read as, read in a worker
// (web/js/generate/format-worker.js): the same answer as page-view.js source() on the page,
// for every text and setting, and fast enough for a text of 400 000 characters.  No model needed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkup, plainText, detectFormat } from '../../web/js/generate/markup.js';
import { unwrapLines } from '../../web/js/generate/unwrap.js';
import { readFormat } from '../../web/js/generate/format-worker.js';

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => fs.readFileSync(path.join(HERE, '..', '..', 'web', 'js', 'generate', f), 'utf8');
const view = read('page-view.js'), worker = read('format-worker.js');

// 1. the worker's copy of the page's "plain text?" test is the page's, character for character
const block = (s) => { const i = s.indexOf('const squash = '); const j = s.indexOf('\n}\n', i); return i < 0 || j < 0 ? null : s.slice(i, j + 3); };
check(block(view) !== null && block(view) === block(worker), 'squash() and plainDoc() the same in page-view.js and format-worker.js');

// 2. page-view.js source() itself, taken from the file, run beside readFormat
const start = view.indexOf('  function source(typed');
const end = view.indexOf('\n  }\n', start);
check(start > 0 && end > start, 'page-view.js has source()');
const plainDoc = new Function('plainText', `${block(view)}; return plainDoc;`)(plainText);
const P = { settings: { format: 'auto', unwrap: true } };
const source = new Function('P', 'detectFormat', 'unwrapLines', 'parseMarkup', 'plainDoc', `${view.slice(start, end + 4)}; return source;`)(P, detectFormat, unwrapLines, parseMarkup, plainDoc);
// what page-view.js detect() shows for a text: nothing in it is a plain text
const onPage = (text, settings) => { P.settings = settings; return text.trim() ? source(text).format : 'text'; };

const texts = {
  empty: '',
  spaces: '   \n\t\n  ',
  letter: 'Liebe Anna,\n\nvielen Dank für die schönen Blumen. Sie stehen jetzt auf dem Küchentisch.',
  wrapped: 'Die Würde des Menschen ist unantastbar. Sie zu achten und zu schützen ist\nVerpflichtung aller staatlichen Gewalt. Das Deutsche Volk bekennt sich darum\nzu unverletzlichen und unveräußerlichen Menschenrechten als Grundlage jeder\nmenschlichen Gemeinschaft.',
  // a mark over a copied line break: a mark only once the lines are joined
  wrappedEmph: 'Die Würde des Menschen ist unantastbar. Sie zu achten und zu *schützen\nist* Verpflichtung aller staatlichen Gewalt. Das Deutsche Volk bekennt sich\ndarum zu unverletzlichen und unveräußerlichen Menschenrechten als Grundlage\njeder menschlichen Gemeinschaft, des Friedens und der Gerechtigkeit.',
  wrappedMarks: '# Titel\nDie Würde des Menschen ist **unantastbar**. Sie zu achten und zu schützen ist\nVerpflichtung aller staatlichen Gewalt.',
  bom: '\uFEFFHallo Welt\nzweite Zeile',
  markdown: '# {datum} {mitte} Zellatmung\nDie ==Mitochondrien== sind die *Kraftwerke* der Zelle.\n- Glukose wird abgebaut\n  - in mehreren Schritten\n- [x] Text gelesen\nGlukose -> Energie\n> Merke: ohne Sauerstoff keine Atmung\nDas ist [wichtig]{rot} fuer uns.\n---\nEnde',
  star: 'Hallo *Welt*',
  datum: 'Heute ist {datum}.',
  mitte: '{mitte} Überschrift',
  table: '| Wort | Zahl |\n|---|--:|\n| Haus | 3,50 € |',
  latex: '\\section{Einleitung}\nDas ist \\textbf{fett} und \\emph{schräg}.\n\\begin{itemize}\n\\item eins\n\\end{itemize}',
  latexHints: 'Text mit \\textbf{fett} und \\today.',
  oneHint: 'nur \\textbf{ein} Zeichen',
  arrows: 'A -> B => C',
  numbers: '1. erstens\n2. zweitens',
  dashes: '- ein Punkt\nnoch Text',
  quote: '> zitiert',
  code: '`code` und Text',
  hr: 'oben\n\n---\n\nunten',
  br: 'eins<br>zwei',
  longLines: Array.from({ length: 40 }, (_, i) => `Zeile ${i} mit einem Satz, der lang genug ist, um umbrochen zu wirken, und`).join('\n'),
};
const settings = [];
for (const format of ['auto', 'markdown', 'latex', 'text']) for (const unwrap of [true, false]) settings.push({ format, unwrap });
let compared = 0;
for (const [name, t] of Object.entries(texts)) {
  for (const s of settings) {
    const want = onPage(t, s), got = readFormat(t, s);
    compared++;
    check(got === want, `${name} (${s.format}, unwrap ${s.unwrap}): ${got}, on the page ${want}`);
  }
}
// random texts of marks and words
let seed = 5;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const TOKENS = ['Haus ', 'und ', 'die ', '*', '**', '_', '==', '~~', '# ', '## ', '- ', '1. ', '> ', '[x] ', '{rot}', '{mitte} ', '{datum}', '->', '|', '---', '\n', '\n\n', '\\textbf{', '}', '\\item ', '\\section{', '$', '`', '<br>', '  ', 'Ölbaum. ', 'a)', '\t'];
let fuzzBad = 0;
for (let i = 0; i < 600; i++) {
  let t = '';
  for (let k = 0, n = 1 + Math.floor(rnd() * 40); k < n; k++) t += TOKENS[Math.floor(rnd() * TOKENS.length)];
  const s = settings[i % settings.length];
  const want = onPage(t, s), got = readFormat(t, s);
  compared++;
  if (got !== want) { fuzzBad++; if (fuzzBad < 4) console.log('differs for', JSON.stringify(t), s, got, want); }
}
check(fuzzBad === 0, `600 random texts: ${fuzzBad} read otherwise than on the page`);
check(onPage(texts.markdown, settings[0]) === 'markdown' && onPage(texts.latex, settings[0]) === 'latex' && onPage(texts.letter, settings[0]) === 'text', 'the corpus has each answer');
check(onPage(texts.wrappedEmph, { format: 'auto', unwrap: true }) === 'markdown' && onPage(texts.wrappedEmph, { format: 'auto', unwrap: false }) === 'text', 'the corpus has a text whose answer the joining of lines decides');

// 3. the worker's messages: { text, format, unwrap } in, { format } out (null when reading failed)
const posted = [];
globalThis.WorkerGlobalScope = class WorkerGlobalScope {};
globalThis.self = Object.assign(Object.create(globalThis.WorkerGlobalScope.prototype), { postMessage: (m) => posted.push(m) });
await import('../../web/js/generate/format-worker.js?as-worker');
check(typeof self.onmessage === 'function', 'in a worker: it listens');
self.onmessage({ data: { text: texts.markdown, format: 'auto', unwrap: true } });
self.onmessage({ data: { text: texts.latex, format: 'auto', unwrap: false } });
self.onmessage({ data: { text: texts.letter, format: 'markdown', unwrap: true } });
self.onmessage({ data: null });
self.onmessage({ data: { text: { toString() { throw new Error('unreadable'); } }, format: 'auto', unwrap: true } });
check(JSON.stringify(posted) === JSON.stringify([{ format: 'markdown' }, { format: 'latex' }, { format: 'text' }, { format: 'text' }, { format: null }]), `in a worker: one answer per question (${JSON.stringify(posted)})`);
delete globalThis.self;
delete globalThis.WorkerGlobalScope;

// 4. a text of 400 000 characters (the field has no length limit): read well within a second here
const words = 'Zelle Energie Licht Wasser Brücke Garten Prüfung und die der mit'.split(' ');
const some = (k) => Array.from({ length: k }, () => words[Math.floor(rnd() * words.length)]).join(' ');
const parts = [];
for (let i = 0, len = 0; len < 400000; i++) { const b = i % 9 === 0 ? `## ${some(3)}` : i % 5 === 0 ? `- ${some(6)}\n- **${some(2)}** ${some(5)}` : `${some(30)}.`; parts.push(b); len += b.length + 2; }
const big = parts.join('\n\n').slice(0, 400000);
const timing = {};
for (const s of [{ format: 'auto', unwrap: true }, { format: 'latex', unwrap: true }]) {
  const t0 = performance.now();
  const f = readFormat(big, s);
  timing[s.format] = +(performance.now() - t0).toFixed(1);
  check(f === onPage(big, s) && timing[s.format] < 2000, `400 000 characters (${s.format}): ${f} in ${timing[s.format]} ms`);
}

console.log(JSON.stringify({ compared, timing_ms: timing, failures }));
process.exit(failures ? 1 : 0);
