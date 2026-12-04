// Hand-written validator for contract/conversation.json (schema 1).
// No schema library. Rejects unknown keys, unknown schema versions, and inconsistent
// speaker/kind pairs. Errors carry stable codes so the Node and Python suites can share
// contract/fixtures/invalid/*.json.
//
//   const { validateConversation, loadConversation } = require('./contract');
//   const res = validateConversation(json); // { ok, errors: [{code, message}], warnings }
//
// CLI: node src/persona/contract.js contract/fixtures/clean.json
const fs = require('fs');

const SCHEMA = 1;
const TOP_KEYS = new Set(['schema', 'turns']);
const TURN_KEYS = new Set(['i', 'speaker', 'kind', 'text', 't', 'ackText', 'questionText', 'wer', 'textSource']);
const SPEAKERS = new Set(['interviewer', 'candidate']);
const KINDS = new Set(['greeting', 'question', 'ack', 'reminder', 'outro', 'answer', 'unknown']);
const INTERVIEWER_KINDS = new Set(['greeting', 'question', 'ack', 'reminder', 'outro', 'unknown']);
const CANDIDATE_KINDS = new Set(['answer', 'unknown']);
const SOURCES = new Set(['heard', 'intended']);

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

function validateConversation(data) {
  const errors = [];
  const warnings = [];
  const add = (code, message) => errors.push({ code, message });

  if (!isPlainObject(data)) {
    add('not_object', 'conversation must be a JSON object');
    return { ok: false, errors, warnings };
  }
  for (const key of Object.keys(data)) {
    if (!TOP_KEYS.has(key)) add('unknown_key', `unknown top-level key: ${key}`);
  }
  if (data.schema !== SCHEMA) add('bad_schema', `schema must be ${SCHEMA}`);
  if (!Array.isArray(data.turns)) {
    add('turns_not_array', 'turns must be an array');
    return { ok: false, errors, warnings };
  }

  const seen = new Set();
  const times = [];
  let lastIndex = -1;
  data.turns.forEach((turn, idx) => {
    const p = `turns[${idx}]`;
    if (!isPlainObject(turn)) { add('turn_not_object', `${p} must be an object`); return; }
    for (const key of Object.keys(turn)) {
      if (!TURN_KEYS.has(key)) add('unknown_key', `${p}: unknown key: ${key}`);
    }

    if (!Number.isInteger(turn.i) || turn.i < 0) {
      add('bad_index', `${p}.i must be a non-negative integer`);
    } else if (seen.has(turn.i)) {
      add('duplicate_index', `${p}.i is duplicated (${turn.i})`);
    } else {
      if (turn.i <= lastIndex) {
        add('bad_index_order', `${p}.i must increase in array order`);
      }
      lastIndex = Math.max(lastIndex, turn.i);
      seen.add(turn.i);
    }

    const speakerOk = SPEAKERS.has(turn.speaker);
    if (!speakerOk) add('bad_speaker', `${p}.speaker must be "interviewer" or "candidate"`);
    const kindOk = KINDS.has(turn.kind);
    if (!kindOk) add('bad_kind', `${p}.kind must be one of ${[...KINDS].join(', ')}`);
    if (speakerOk && kindOk) {
      if (turn.speaker === 'candidate' && !CANDIDATE_KINDS.has(turn.kind)) {
        add('bad_speaker_kind', `${p}: a candidate turn must have kind "answer" or "unknown"`);
      }
      if (turn.speaker === 'interviewer' && !INTERVIEWER_KINDS.has(turn.kind)) {
        add('bad_speaker_kind', `${p}: an interviewer turn must not have kind "answer"`);
      }
    }

    if (!isNonEmptyString(turn.text)) add('bad_text', `${p}.text must be a non-empty string`);
    if (!isFiniteNumber(turn.t) || turn.t < 0) {
      add('bad_time', `${p}.t must be a finite number >= 0`);
    } else {
      times.push({ idx, t: turn.t });
    }
    for (const key of ['ackText', 'questionText']) {
      if (turn[key] !== undefined && !isNonEmptyString(turn[key])) {
        add('bad_optional_text', `${p}.${key} must be a non-empty string when present`);
      }
    }
    if (turn.wer !== undefined && (!isFiniteNumber(turn.wer) || turn.wer < 0)) {
      add('bad_wer', `${p}.wer must be a finite number >= 0 when present`);
    }
    if (turn.textSource !== undefined && !SOURCES.has(turn.textSource)) {
      add('bad_text_source', `${p}.textSource must be "heard" or "intended"`);
    }
  });

  // The turns array is the conversation order; the clock must not go backwards.
  for (let k = 1; k < times.length; k += 1) {
    if (times[k].t < times[k - 1].t) {
      add('bad_time_order', `turns[${times[k].idx}].t is earlier than turns[${times[k - 1].idx}].t`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

// JSON.parse silently keeps the last of a set of duplicate keys, which hides a
// hand-edit mistake. This scanner walks the already-valid JSON text and reports
// duplicate object keys as dotted paths. It only needs structure and keys, so it
// tokenizes strings/scalars and ignores their values.
function findDuplicateKeys(text) {
  const tokens = [];
  let i = 0;
  const n = text.length;
  const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r';

  while (i < n) {
    const c = text[i];
    if (isWs(c)) { i += 1; continue; }
    if (c === '{' || c === '}' || c === '[' || c === ']' || c === ':' || c === ',') {
      tokens.push({ type: c });
      i += 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      let value = '';
      while (j < n) {
        const d = text[j];
        if (d === '\\') {
          // Good enough for key comparison; JSON.parse still validates the real text.
          if (j + 1 < n) { value += text[j + 1]; j += 2; } else { j += 1; }
          continue;
        }
        if (d === '"') break;
        value += d;
        j += 1;
      }
      tokens.push({ type: 'string', value });
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < n && !isWs(text[j]) && !'{}[]:,'.includes(text[j])) j += 1;
    tokens.push({ type: 'scalar', value: text.slice(i, j) });
    i = j;
  }

  const duplicates = [];
  let p = 0;

  function parseValue(path) {
    const tok = tokens[p];
    if (!tok) return;
    if (tok.type === '{') { parseObject(path); return; }
    if (tok.type === '[') { parseArray(path); return; }
    p += 1;
  }

  function parseObject(path) {
    p += 1; // {
    const keys = new Set();
    if (tokens[p] && tokens[p].type === '}') { p += 1; return; }
    while (p < tokens.length) {
      const keyTok = tokens[p];
      if (!keyTok || keyTok.type !== 'string') return;
      p += 1;
      if (keys.has(keyTok.value)) duplicates.push([...path, keyTok.value].join('.'));
      keys.add(keyTok.value);
      if (tokens[p] && tokens[p].type === ':') p += 1;
      parseValue([...path, keyTok.value]);
      if (tokens[p] && tokens[p].type === ',') { p += 1; continue; }
      if (tokens[p] && tokens[p].type === '}') { p += 1; return; }
      return;
    }
  }

  function parseArray(path) {
    p += 1; // [
    if (tokens[p] && tokens[p].type === ']') { p += 1; return; }
    let idx = 0;
    while (p < tokens.length) {
      parseValue([...path, String(idx)]);
      idx += 1;
      if (tokens[p] && tokens[p].type === ',') { p += 1; continue; }
      if (tokens[p] && tokens[p].type === ']') { p += 1; return; }
      return;
    }
  }

  parseValue([]);
  return duplicates;
}

function loadConversation(file) {
  // Windows editors often write a UTF-8 BOM; JSON.parse would reject it.
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const data = JSON.parse(raw);
  const result = validateConversation(data);
  const duplicates = findDuplicateKeys(raw);
  if (duplicates.length > 0) {
    result.errors.unshift(...duplicates.map((path) => ({
      code: 'duplicate_key',
      message: `duplicate key: ${path}`,
    })));
    result.ok = false;
  }
  return { data, ...result };
}

module.exports = {
  validateConversation,
  loadConversation,
  findDuplicateKeys,
  SCHEMA,
  TOP_KEYS,
  TURN_KEYS,
  SPEAKERS,
  KINDS,
  INTERVIEWER_KINDS,
  CANDIDATE_KINDS,
  SOURCES,
};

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
    console.log(JSON.stringify({ ok: false, errors: [{ code: 'invalid_json', message: e.message }], warnings: [] }, null, 2));
    process.exit(2);
  }
}
