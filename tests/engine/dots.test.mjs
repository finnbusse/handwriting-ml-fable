// The dot rule of the quality check with a model's own dot length
// (model.json dot_max_length, hw/dots.py): countDots and judgePiece count what
// hw/prep.py dot_strokes counts for the same length.  No model needed.
import { countDots, judgePiece, expectedDots, DOT_MAX_LENGTH } from '../../web/js/generate/layout.js';

let failures = 0;
const check = (ok, msg) => { if (!ok) { failures++; console.log('FAIL', msg); } };

// A word of small letters on the line y = 0 (y points down, 1.0 = x-height) and
// one short stroke of the given length well above them.
function piece(dotLength, scale = 1) {
  const pts = [];
  for (let k = 0; k <= 40; k++) pts.push([0.15 * k, k % 2 ? -1 : 0, k === 40 ? 1 : 0]);
  const n = 8;
  for (let k = 0; k <= n; k++) pts.push([2 + (dotLength * k) / n, -1.7, k === n ? 1 : 0]);
  const p = new Float32Array(3 * pts.length);
  pts.forEach(([x, y, e], i) => { p[3 * i] = x * scale; p[3 * i + 1] = y * scale; p[3 * i + 2] = e; });
  return p;
}

check(countDots(piece(0.3)) === 1, 'a short dot counts under the fixed rule');
check(countDots(piece(0.7)) === 0, 'a dash of 0.7 xh is no dot under the fixed rule');
check(countDots(piece(0.7), DOT_MAX_LENGTH) === 0, 'the default length is the fixed rule');
check(countDots(piece(0.7), 1.0) === 1, 'a dash of 0.7 xh is a dot for a hand whose dots are dashes');
check(countDots(piece(1.3), 1.0) === 0, 'a bar of 1.3 xh stays a bar');

const result = (dotLength) => ({ text: 'in', ok: true, problems: [], count: 50, points: piece(dotLength, 100) });
check(expectedDots('in') === 1, 'one dot expected');
check(judgePiece(result(0.7), 'in', 100).missingDots === 1, 'fixed rule: the dash is missed');
check(judgePiece(result(0.7), 'in', 100, null).missingDots === 1, 'a model without its own length keeps the fixed rule');
check(judgePiece(result(0.7), 'in', 100, 1.0).missingDots === 0, "the model's own length finds the dash");
check(judgePiece(result(0.3), 'in', 100, 1.0).missingDots === 0, 'a short dot is found either way');

console.log(JSON.stringify({ failures }));
process.exit(failures ? 1 : 0);
