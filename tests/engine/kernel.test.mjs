// The WebAssembly kernel (web/js/engine/kernel.js) against the JavaScript engine,
// and how it fails.  The step-by-step comparison with the Python reference is
// engine.test.mjs --kernel.
//   node tests/engine/kernel.test.mjs [fixture dir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HandwritingModel, makeRandom, writePiece } from '../../web/js/engine/engine.js';
import { loadKernel, checkKernel, compileKernel, simdSupported, KERNEL_URL } from '../../web/js/engine/kernel.js';

const dir = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
if (!fs.existsSync(path.join(dir, 'model.bin'))) {
  console.log('SKIP: no fixtures (run scripts/make_engine_fixture.py first)');
  process.exit(0);
}
const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'model.json'), 'utf8'));
const bin = fs.readFileSync(path.join(dir, 'model.bin'));
const buffer = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
const wasm = fs.readFileSync(KERNEL_URL);

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };
const reasonOf = async (p) => { try { await p; return null; } catch (e) { return e.reason || String(e); } };
const out = {};

check(simdSupported(), 'this Node has WebAssembly SIMD');

// 1. sound kernel: the self-check passes, by a wide margin
const model = new HandwritingModel(manifest, buffer);
const kernel = await loadKernel(model, wasm);
out.check_diff = +checkKernel(model, kernel).toExponential(2);
check(out.check_diff < 1e-4, `self-check difference ${out.check_diff}`);
out.kernel_mb = +(kernel.bytes / 2 ** 20).toFixed(1);

// 2. free running, same seeds: the same pieces point for point, unless rounding flips a draw
const texts = ['Liebe Grüße', 'Heute ist ein schöner', 'Tag, und morgen wird', 'Ök', 'ÄÖÜß 12,50 € (x)!', 'a', 'Straße 7, 3. Stock'];
let same = 0, n = 0;
for (const t of texts) for (const seed of [1, 2, 3]) {
  const a = writePiece(model, t, { bias: 0.8, random: makeRandom(seed) });
  model.kernel = kernel;
  const b = writePiece(model, t, { bias: 0.8, random: makeRandom(seed) });
  model.kernel = null;
  let d = a.count === b.count ? 0 : Infinity;
  if (a.count === b.count) for (let i = 0; i < a.points.length; i += 3) d = Math.max(d, Math.abs(a.points[i] - b.points[i]), Math.abs(a.points[i + 1] - b.points[i + 1]), a.points[i + 2] === b.points[i + 2] ? 0 : Infinity);
  n++; if (d < 0.5) same++;           // model units: a letter is about 100
}
out.free_same = `${same}/${n}`;
check(same >= n - 2, `free running: ${same} of ${n} pieces the same`);

// 3. other alphabet sizes: the window rows follow V (a model with fewer or more characters)
function withAlphabet(V) {
  const w = model.w, H = 400, tensors = [], parts = [];
  let offset = 0;
  const charset = [...manifest.charset].slice(0, V - 1);
  for (let i = 0; charset.length < V - 1; i++) charset.push(String.fromCodePoint(0x3b1 + i));   // Greek letters
  const rowsFor = (name, a) => {
    // [x(3) | window(V)] or [x(3) | below(H) | window(V)]: window rows cut or repeated
    const first = name === 'lstm1.W_xh' ? 3 : 3 + H, V0 = manifest.alphabet, G = 4 * H;
    const rows = [...Array(first).keys(), ...Array.from({ length: V }, (_, v) => first + (v % V0)), ...Array.from({ length: a.length / G - first - V0 }, (_, j) => first + V0 + j)];
    const o = new Float32Array(rows.length * G);
    rows.forEach((r, i) => o.set(a.subarray(r * G, (r + 1) * G), i * G));
    return o;
  };
  for (const t of manifest.tensors) {
    const a = t.name.endsWith('.W_xh') ? rowsFor(t.name, w[t.name]) : w[t.name];
    tensors.push({ name: t.name, offset, length: a.length }); parts.push(a); offset += 4 * a.length;
  }
  const buf = new Uint8Array(offset);
  let o = 0; for (const a of parts) { buf.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), o); o += a.byteLength; }
  return new HandwritingModel({ ...manifest, dtype: 'float32', alphabet: V, charset: charset.join(''), tensors }, buf.buffer);
}
for (const V of [60, 140]) {
  const m = withAlphabet(V), k = await loadKernel(m, wasm);
  const d = checkKernel(m, k);
  check(d < 1e-4, `alphabet ${V}: self-check difference ${d}`);
  const text = [...m.charset].slice(V - 12).join('');     // the characters at the end of the alphabet
  const a = m.begin(text, { kernel: null }), b = m.begin(text, { kernel: k }), r = makeRandom(5);
  let worst = 0;
  for (let i = 0; i < 40; i++) {
    const dr = [r.uniform(), r.normal(), r.normal(), r.uniform()];
    a.step(...dr); b.step(...dr);
    for (let u = 0; u < a.U; u++) worst = Math.max(worst, Math.abs(a.phi[u] - b.phi[u]));
  }
  check(worst < 1e-4 && Math.abs(a.offsets.at(-2) - b.offsets.at(-2)) < 1e-3, `alphabet ${V}: attention differs by ${worst}`);
  out[`alphabet_${V}`] = +d.toExponential(2);
}

// 4. failures, each with its reason
check(await reasonOf(loadKernel({ ...model, H: 512 }, wasm)) === 'model', 'another network size: reason "model"');
check(await reasonOf(loadKernel(withAlphabet(300), wasm)) === 'model', 'an alphabet over 256: reason "model"');
check(await reasonOf(compileKernel(wasm.subarray(0, wasm.length >> 1))) === 'file', 'a file cut off: reason "file"');
check(await reasonOf(compileKernel(new URL('./missing.wasm', KERNEL_URL))) === 'file', 'a missing file: reason "file"');
// instantiate failing at run time (the way a device short of memory fails it): a module whose start traps
const trap = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 8, 1, 0, 10, 5, 1, 3, 0, 0, 11]));
check(await reasonOf(loadKernel(model, trap)) === 'memory', 'instantiate fails at run time: reason "memory"');
const realValidate = WebAssembly.validate;
WebAssembly.validate = () => false;                     // a browser without SIMD
check(!simdSupported() && await reasonOf(compileKernel(wasm)) === 'simd', 'no SIMD: reason "simd"');
WebAssembly.validate = realValidate;
const broken = { ...kernel, forward(run) { kernel.forward(run); run.head[20] += 0.05; } };   // computes something else
let why = null;
try { checkKernel(model, broken); } catch (e) { why = e.reason; }
check(why === 'check', 'a kernel that computes something else fails the self-check');

// 5. one run at a time: an older run cannot step on the state of a newer one
const r1 = model.begin('eins', { kernel }), r2 = model.begin('zwei', { kernel });
r2.step(0.5, 0, 0, 0.9);
let threw = false;
try { r1.step(0.5, 0, 0, 0.9); } catch (_) { threw = true; }
check(threw, 'stepping a run whose kernel started another one throws');

// 6. many pieces in a row: no growth of the kernel's memory
const before = kernel.bytes, mem0 = process.memoryUsage().heapUsed;
model.kernel = kernel;
const rnd = makeRandom(11);
for (let i = 0; i < 200; i++) writePiece(model, i % 2 ? 'Guten Morgen' : 'ab', { random: rnd });
model.kernel = null;
const k2 = await loadKernel(model, wasm);   // a second kernel: its own memory, the same size
check(k2.bytes === before, 'a second kernel has the same memory');
out.heap_growth_mb_200_pieces = +((process.memoryUsage().heapUsed - mem0) / 2 ** 20).toFixed(1);

console.log(JSON.stringify({ ...out, failures }));
process.exit(failures ? 1 : 0);
