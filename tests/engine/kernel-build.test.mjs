// web/js/engine/kernel.wasm is what tools/wasm-kernel/build.sh makes of hwsyn_kernel.c:
// rebuilt here and compared byte for byte.  Skipped where clang has no wasm32 target.
//   node tests/engine/kernel-build.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const committed = path.join(root, 'web', 'js', 'engine', 'kernel.wasm');
const targets = spawnSync('clang', ['--print-targets'], { encoding: 'utf8' });
if (targets.status !== 0 || !/\bwasm32\b/.test(targets.stdout) || spawnSync('wasm-ld', ['--version']).status !== 0) {
  console.log('SKIP: no clang with the wasm32 target and wasm-ld here; kernel.wasm not rebuilt');
  process.exit(0);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-'));
const out = path.join(tmp, 'kernel.wasm');
const r = spawnSync('sh', [path.join(root, 'tools', 'wasm-kernel', 'build.sh'), out], { encoding: 'utf8' });
if (r.status !== 0) { console.log('FAIL build.sh:', r.stderr || r.stdout); process.exit(1); }
const same = Buffer.compare(fs.readFileSync(out), fs.readFileSync(committed)) === 0;
const clang = spawnSync('clang', ['--version'], { encoding: 'utf8' }).stdout.split('\n')[0];
fs.rmSync(tmp, { recursive: true, force: true });
if (!same) console.log(`FAIL kernel.wasm differs from a fresh build (${clang}): run tools/wasm-kernel/build.sh and commit the result`);
console.log(JSON.stringify({ clang, same }));
process.exit(same ? 0 : 1);
