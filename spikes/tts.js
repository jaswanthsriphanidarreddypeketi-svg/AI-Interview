// Phase 0c scratch helper: generate speech with edge-tts through child_process.
// Cross-platform: tries an explicit binary/env first, then python3/python/py, then the edge-tts CLI.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const VOICE = 'en-US-AriaNeural';
const RATE = '-5%';

function pythonCandidates() {
  const out = [];
  if (process.env.PYTHON) out.push(process.env.PYTHON);
  if (process.platform === 'win32') {
    for (const v of ['Python313', 'Python312', 'Python311', 'Python310']) {
      out.push(path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', v, 'python.exe'));
    }
    out.push('python', 'python3', 'py');
  } else {
    out.push('python3', 'python');
  }
  return [...new Set(out.filter(Boolean))];
}

function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
  return r.status === 0;
}

let resolved;
function resolveTts() {
  if (resolved !== undefined) return resolved;
  if (process.env.EDGE_TTS_BIN) { resolved = { command: process.env.EDGE_TTS_BIN, baseArgs: [], label: process.env.EDGE_TTS_BIN }; return resolved; }
  for (const py of pythonCandidates()) {
    if (probe(py, ['-c', 'import edge_tts'])) { resolved = { command: py, baseArgs: ['-m', 'edge_tts'], label: `${py} -m edge_tts` }; return resolved; }
  }
  if (probe('edge-tts', ['--version'])) { resolved = { command: 'edge-tts', baseArgs: [], label: 'edge-tts' }; return resolved; }
  resolved = null;
  return resolved;
}

/** Synthesize `text` to `outFile` (mp3). Returns timing + the resolved command. */
function synthesize(text, outFile) {
  const tts = resolveTts();
  if (!tts) throw new Error('edge-tts is not available (no python with edge_tts and no edge-tts CLI)');
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  const started = Date.now();
  const r = spawnSync(tts.command, [
    ...tts.baseArgs,
    '--text', text,
    '--voice', VOICE,
    `--rate=${RATE}`,
    '--write-media', path.resolve(outFile),
    '--no-progress',
  ], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  const ms = Date.now() - started;
  if (r.status !== 0) {
    throw new Error(`edge-tts failed (${r.status}): ${(r.stderr || r.stdout || '').slice(0, 500)}`);
  }
  return { ms, bytes: fs.statSync(outFile).size, command: tts.label };
}

module.exports = { resolveTts, synthesize, VOICE, RATE };
