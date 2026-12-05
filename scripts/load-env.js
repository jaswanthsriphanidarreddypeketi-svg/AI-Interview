// Minimal .env loader with no dependency.
//
// Local runs only: if .env is absent (CI, fresh clone) this is a no-op.
// Existing non-empty environment variables win, and values are never printed or logged.
// Supports `KEY=value`, `export KEY=value`, surrounding quotes, and `#` comments.
const fs = require('fs');
const path = require('path');

const DEFAULT_FILE = path.join(__dirname, '..', '.env');

function loadEnv(file = DEFAULT_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return false;
  }
  text = text.replace(/^\uFEFF/, '');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    const quoted = value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
    if (quoted) value = value.slice(1, -1);
    const current = process.env[match[1]];
    if (current === undefined || current === '') process.env[match[1]] = value;
  }
  return true;
}

module.exports = { loadEnv, DEFAULT_FILE };
