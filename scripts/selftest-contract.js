// Validates the shared contract fixtures and the negative cases for src/persona/contract.js.
//   node scripts/selftest-contract.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateConversation, loadConversation, SCHEMA } = require('../src/persona/contract');

const ROOT = path.resolve(__dirname, '..');
const FIXTURE_DIR = path.join(ROOT, 'contract', 'fixtures');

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
const invalid = (label, data) => check(label, validateConversation(data).ok === false);
const valid = (label, data) => check(label, validateConversation(data).ok === true);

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
valid('the word resume inside text is not flagged', {
  schema: SCHEMA,
  turns: [turn({ text: 'Your resume mentions Playwright. Can you explain that project?' })],
});

invalid('unknown top-level key', { schema: SCHEMA, turns: [], extra: true });
invalid('unknown turn key', { schema: SCHEMA, turns: [turn({ extra: true })] });
invalid('unknown schema version', { schema: 2, turns: [] });
invalid('schema as a string', { schema: '1', turns: [] });
invalid('turns is not an array', { schema: SCHEMA, turns: {} });
invalid('turn is not an object', { schema: SCHEMA, turns: ['nope'] });
invalid('unknown speaker', { schema: SCHEMA, turns: [turn({ speaker: 'system' })] });
invalid('unknown kind', { schema: SCHEMA, turns: [turn({ kind: 'monologue' })] });
invalid('unknown textSource', { schema: SCHEMA, turns: [turn({ textSource: 'guessed' })] });
invalid('missing text', { schema: SCHEMA, turns: [turn({ text: undefined })] });
invalid('empty text', { schema: SCHEMA, turns: [turn({ text: '   ' })] });
invalid('missing t', { schema: SCHEMA, turns: [turn({ t: undefined })] });
invalid('negative t', { schema: SCHEMA, turns: [turn({ t: -1 })] });
invalid('duplicate i', { schema: SCHEMA, turns: [turn({ i: 0 }), turn({ i: 0 })] });
invalid('negative i', { schema: SCHEMA, turns: [turn({ i: -1 })] });
invalid('negative wer', { schema: SCHEMA, turns: [turn({ wer: -0.1 })] });
invalid('empty ackText', { schema: SCHEMA, turns: [turn({ ackText: '' })] });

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
