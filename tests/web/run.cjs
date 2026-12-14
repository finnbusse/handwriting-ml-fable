// Runs every web test in sequence; exits non-zero if any fails.
// Usage: node tests/web/run.cjs
const { spawnSync } = require('child_process');
const path = require('path');
const tests = ['test_capture.cjs', 'test_undo.cjs', 'test_erase.cjs', 'test_erase_edges.cjs', 'test_display.cjs', 'test_qa.cjs', 'test_outbox.cjs', 'test_safety.cjs', 'test_library.cjs', 'test_offline.cjs', 'test_writers.cjs', 'test_screens.cjs', 'test_generate.cjs', ['test_page_mode.cjs', { PAGE_GROUP: '1' }], ['test_page_mode.cjs', { PAGE_GROUP: '2' }], ['test_page_mode.cjs', { PAGE_GROUP: '3' }], 'test_format_help.cjs', 'test_editor.cjs', 'test_kernel.cjs', 'perf_write.cjs', ['test_hardening.cjs', { HARDEN_GROUP: '1' }], ['test_hardening.cjs', { HARDEN_GROUP: '2' }], 'test_models.cjs', 'test_training.cjs'];
let failed = [];
// the page mode's PDF tools (download, share); a line of its own, as the list above changes often
tests.push('test_pdf_share.cjs');
// an entry is a file, or [file, env] for a file run in parts (each run has 300 s)
tests.push(['test_page_mode.cjs', { PAGE_GROUP: 'run' }]);   // the page mode's run of hours (GROUPS.run); apart from the list, which changes often
for (const entry of tests) {
  const [t, env] = Array.isArray(entry) ? entry : [entry, null];
  const name = env ? `${t} (${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')})` : t;
  console.log(`\n== ${name}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, t)], { stdio: 'inherit', timeout: 300000, env: { ...process.env, ...env } });
  if (r.status !== 0) failed.push(name);
}
console.log(failed.length ? `\nFAILED: ${failed.join(', ')}` : `\nall ${tests.length} test runs passed`);
process.exit(failed.length ? 1 : 0);
