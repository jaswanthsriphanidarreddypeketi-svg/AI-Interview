// Cross-platform edge-tts wrapper. No new dependencies.
// Resolution order: EDGE_TTS_BIN, a Python that can import edge_tts, then the edge-tts CLI.
// The generated audio is cached by a hash of the spoken text so replay runs are fast.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const VOICE = 'en-US-AriaNeural';
const RATE = '-5%';

function pythonCandidates() {
  const out = [];
  if (process.env.PYTHON) out.push(process.env.PYTHON);
  if (process.platform === 'win32') {
    for (const version of ['Python313', 'Python312', 'Python311', 'Python310']) {
      out.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', version, 'python.exe'));
    }
    out.push('python', 'python3', 'py');
  } else {
    out.push('python3', 'python');
  }
  return [...new Set(out.filter(Boolean))];
}

function probe(command, args) {
  try {
    const r = spawnSync(command, args, { stdio: 'ignore', timeout: 15000, windowsHide: true });
    return r.status === 0;
  } catch {
    return false;
  }
}

let resolved;
function resolveTts() {
  if (resolved !== undefined) return resolved;
  if (process.env.EDGE_TTS_BIN) {
    resolved = { command: process.env.EDGE_TTS_BIN, baseArgs: [], label: process.env.EDGE_TTS_BIN };
    return resolved;
  }
  for (const python of pythonCandidates()) {
    if (probe(python, ['-c', 'import edge_tts'])) {
      resolved = { command: python, baseArgs: ['-m', 'edge_tts'], label: `${python} -m edge_tts` };
      return resolved;
    }
  }
  if (probe('edge-tts', ['--version'])) {
    resolved = { command: 'edge-tts', baseArgs: [], label: 'edge-tts' };
    return resolved;
  }
  resolved = null;
  return resolved;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function run(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      const err = new Error(`edge-tts timed out after ${timeoutMs}ms`);
      err.code = 'tts_timeout';
      reject(err);
    }, Math.max(500, Number(timeoutMs) || 30000));

    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk).slice(-4000); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = new Error(`edge-tts could not start: ${e.message}`);
      err.code = 'tts_unavailable';
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Synthesize `text` to `outFile` (mp3). Resolves with { file, ms, bytes, command, cached:false }. */
async function synthesize(text, outFile, { voice = VOICE, rate = RATE, timeoutMs = 30000 } = {}) {
  const tts = resolveTts();
  if (!tts) {
    const err = new Error('edge-tts is not available (no python with edge_tts and no edge-tts CLI)');
    err.code = 'tts_unavailable';
    throw err;
  }
  const file = path.resolve(outFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const started = Date.now();
  let result;
  try {
    result = await run(tts.command, [
      ...tts.baseArgs,
      '--text', String(text),
      '--voice', voice,
      `--rate=${rate}`,
      '--write-media', file,
      '--no-progress',
    ], timeoutMs);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  const ms = Date.now() - started;
  if (result.code !== 0) {
    fs.rmSync(file, { force: true });
    const err = new Error(`edge-tts failed (${result.code}): ${(result.stderr || result.stdout || '').slice(0, 300)}`);
    err.code = 'tts_failed';
    throw err;
  }
  let bytes = 0;
  try { bytes = fs.statSync(file).size; } catch { /* handled below */ }
  if (!bytes) {
    fs.rmSync(file, { force: true });
    const err = new Error('edge-tts produced an empty file');
    err.code = 'tts_empty';
    throw err;
  }
  return { file, ms, bytes, command: tts.label, cached: false };
}

/**
 * Synthesize with a content-addressed cache. A cache hit returns the cached file with ms: 0.
 * `cacheDir` is optional; without it this is a plain synthesize.
 */
async function synthesizeCached(text, outFile, { cacheDir, voice = VOICE, rate = RATE, timeoutMs = 30000 } = {}) {
  if (!cacheDir) return synthesize(text, outFile, { voice, rate, timeoutMs });
  const key = sha256(`${voice}|${rate}|${text}`);
  const cachedFile = path.join(cacheDir, `${key}.mp3`);
  try {
    const bytes = fs.statSync(cachedFile).size;
    if (bytes > 0) return { file: cachedFile, ms: 0, bytes, command: null, cached: true };
  } catch {
    // miss
  }
  const tmp = `${cachedFile}.${process.pid}.${Date.now()}.tmp.mp3`;
  const result = await synthesize(text, tmp, { voice, rate, timeoutMs });
  try {
    fs.renameSync(tmp, cachedFile);
  } catch (e) {
    if (fs.existsSync(cachedFile)) fs.rmSync(tmp, { force: true });
    else throw e;
  }
  return { ...result, file: cachedFile };
}

module.exports = { resolveTts, synthesize, synthesizeCached, sha256, VOICE, RATE };
