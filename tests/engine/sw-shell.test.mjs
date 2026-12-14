// The service worker's shell (web/sw.js SHELL) holds every module of the app: a file left out
// is not there offline, and an installed app keeps an old copy of it.  No model needed.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const sw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8');
const list = /const SHELL = \[([\s\S]*?)\];/.exec(sw);
check(!!list, 'sw.js has a SHELL list');
const shell = new Set(list ? [...list[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []);

const files = [];
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|wasm)$/.test(e.name)) files.push(path.relative(WEB, p).split(path.sep).join('/'));
  }
};
walk(path.join(WEB, 'js'));
check(files.length > 30, `the app's modules are found (${files.length})`);
for (const f of files) check(shell.has(f), `${f} is in the service worker's shell`);
// and nothing listed is missing
for (const f of shell) if (f !== './') check(fs.existsSync(path.join(WEB, f)), `${f} (in the shell) exists`);

console.log(failures ? `${failures} failure(s)` : `sw-shell: ${files.length} modules in the shell, 0 failures`);
process.exit(failures ? 1 : 0);
