// Replay cache for generated persona answers. The cache is JSON so it can be inspected by hand.
// It is written under reports/ (gitignored) by default and never contains the persona name.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalize } = require('../qa/text');

const SCHEMA = 1;

function loadCache(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (data && data.schema === SCHEMA && data.entries && typeof data.entries === 'object') return data;
  } catch {
    // Missing or corrupt cache is treated as empty; a live run can rebuild it.
  }
  return { schema: SCHEMA, entries: {} };
}

function saveCache(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Windows may refuse to replace an existing file; fall back to a direct write.
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    fs.rmSync(tmp, { force: true });
  }
}

function makeKey({ model, personaId, question }) {
  const material = `${model || ''}\n${personaId || ''}\n${normalize(question).join(' ')}`;
  return crypto.createHash('sha256').update(material).digest('hex');
}

function getEntry(cache, key) {
  const entry = cache && cache.entries && cache.entries[key];
  return entry && typeof entry.text === 'string' && entry.text.trim() ? entry : null;
}

function setEntry(cache, key, value) {
  if (!cache.entries) cache.entries = {};
  cache.entries[key] = value;
  return cache;
}

module.exports = { SCHEMA, loadCache, saveCache, makeKey, getEntry, setEntry };
