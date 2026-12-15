// The bias mode of web/js/engine/engine.js (hw/model.py: BIAS_MODES, hw/calibrate.py).
//   node tests/engine/bias-mode.test.mjs [dir with model.json and model.bin]
// 'both' (the default) sharpens the mixture weights by 1 + bias, 'spread' leaves them as predicted;
// both narrow the spread.  Checked on the first step, where both runs are in the same state.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HandwritingModel } from '../../web/js/engine/engine.js';

const dir = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
if (!fs.existsSync(path.join(dir, 'model.json'))) { console.log('SKIP: no model (run scripts/make_engine_fixture.py first)'); process.exit(0); }
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
const bin = fs.readFileSync(path.join(dir, 'model.bin'));
const buf = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };

const model = new HandwritingModel(manifest, buf);
const bias = 0.8, draw = [0.37, 0.5, -0.3, 0.9];
const first = (opts) => { const run = model.begin('Hallo', { kernel: null, ...opts }); const p = Array.from(run.step(...draw)); return { p, pi: Array.from(run.mix.pi), comp: run.last.component, run }; };
const plain = first({ bias }), both = first({ bias, biasMode: 'both' }), spread = first({ bias, biasMode: 'spread' }), zero = first({ bias: 0 });
check(model.biasMode === (manifest.bias_mode === 'spread' ? 'spread' : 'both'), 'the model takes its mode from the manifest');
if (manifest.bias_mode !== 'spread') check(JSON.stringify(plain) === JSON.stringify({ ...both, run: undefined }) || (plain.p.join() === both.p.join() && plain.pi.join() === both.pi.join()), "'both' is the engine as before");
// spread: the weights are the ones predicted (those of a run without bias)
let d = 0; for (let j = 0; j < zero.pi.length; j++) d = Math.max(d, Math.abs(spread.pi[j] - zero.pi[j]));
check(d === 0, `spread keeps the mixture weights (off by ${d})`);
// both: pi ~ pi0^(1+bias)
let s = 0; const sharp = zero.pi.map((v) => { const w = Math.pow(v, 1 + bias); s += w; return w; });
d = 0; for (let j = 0; j < sharp.length; j++) d = Math.max(d, Math.abs(both.pi[j] - sharp[j] / s));
check(d < 1e-9, `both sharpens the weights by 1 + bias (off by ${d})`);
// the spread is narrowed in both modes: same component -> the same offset as 'both'
if (spread.comp === both.comp) check(spread.p[0] === both.p[0] && spread.p[1] === both.p[1], 'same component, same narrowed step');
// a model.json that names the mode writes with it
const named = new HandwritingModel({ ...manifest, bias_mode: 'spread' }, buf);
const viaManifest = (() => { const run = named.begin('Hallo', { bias, kernel: null }); run.step(...draw); return Array.from(run.mix.pi); })();
check(viaManifest.join() === spread.pi.join(), 'bias_mode in model.json selects the mode');
console.log(failures ? `${failures} failures` : 'bias mode: ok');
process.exit(failures ? 1 : 0);
