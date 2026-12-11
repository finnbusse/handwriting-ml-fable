// The engine pool of the page mode (web/js/generate/engine-client.js: createEnginePool) with
// stand-in engines: the order pieces are handed out in, a queue as long as a text of
// 400 000 characters and more, retries, and replacing engines that die over a run of hours.
import { createEnginePool, RENEW_WINDOW_MS } from '../../web/js/generate/engine-client.js';

let failures = 0;
const check = (ok, msg, extra = '') => { if (!ok) { failures++; console.log('FAIL', msg, extra); } };
const tick = () => new Promise((r) => setTimeout(r));

/** Stand-in engines.  plan(job, engine) -> 'ok' | 'fail' (the piece fails, the engine lives) |
 *  'die' (the engine dies with it, as on a crash) | 'hold' (no answer; cancel() rejects it). */
function bench(plan = () => 'ok') {
  const made = [], seen = [];
  const make = () => {
    let dead = null;
    const e = {
      n: made.length + 1, ready: Promise.resolve({}), heard: Date.now(),
      get failed() { return !!dead; },
      writePiece(job) {
        if (dead) return Promise.reject(dead);
        seen.push({ job, engine: e.n });
        return new Promise((resolve, reject) => {
          const how = plan(job, e);
          const answer = () => {
            if (how === 'ok') resolve({ id: job.id });
            else if (how === 'fail') reject(new Error('piece failed'));
            else { dead = new Error('worker died'); reject(dead); }
          };
          if (how === 'hold') e.pending = reject; else setImmediate(answer);
        });
      },
      cancel() { if (e.pending) { const c = new Error('cancelled'); c.cancelled = true; e.pending(c); e.pending = null; } },
      terminate() { e.gone = true; e.cancel(); },
    };
    made.push(e);
    return e;
  };
  return { make, made, seen };
}

// 1. order: text order, a `first` piece ahead of the queue, everything handed out once
{
  const b = bench();
  const pool = createEnginePool({}, null, 3, { createEngine: b.make });
  const out = await Promise.all([...Array(10).keys()].map((id) => pool.writePiece({ id, first: id === 7 })));
  check(out.every((o, id) => o.id === id), 'each piece gets its own result');
  check(b.seen.map((s) => s.job.id).join() === '0,1,2,7,3,4,5,6,8,9', 'handed out in text order, the first piece ahead of the queue', b.seen.map((s) => s.job.id).join());
  check(b.seen.every((s) => !('first' in s.job)), 'the engines do not get `first`');
  pool.terminate();
}

// 1b. `after: n`: in after the first n queued (a piece written again soon, not at the end of a
//     long text: page-view.js, writeRest); at the end when fewer are queued
{
  const b = bench((job) => (job.id < 2 ? 'hold' : 'ok'));
  const pool = createEnginePool({}, null, 2, { createEngine: b.make });
  const jobs = [...Array(20).keys()].map((id) => pool.writePiece({ id }).then(() => 'ok', (e) => (e.cancelled ? 'cancelled' : e.message)));
  await tick();
  // 0 and 1 are held by the two engines; 2..19 wait
  const soon = pool.writePiece({ id: 100, after: 4 });
  const front = pool.writePiece({ id: 101, after: 0 });
  const beyond = pool.writePiece({ id: 102, after: 1000 });
  for (const e of b.made) e.cancel();      // 0 and 1 cancelled: the rest goes on
  await Promise.all([soon, front, beyond]);
  const ids = b.seen.map((s) => s.job.id);
  check(ids.join() === '0,1,101,2,3,4,5,100,6,7,8,9,10,11,12,13,14,15,16,17,18,19,102', '`after: n` goes in after the first n queued, at the end when fewer are queued', ids.join());
  check(b.seen.every((s) => !('after' in s.job)), 'the engines do not get `after`');
  await Promise.all(jobs);
  pool.terminate();
}

// 2. a queue as long as a text of 400 000 characters (about 22 000 pieces) and more: handed out in
//    text order, each piece once, in time linear in the pieces (Array.prototype.shift on so large
//    an array moved every item for every piece)
const took = {};
for (const n of [22000, 110000]) {
  const b = bench();
  const pool = createEnginePool({}, null, 4, { createEngine: b.make });
  const t0 = performance.now();
  const jobs = [];
  for (let id = 0; id < n; id++) jobs.push(pool.writePiece({ id, first: id === 5000 }));
  const out = await Promise.all(jobs);
  const ms = performance.now() - t0;
  const ids = b.seen.map((s) => s.job.id);
  const want = [0, 1, 2, 3, 5000, ...[...Array(n).keys()].filter((i) => i > 3 && i !== 5000)];
  check(out.length === n && out.every((o, id) => o.id === id), `${n} pieces: each its own result`);
  check(ids.length === n && ids.every((id, k) => id === want[k]), `${n} pieces: handed out in text order, once each`, ids.slice(0, 8).join());
  // generous for a loaded machine
  check(ms < 20000, `${n} pieces queued and written in ${Math.round(ms)} ms`);
  console.log(`queue of ${n}: ${Math.round(ms)} ms`);
  took[n] = ms;
  pool.terminate();
}
// five times the pieces: about five times the time (it was 20-25 times: 0.4 s, then 7.8 s)
check(took[110000] < 12 * took[22000] + 1000, `the queue grows linearly: ${Math.round(took[22000])} ms, then ${Math.round(took[110000])} ms`);

// 3. cancel: what is queued and running rejects as cancelled, nothing is handed out afterwards
{
  const b = bench((job) => (job.id < 2 ? 'hold' : 'ok'));
  const pool = createEnginePool({}, null, 2, { createEngine: b.make });
  const jobs = [...Array(30).keys()].map((id) => pool.writePiece({ id }).then(() => 'ok', (e) => (e.cancelled ? 'cancelled' : 'failed')));
  await tick();
  pool.cancel();
  const out = await Promise.all(jobs);
  check(out.every((o) => o === 'cancelled'), 'cancel: every piece queued or running is cancelled', out.join());
  check(b.seen.length === 2, 'cancel: nothing handed out after it', String(b.seen.length));
  pool.terminate();
}

// 4. a piece that fails is tried once more, then rejected (page-view.js puts it
//    back once, a few pieces on); the others go on
{
  const tries = new Map();
  const b = bench((job) => { tries.set(job.id, (tries.get(job.id) || 0) + 1); return job.id === 3 ? 'fail' : 'ok'; });
  const pool = createEnginePool({}, null, 3, { createEngine: b.make });
  const out = await Promise.all([...Array(12).keys()].map((id) => pool.writePiece({ id }).then(() => 'ok', (e) => e.message)));
  check(out.filter((o) => o !== 'ok').join() === 'piece failed' && out[3] === 'piece failed', 'a failing piece is rejected, the rest written', out.join());
  check(tries.get(3) === 2, 'a failing piece is tried twice', String(tries.get(3)));
  const again = await pool.writePiece({ id: 3 }).then(() => 'ok', (e) => e.message);
  check(again === 'piece failed' && tries.get(3) === 4 && pool.size === 3, 'put back, it is tried twice more; no engine is lost over it');
  pool.terminate();
}

// 5. a run of hours (about 6.5 h for 400 000 characters on a desktop): an engine dies now and then,
//    every 20 minutes, and is replaced every time; before, the replacements were counted over the
//    whole run and after `size` + 1 of them every death dropped an engine for good
{
  let clock = 0;
  let k = 0;
  const b = bench(() => (++k % 20 === 0 ? 'die' : 'ok'));   // one piece in 20 kills its engine
  const pool = createEnginePool({}, null, 3, { createEngine: b.make, now: () => clock });
  const out = [];
  for (let id = 0; id < 400; id++) {
    clock += 60 * 1000;           // a minute per piece: 400 minutes
    out.push(await pool.writePiece({ id }).then(() => 'ok', (e) => e.message));
  }
  const died = b.made.filter((e) => e.failed).length;
  check(out.every((o) => o === 'ok'), 'over hours with an engine dying now and then: every piece is written', out.filter((o) => o !== 'ok').length);
  check(pool.size === 3 && died >= 15 && b.made.length === 3 + died, `the pool keeps its ${pool.size} engines through ${died} deaths`, `${b.made.length} made`);
  pool.terminate();
}

// 6. many deaths close together (a worker that cannot run here) still drop engines, as before:
//    `size` + 1 replacements within RENEW_WINDOW_MS, then the dead are dropped and, with none left,
//    the pieces fail instead of starting workers without end
{
  const clock = 1e9;
  const b = bench(() => 'die');
  const pool = createEnginePool({}, null, 2, { createEngine: b.make, now: () => clock });
  const out = await Promise.all([...Array(20).keys()].map((id) => pool.writePiece({ id }).then(() => 'ok', (e) => e.message)));
  check(pool.size === 0 && b.made.length === 2 + 3, 'engines that keep dying: dropped after size + 1 replacements', `${pool.size} left, ${b.made.length} made`);
  check(out.every((o) => o === 'worker died' || o === 'no engine left') && out.includes('no engine left'), 'and with none left the pieces fail', out.join());
  check(await pool.writePiece({ id: 99 }).then(() => 'ok', (e) => e.message) === 'no engine left', 'a piece asked for afterwards fails at once');
  pool.terminate();
}

// 7. the window: replacements older than RENEW_WINDOW_MS no longer count
{
  let clock = 0, once = 0;
  // piece 0 kills every engine it is given; piece 1 kills the first one only
  const b = bench((job) => (job.id === 0 || (job.id === 1 && once++ === 0) ? 'die' : 'ok'));
  const pool = createEnginePool({}, null, 1, { createEngine: b.make, now: () => clock });
  const first = await pool.writePiece({ id: 0 }).then(() => 'ok', (e) => e.message);
  check(first === 'worker died' && pool.size === 1 && b.made.length === 3, 'one engine, a piece that kills two: replaced twice (size + 1)', `${pool.size} ${b.made.length}`);
  clock += RENEW_WINDOW_MS;       // later, and other pieces written meanwhile: those two no longer count
  const between = await pool.writePiece({ id: 2 }).then(() => 'ok', (e) => e.message);
  const second = await pool.writePiece({ id: 1 }).then(() => 'ok', (e) => e.message);
  check(between === 'ok' && second === 'ok' && pool.size === 1 && b.made.length === 4, `${RENEW_WINDOW_MS / 60000} minutes later a death is made good again`, `${second} ${pool.size} ${b.made.length}`);
  pool.terminate();
}

// 8. a worker that dies on every piece, slowly (minutes a piece on a slow phone, one engine at
//    2 GB): the deaths are never close together, but no piece comes out between them, so the
//    engine is dropped after `size` + 1 replacements as before and the pieces fail (the run
//    pauses) instead of each piece being tried without end
{
  let clock = 0;
  const b = bench(() => { clock += 3 * 60 * 1000; return 'die'; });   // each death 3 minutes after the last
  const pool = createEnginePool({}, null, 1, { createEngine: b.make, now: () => clock });
  const out = await Promise.all([...Array(50).keys()].map((id) => pool.writePiece({ id }).then(() => 'ok', (e) => e.message)));
  check(pool.size === 0 && b.made.length === 1 + 2, 'an engine dying on every piece, minutes apart: dropped after size + 1 replacements', `${pool.size} left, ${b.made.length} made, ${clock / 60000} min`);
  check(out.every((o) => o === 'worker died' || o === 'no engine left') && out.filter((o) => o === 'no engine left').length >= 48, 'and the pieces fail instead of being tried without end', out.join());
  pool.terminate();
}

// 9. ... while the same deaths, minutes apart, with a piece written between them are made good
//    every time (the case of 5 with one engine)
{
  let clock = 0, k = 0;
  const b = bench(() => { clock += 90 * 1000; return ++k % 2 === 0 ? 'die' : 'ok'; });   // a piece in 1.5 min, every second one kills
  const pool = createEnginePool({}, null, 1, { createEngine: b.make, now: () => clock });
  const out = [];
  for (let id = 0; id < 40; id++) out.push(await pool.writePiece({ id }).then(() => 'ok', (e) => e.message));
  const died = b.made.filter((e) => e.failed).length;
  check(out.every((o) => o === 'ok') && pool.size === 1 && died >= 30, `deaths minutes apart with pieces written between them: every piece written through ${died} deaths`, `${out.filter((o) => o !== 'ok').length} failed, ${pool.size} left`);
  pool.terminate();
}

console.log(JSON.stringify({ failures }));
process.exit(failures ? 1 : 0);
