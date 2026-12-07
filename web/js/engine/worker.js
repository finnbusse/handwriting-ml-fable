// Runs the network off the main thread (module worker).
//
//   -> { type: 'load', manifest, model, kernel? }               (model: a Blob of model.bin, read here; kernel: 'js' | 'wasm')
//   <- { type: 'ready', charset, xhModel, gapXh, kernel, reason? }   (kernel: what computes; reason: why not 'wasm' when asked)
//   -> { type: 'write', id, text, bias, seed, tries? }           (tries: a cap; without it the app's policy, layout.js: anotherAttempt)
//   <- { type: 'progress', id, attempt, steps }                 (about ten times a second)
//   <- { type: 'done', id, result: { text, points, count, ok, problems, finished, attempt, missingDots, ms } }
//   -> { type: 'cancel' }                                       (the current and queued pieces are dropped)
//   -> { type: 'bench' }                                        ("Tempo messen": the same steps with both computations)
//   <- { type: 'bench', js, wasm }                              (steps a second; wasm null without the kernel)
//   <- { type: 'error', id?, message }
import { HandwritingModel, makeRandom } from './engine.js';
import { loadKernel, checkKernel } from './kernel.js';
import { judgePiece, betterAttempt, anotherAttempt } from '../generate/layout.js';

let model = null;
let kernel = null;           // the WebAssembly kernel, when asked for and sound
let generation = 0;          // bumped by 'cancel'; running work checks it and stops

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function write({ id, text, bias = 0.8, seed, tries }) {
  const mine = generation;
  const random = makeRandom(seed);
  const t0 = performance.now();
  let best = null;
  for (let attempt = 1; ; attempt++) {
    const run = model.begin(text, { bias });
    let lastReport = performance.now();
    while (!run.done) {
      run.step(random.uniform(), random.normal(), random.normal(), random.uniform());
      if ((run.steps & 31) === 0) {
        const now = performance.now();
        if (now - lastReport > 100) {
          lastReport = now;
          self.postMessage({ type: 'progress', id, attempt, steps: run.steps });
          await pause();                         // lets a 'cancel' message through
          if (mine !== generation) return;
        }
      }
    }
    const result = run.finish();
    result.attempt = attempt;
    judgePiece(result, run.norm, model.xhModel);      // missing dots, drift below the line
    if (best === null || betterAttempt(result, best)) best = result;
    if (!anotherAttempt(best, attempt, tries)) break;   // the best attempt is kept
  }
  if (mine !== generation) return;
  best.ms = Math.round(performance.now() - t0);
  delete best.where;                                  // only the judge needed it
  self.postMessage({ type: 'done', id, result: best }, [best.points.buffer]);
}

// "Tempo messen": a fixed piece and seed, the two computations in turns (A, B, A, B ...)
// so that a busy device slows both alike.  4 x 100 steps each after 40 to warm up: the
// whole measurement, the model read in a fresh worker included, took 3.3 s in Chromium on
// a server core (JavaScript 176 steps a second).
const BENCH_TEXT = 'Heute ist ein schöner', BENCH_ROUNDS = 4, BENCH_STEPS = 100, BENCH_WARM = 40;

function bench() {
  const kernels = kernel ? [null, kernel] : [null];
  const time = kernels.map(() => 0);
  const runs = kernels.map(() => null), random = kernels.map(() => makeRandom(1));
  const steps = (j, n) => {
    const t0 = performance.now();
    for (let i = 0; i < n; i++) {
      if (!runs[j] || runs[j].done) runs[j] = model.begin(BENCH_TEXT, { bias: 0.8, kernel: kernels[j] });
      const r = random[j];
      runs[j].step(r.uniform(), r.normal(), r.normal(), r.uniform());
    }
    return performance.now() - t0;
  };
  kernels.forEach((_, j) => steps(j, BENCH_WARM));
  for (let k = 0; k < BENCH_ROUNDS; k++) kernels.forEach((_, j) => { time[j] += steps(j, BENCH_STEPS); });
  const rate = (j) => Math.round(BENCH_ROUNDS * BENCH_STEPS / (time[j] / 1000));
  return { js: rate(0), wasm: kernel ? rate(1) : null };
}

// Pieces wait in order behind the model being read.
let queue = Promise.resolve();
self.onmessage = (event) => {
  const msg = event.data;
  if (msg.type === 'load') {
    queue = msg.model.arrayBuffer().then(async (buffer) => {
      model = new HandwritingModel(msg.manifest, buffer);
      let reason;
      if (msg.kernel === 'wasm') {
        try { kernel = await loadKernel(model); checkKernel(model, kernel); }
        catch (e) { kernel = null; reason = e.reason || 'file'; console.warn(e); }
        model.kernel = kernel;
      }
      self.postMessage({ type: 'ready', charset: model.charset, xhModel: model.xhModel, gapXh: model.gapXh,
                         kernel: model.kernel ? 'wasm' : 'js', reason });
    }).catch((e) => self.postMessage({ type: 'error', message: String(e && e.message || e) }));
  } else if (msg.type === 'cancel') {
    generation++;
  } else if (msg.type === 'bench') {
    queue = queue.then(() => self.postMessage({ type: 'bench', ...bench() }))
      .catch((e) => self.postMessage({ type: 'error', message: String(e && e.message || e) }));
  } else if (msg.type === 'write') {
    const mine = generation;
    queue = queue.then(() => {
      if (!model) throw new Error('model not loaded');
      return mine === generation ? write(msg) : null;
    }).catch((e) => self.postMessage({ type: 'error', id: msg.id, message: String(e && e.message || e) }));
  }
};
