const crypto = require('crypto');
const FILLERS = new Set(['um', 'uh', 'umm', 'uhh', 'erm', 'hmm']);
const normalize = (s) => String(s || '')
  .toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9'\s]/g, ' ')
  .split(/\s+/).filter((w) => w && !FILLERS.has(w));

/** Word-level edit distance. */
function editDistance(a, b) {
  const m = a.length; const n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Word error rate of `hyp` against `ref` (0 = identical). Can exceed 1. */
function wer(ref, hyp) {
  const r = normalize(ref); const h = normalize(hyp);
  if (!r.length) return h.length ? 1 : 0;
  return editDistance(r, h) / r.length;
}

/** 0..1 similarity (1 = same words in same order). */
function similarity(a, b) {
  const x = normalize(a); const y = normalize(b);
  const len = Math.max(x.length, y.length);
  return len ? 1 - editDistance(x, y) / len : 1;
}

/** Length of the longest common word subsequence. */
function lcsLength(a, b) {
  if (!a.length || !b.length) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [0];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.max(prev[j], cur[j - 1], prev[j - 1] + (a[i - 1] === b[j - 1] ? 1 : 0));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Share of expected words found in order inside `asked` (0..1). */
function containment(expected, asked) {
  const e = normalize(expected); const a = normalize(asked);
  if (!e.length) return a.length ? 0 : 1;
  return lcsLength(e, a) / e.length;
}

/** Stable SHA-256 of the exact answer text, used to detect stale audio. */
function answerHash(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex');
}

module.exports = { normalize, wer, similarity, containment, editDistance, answerHash };
