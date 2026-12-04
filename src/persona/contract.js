// Hand-written validator for contract/conversation.json (schema 1).
// No schema library. Rejects unknown keys and unknown schema versions.
//
//   const { validateConversation, loadConversation } = require('./contract');
//   const res = validateConversation(json); // { ok, errors, warnings }
//
// CLI: node src/persona/contract.js contract/fixtures/clean.json
const fs = require('fs');

const SCHEMA = 1;
const TOP_KEYS = new Set(['schema', 'turns']);
const TURN_KEYS = new Set(['i', 'speaker', 'kind', 'text', 't', 'ackText', 'questionText', 'wer', 'textSource']);
const SPEAKERS = new Set(['interviewer', 'candidate']);
const KINDS = new Set(['greeting', 'question', 'ack', 'reminder', 'outro', 'answer', 'unknown']);
const SOURCES = new Set(['heard', 'intended']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

function validateConversation(data) {
  const errors = [];
  const warnings = [];
  const add = (m) => errors.push(m);

  if (!isPlainObject(data)) {
    return { ok: false, errors: ['conversation must be a JSON object'], warnings };
  }
  for (const key of Object.keys(data)) {
    if (!TOP_KEYS.has(key)) add(`unknown top-level key: ${key}`);
  }
  if (data.schema !== SCHEMA) add(`schema must be ${SCHEMA}`);
  if (!Array.isArray(data.turns)) {
    add('turns must be an array');
    return { ok: false, errors, warnings };
  }

  const seen = new Set();
  data.turns.forEach((turn, idx) => {
    const p = `turns[${idx}]`;
    if (!isPlainObject(turn)) { add(`${p} must be an object`); return; }
    for (const key of Object.keys(turn)) {
      if (!TURN_KEYS.has(key)) add(`${p}: unknown key: ${key}`);
    }
    if (!Number.isInteger(turn.i) || turn.i < 0) {
      add(`${p}.i must be a non-negative integer`);
    } else if (seen.has(turn.i)) {
      add(`${p}.i is duplicated (${turn.i})`);
    } else {
      seen.add(turn.i);
    }
    if (!SPEAKERS.has(turn.speaker)) add(`${p}.speaker must be "interviewer" or "candidate"`);
    if (!KINDS.has(turn.kind)) add(`${p}.kind must be one of ${[...KINDS].join(', ')}`);
    if (!isNonEmptyString(turn.text)) add(`${p}.text must be a non-empty string`);
    if (!isFiniteNumber(turn.t) || turn.t < 0) add(`${p}.t must be a finite number >= 0`);
    for (const key of ['ackText', 'questionText']) {
      if (turn[key] !== undefined && !isNonEmptyString(turn[key])) {
        add(`${p}.${key} must be a non-empty string when present`);
      }
    }
    if (turn.wer !== undefined && (!isFiniteNumber(turn.wer) || turn.wer < 0)) {
      add(`${p}.wer must be a finite number >= 0 when present`);
    }
    if (turn.textSource !== undefined && !SOURCES.has(turn.textSource)) {
      add(`${p}.textSource must be "heard" or "intended"`);
    }
  });

  return { ok: errors.length === 0, errors, warnings };
}

function loadConversation(file) {
  // Windows editors often write a UTF-8 BOM; JSON.parse would reject it.
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const data = JSON.parse(raw);
  return { data, ...validateConversation(data) };
}

module.exports = { validateConversation, loadConversation, SCHEMA, TOP_KEYS, TURN_KEYS, SPEAKERS, KINDS, SOURCES };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node src/persona/contract.js <conversation.json>');
    process.exit(2);
  }
  try {
    const res = loadConversation(file);
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } catch (e) {
    console.error(`cannot read ${file}: ${e.message}`);
    process.exit(2);
  }
}
