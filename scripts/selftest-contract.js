// Validates the shared contract fixtures and the negative cases for src/persona/contract.js.
//   node scripts/selftest-contract.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  validateConversation,
  loadConversation,
  findDuplicateKeys,
  SCHEMA,
} = require('../src/persona/contract');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(ROOT, 'contract', 'fixtures');
const INVALID_DIR = path.join(FIXTURE_DIR, 'invalid');

const turn = (over = {}) => ({
  i: 0,
  speaker: 'interviewer',
  kind: 'question',
  text: 'Tell me about yourself.',
  t: 1.5,
  ...over,
});

const cases = [];
const check = (label, ok) => cases.push([label, ok]);
const codes = (res) => res.errors.map((e) => e.code);
const valid = (label, data) => check(label, validateConversation(data).ok === true);
const invalid = (label, data, code) => {
  const res = validateConversation(data);
  check(label, res.ok === false && (!code || codes(res).includes(code)));
};

const fixtures = fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json')).sort();
check('three shared fixtures exist', fixtures.length === 3);
for (const file of fixtures) {
  const data = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8'));
  valid(`fixture ${file}`, data);
}

const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'contract', 'conversation.example.json'), 'utf8'));
valid('conversation.example.json', example);

valid('empty turns allowed', { schema: SCHEMA, turns: [] });
valid('all optional turn fields allowed', {
  schema: SCHEMA,
  turns: [turn({ i: 0, text: 'Can you walk me through your resume?', ackText: 'Sure.', questionText: 'Can you walk me through your resume?', wer: 0.12, textSource: 'heard' })],
});
valid('wer may exceed 1.0', { schema: SCHEMA, turns: [turn({ wer: 1.5 })] });
valid('equal timestamps are allowed', {
  schema: SCHEMA,
  turns: [turn({ i: 0, t: 2 }), turn({ i: 1, t: 2 })],
});
valid('non-contiguous increasing i is allowed', {
  schema: SCHEMA,
  turns: [turn({ i: 0, t: 1 }), turn({ i: 5, t: 2 })],
});
valid('candidate may use unknown kind', { schema: SCHEMA, turns: [turn({ speaker: 'candidate', kind: 'unknown' })] });
valid('interviewer may use unknown kind', { schema: SCHEMA, turns: [turn({ speaker: 'interviewer', kind: 'unknown' })] });
valid('the word resume inside text is not flagged', {
  schema: SCHEMA,
  turns: [turn({ text: 'Your resume mentions Playwright. Can you explain that project?' })],
});

invalid('unknown top-level key', { schema: SCHEMA, turns: [], extra: true }, 'unknown_key');
invalid('unknown turn key', { schema: SCHEMA, turns: [turn({ extra: true })] }, 'unknown_key');
invalid('unknown schema version', { schema: 2, turns: [] }, 'bad_schema');
invalid('schema as a string', { schema: '1', turns: [] }, 'bad_schema');
invalid('turns is not an array', { schema: SCHEMA, turns: {} }, 'turns_not_array');
invalid('turn is not an object', { schema: SCHEMA, turns: ['nope'] }, 'turn_not_object');
invalid('unknown speaker', { schema: SCHEMA, turns: [turn({ speaker: 'system' })] }, 'bad_speaker');
invalid('unknown kind', { schema: SCHEMA, turns: [turn({ kind: 'monologue' })] }, 'bad_kind');
invalid('unknown textSource', { schema: SCHEMA, turns: [turn({ textSource: 'guessed' })] }, 'bad_text_source');
invalid('missing text', { schema: SCHEMA, turns: [turn({ text: undefined })] }, 'bad_text');
invalid('empty text', { schema: SCHEMA, turns: [turn({ text: '   ' })] }, 'bad_text');
invalid('missing t', { schema: SCHEMA, turns: [turn({ t: undefined })] }, 'bad_time');
invalid('negative t', { schema: SCHEMA, turns: [turn({ t: -1 })] }, 'bad_time');
invalid('duplicate i', { schema: SCHEMA, turns: [turn({ i: 0 }), turn({ i: 0 })] }, 'duplicate_index');
invalid('negative i', { schema: SCHEMA, turns: [turn({ i: -1 })] }, 'bad_index');
invalid('negative wer', { schema: SCHEMA, turns: [turn({ wer: -0.1 })] }, 'bad_wer');
invalid('empty ackText', { schema: SCHEMA, turns: [turn({ ackText: '' })] }, 'bad_optional_text');

// Booleans are not numbers. JSON cannot express NaN/Infinity, but the validator
// must still reject them when called in-process.
invalid('boolean i rejected', { schema: SCHEMA, turns: [turn({ i: true })] }, 'bad_index');
invalid('boolean t rejected', { schema: SCHEMA, turns: [turn({ t: true })] }, 'bad_time');
invalid('NaN t rejected', { schema: SCHEMA, turns: [turn({ t: NaN })] }, 'bad_time');
invalid('Infinity t rejected', { schema: SCHEMA, turns: [turn({ t: Infinity })] }, 'bad_time');
invalid('NaN wer rejected', { schema: SCHEMA, turns: [turn({ wer: NaN })] }, 'bad_wer');
invalid('Infinity wer rejected', { schema: SCHEMA, turns: [turn({ wer: Infinity })] }, 'bad_wer');

invalid('candidate with question kind rejected', { schema: SCHEMA, turns: [turn({ speaker: 'candidate' })] }, 'bad_speaker_kind');
invalid('interviewer with answer kind rejected', { schema: SCHEMA, turns: [turn({ kind: 'answer' })] }, 'bad_speaker_kind');
invalid('t going backwards rejected', {
  schema: SCHEMA,
  turns: [turn({ i: 0, t: 5 }), turn({ i: 1, t: 4 })],
}, 'bad_time_order');
invalid('i going backwards rejected', {
  schema: SCHEMA,
  turns: [turn({ i: 1, t: 1 }), turn({ i: 0, t: 2 })],
}, 'bad_index_order');

// Shared invalid fixtures: one manifest drives both the Node and Python suites.
const manifest = JSON.parse(fs.readFileSync(path.join(INVALID_DIR, 'cases.json'), 'utf8'));
const listed = new Set(manifest.cases.map((c) => c.file));
const present = fs.readdirSync(INVALID_DIR).filter((f) => f.endsWith('.json') && f !== 'cases.json');
check('every invalid fixture is in the manifest', present.every((f) => listed.has(f)) && present.length === listed.size);

for (const c of manifest.cases) {
  const file = path.join(INVALID_DIR, c.file);
  const res = c.mode === 'load'
    ? loadConversation(file)
    : validateConversation(JSON.parse(fs.readFileSync(file, 'utf8')));
  check(`shared invalid ${c.file} -> ${c.code}`, res.ok === false && codes(res).includes(c.code));
}

// JSON.parse accepts duplicate keys by keeping the last one; the loader must not.
const dupRaw = fs.readFileSync(path.join(INVALID_DIR, 'duplicate-key.json'), 'utf8');
let parseAcceptsDuplicate = true;
try { JSON.parse(dupRaw); } catch { parseAcceptsDuplicate = false; }
check('duplicate-key fixture is still valid JSON', parseAcceptsDuplicate);
check('duplicate scanner finds a nested duplicate', findDuplicateKeys('{"a":{"b":1,"b":2}}').length === 1);
check('clean fixture loads with no duplicate keys', loadConversation(path.join(FIXTURE_DIR, 'clean.json')).ok === true);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-'));
try {
  const bomFile = path.join(tmp, 'bom.json');
  fs.writeFileSync(bomFile, `\uFEFF${JSON.stringify({ schema: SCHEMA, turns: [turn()] })}`);
  check('UTF-8 BOM file loads', loadConversation(bomFile).ok === true);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

let ok = true;
for (const [label, pass] of cases) {
  if (!pass) ok = false;
  console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${label}`);
}
console.log(ok ? '\nCONTRACT SELFTEST OK' : '\nCONTRACT SELFTEST FAILED');
process.exit(ok ? 0 : 1);
