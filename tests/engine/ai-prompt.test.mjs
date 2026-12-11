// The instruction for a language model (web/js/generate/ai-prompt.js): its example is what
// the page mode understands and the hand can write, and it stays short.  No model needed.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { AI_PROMPT, AI_PROMPT_EXAMPLE } from '../../web/js/generate/ai-prompt.js';
import { parseMarkup } from '../../web/js/generate/markup.js';

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };

// the hand's characters, as hw/charset.py defines them
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hw', 'charset.py'), 'utf8');
const base = JSON.parse(/BASE_CHARSET = (".*")/.exec(src)[1]);
const extra = Object.keys(JSON.parse(`{${/EXTRA_CHARS = \{([^}]*)\}/s.exec(src)[1].replace(/,\s*$/, '')}}`));
const charset = new Set([...base, ...extra]);

// short: it goes into the model's context with every request
check(AI_PROMPT.length < 3500, `the instruction is short (${AI_PROMPT.length} characters)`);
check(AI_PROMPT.includes(AI_PROMPT_EXAMPLE), 'the instruction holds its example');

// every character the instruction allows is one the hand writes
const allowed = /ZEICHEN[^\n]*\n([^\n]*)/.exec(AI_PROMPT)[1].replace(/^.*Leerzeichen und /, '').split(' ').filter(Boolean);
check(allowed.length > 10, 'the allowed characters are listed');
for (const c of allowed) check(charset.has(c), `allowed character ${JSON.stringify(c)} is in the charset`);
for (const c of ['a', 'z', 'A', 'Z', 'ä', 'ö', 'ü', 'Ä', 'Ö', 'Ü', 'ß', '0', '9', ' ']) check(charset.has(c), `${JSON.stringify(c)} is in the charset`);
// the characters it forbids are not
for (const c of ['•', '✓', '§', '°', '×', '÷', '²', '³', '½', '≈', '≠', '≤', '≥', 'π']) check(!charset.has(c) && AI_PROMPT.includes(c), `forbidden ${c} is not in the charset`);

// the example parses as a document with every mark the instruction shows, and no notes
const doc = parseMarkup(AI_PROMPT_EXAMPLE, 'auto', { today: new Date(2026, 10, 26) });
check(doc.format === 'markdown', `the example is read as Markdown (${doc.format})`);
check(doc.notes.length === 0, `the example needs no notes: ${JSON.stringify(doc.notes)}`);
const types = new Set(doc.blocks.map((b) => b.type));
for (const t of ['heading', 'paragraph', 'item', 'table', 'rule']) check(types.has(t), `the example has a ${t}`);
const items = doc.blocks.filter((b) => b.type === 'item');
check(items.some((b) => b.level === 2), 'the example has an indented item');
check(items.some((b) => b.marker === 'check') && items.some((b) => b.marker === 'checked'), 'the example has both check boxes');
check(doc.blocks.some((b) => b.box), 'the example has a box');
const spans = doc.blocks.flatMap((b) => [...(b.lines || []), ...(b.rows || []).flatMap((r) => r.cells)].flat());
check(spans.some((s) => s.bold) && spans.some((s) => s.underline) && spans.some((s) => s.mark) && spans.some((s) => s.color) && spans.some((s) => s.arrow), `the example has bold, underline, highlighter, colour and an arrow: ${JSON.stringify(spans.filter((s) => Object.keys(s).length > 1))}`);
const head = doc.blocks.find((b) => b.type === 'heading');
check(head && head.lines[0].some((s) => s.part === 'center') && head.lines[0].some((s) => s.part === 'right'), 'the example\'s header line is in parts');
// what it writes is all in the charset (the date written as 26.11.2026)
const written = spans.map((s) => s.text || '').join('');
const bad = [...written].filter((c) => !charset.has(c));
check(bad.length === 0, `everything the example writes is in the charset: ${JSON.stringify(bad)}`);

console.log(failures ? `${failures} failure(s)` : 'ai-prompt: all checks passed');
process.exit(failures ? 1 : 0);
