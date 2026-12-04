// Regression guard for the scripted (non-persona) interview flow.
//
//   node scripts/check-baseline.js           # re-run selftest:bot and diff against the baseline
//   node scripts/check-baseline.js --update  # regenerate the baseline (intentional change only)
//
// The snapshot intentionally ignores timings. It records, per mock scenario, the verdict, every
// check id -> status, and the answer ids the bot chose. Later phases must keep this diff clean
// when no persona/eval env vars are set.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASELINE_DIR = path.join(ROOT, 'tests', 'baseline');
const BASELINE_JSON = path.join(BASELINE_DIR, 'selftest-baseline.json');
const BASELINE_LOG = path.join(BASELINE_DIR, 'selftest-baseline.log');
const REPORTS = path.join(ROOT, 'reports', 'selftest-bot');

function runSelftest() {
  fs.rmSync(REPORTS, { recursive: true, force: true });
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'selftest-bot.js')], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${r.stdout || ''}${r.stderr || ''}`;
  process.stdout.write(output);
  return { code: r.status == null ? 1 : r.status, output, ms: Date.now() - started };
}

function snapshot() {
  if (!fs.existsSync(REPORTS)) return { scenarios: {} };
  const scenarios = {};
  for (const name of fs.readdirSync(REPORTS).sort()) {
    const file = path.join(REPORTS, name, 'interview-data.json');
    if (!fs.existsSync(file)) continue;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const checks = {};
    for (const c of data.result.checks || []) checks[c.id] = c.status;
    scenarios[name] = {
      verdict: data.result.verdict,
      checks,
      answerIds: (data.run.turns || []).map((t) => t.answerId),
    };
  }
  return { scenarios };
}

function readBaseline() {
  if (!fs.existsSync(BASELINE_JSON)) return null;
  return JSON.parse(fs.readFileSync(BASELINE_JSON, 'utf8'));
}

function diff(expected, actual) {
  const out = [];
  const names = [...new Set([...Object.keys(expected.scenarios || {}), ...Object.keys(actual.scenarios || {})])].sort();
  for (const name of names) {
    const e = (expected.scenarios || {})[name];
    const a = (actual.scenarios || {})[name];
    if (!e) { out.push(`+ scenario ${name} is new (not in baseline)`); continue; }
    if (!a) { out.push(`- scenario ${name} is missing`); continue; }
    if (e.verdict !== a.verdict) out.push(`~ ${name} verdict: ${e.verdict} -> ${a.verdict}`);
    const checkIds = [...new Set([...Object.keys(e.checks || {}), ...Object.keys(a.checks || {})])].sort();
    for (const id of checkIds) {
      if (e.checks[id] !== a.checks[id]) out.push(`~ ${name} check ${id}: ${e.checks[id] || 'missing'} -> ${a.checks[id] || 'missing'}`);
    }
    const eIds = e.answerIds || [];
    const aIds = a.answerIds || [];
    if (eIds.join('|') !== aIds.join('|')) {
      out.push(`~ ${name} answers: [${eIds.join(', ')}] -> [${aIds.join(', ')}]`);
    }
  }
  return out;
}

function main() {
  const update = process.argv.includes('--update');
  const run = runSelftest();
  const actual = snapshot();
  const scenarioCount = Object.keys(actual.scenarios).length;

  if (run.code !== 0) {
    console.error(`\nBASELINE FAIL: selftest-bot exited ${run.code}`);
    process.exit(1);
  }
  if (!scenarioCount) {
    console.error('\nBASELINE FAIL: selftest-bot produced no scenario reports');
    process.exit(1);
  }

  if (update) {
    fs.mkdirSync(BASELINE_DIR, { recursive: true });
    fs.writeFileSync(BASELINE_JSON, `${JSON.stringify(actual, null, 2)}\n`);
    fs.writeFileSync(BASELINE_LOG, run.output);
    console.log(`\nBASELINE UPDATED: ${scenarioCount} scenario(s) -> ${path.relative(ROOT, BASELINE_JSON)}`);
    return;
  }

  const expected = readBaseline();
  if (!expected) {
    console.error(`\nBASELINE FAIL: ${path.relative(ROOT, BASELINE_JSON)} is missing. Run with --update once.`);
    process.exit(1);
  }

  const changes = diff(expected, actual);
  if (changes.length) {
    console.error(`\nBASELINE FAIL: ${changes.length} difference(s) from ${path.relative(ROOT, BASELINE_JSON)}`);
    for (const line of changes) console.error(`  ${line}`);
    process.exit(1);
  }
  console.log(`\nBASELINE OK: ${scenarioCount} scenario(s) match ${path.relative(ROOT, BASELINE_JSON)} (${run.ms}ms)`);
}

main();
