// Aggregate several interview-data.json files into one HTML summary.
//   node scripts/aggregate-runs.js [--out reports/aggregate.html] [interview-data.json ...]
// With no paths it reads every reports/interview-*/interview-data.json.
const fs = require('fs');
const path = require('path');
const { CSS, esc } = require('../src/report/html');

const ROOT = path.resolve(__dirname, '..');
const REPORTS = path.join(ROOT, 'reports');
const STATUSES = ['pass', 'warn', 'fail', 'skip', 'missing'];

function parseArgs(argv) {
  let out = path.join(REPORTS, 'aggregate.html');
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') { out = path.resolve(ROOT, argv[i + 1]); i += 1; }
    else if (argv[i].startsWith('--out=')) out = path.resolve(ROOT, argv[i].slice(6));
    else files.push(path.resolve(ROOT, argv[i]));
  }
  return { out, files };
}

function discover() {
  if (!fs.existsSync(REPORTS)) return [];
  return fs.readdirSync(REPORTS)
    .filter((name) => /^interview-/.test(name))
    .map((name) => path.join(REPORTS, name, 'interview-data.json'))
    .filter((file) => fs.existsSync(file))
    .sort();
}

function load(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const run = data.run || {};
  const result = data.result || {};
  const checks = Array.isArray(result.checks) ? result.checks : [];
  return {
    file,
    dir: path.dirname(file),
    label: path.basename(path.dirname(file)),
    verdict: result.verdict || 'unknown',
    durationSec: run.durationSec,
    ended: run.ended,
    transcriptSource: run.transcriptSource || 'unknown',
    mainCovered: result.questions && result.questions.mainCovered,
    mainTotal: result.questions && result.questions.mainTotal,
    checks,
  };
}

function rate(counts) {
  const denom = counts.pass + counts.warn + counts.fail;
  return denom ? counts.pass / denom : null;
}

function pct(x) {
  return x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`;
}

function main() {
  const { out, files } = parseArgs(process.argv.slice(2));
  const list = files.length ? files : discover();
  if (!list.length) {
    console.error('No interview-data.json files found. Pass paths or run an interview first.');
    process.exit(1);
  }
  const runs = list.map(load);
  const ids = [];
  runs.forEach((r) => r.checks.forEach((c) => { if (!ids.includes(c.id)) ids.push(c.id); }));

  const table = ids.map((id) => {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let title = id;
    runs.forEach((r) => {
      const hit = r.checks.find((c) => c.id === id);
      if (!hit) counts.missing += 1;
      else { counts[hit.status] = (counts[hit.status] || 0) + 1; title = hit.title || title; }
    });
    return { id, title, counts, rate: rate(counts) };
  });

  const verdicts = Object.fromEntries(['pass', 'warn', 'fail', 'inconclusive', 'unknown'].map((v) => [v, 0]));
  runs.forEach((r) => { verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1; });
  const runRate = runs.filter((r) => r.verdict === 'pass').length / runs.length;

  const checkRows = table.map((t) => `<tr><td>${esc(t.id)}<div class="muted">${esc(t.title)}</div></td>${STATUSES.map((s) => `<td class="n ${s}">${t.counts[s] || 0}</td>`).join('')}<td class="n">${pct(t.rate)}</td></tr>`).join('');
  const runRows = runs.map((r) => {
    const report = path.join(r.dir, 'interview-report.html');
    const link = fs.existsSync(report) ? `<a href="${esc(path.relative(path.dirname(out), report))}">report</a>` : '—';
    const coverage = Number.isFinite(r.mainCovered) && Number.isFinite(r.mainTotal) ? `${r.mainCovered}/${r.mainTotal}` : '—';
    return `<tr><td>${esc(r.label)}</td><td><span class="pill ${esc(r.verdict)}">${esc(r.verdict)}</span></td><td>${esc(r.ended || '—')}</td><td class="n">${coverage}</td><td class="n">${r.durationSec === undefined ? '—' : `${r.durationSec}s`}</td><td>${esc(r.transcriptSource)}</td><td>${link}</td></tr>`;
  }).join('');

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Interview runs aggregate</title><style>${CSS}
.pill.inconclusive{background:#6b5ce7}.pill.info{background:#5b6472}
.muted{color:var(--mut);font-size:11px}.n{text-align:right;font-variant-numeric:tabular-nums}
td.pass{color:#12a150}td.warn{color:#e8590c}td.fail{color:#d92d20}td.skip{color:var(--mut)}td.missing{color:#9c36b5}
</style></head><body><main>
<h1>AI interview runs — aggregate</h1>
<div class="sub">${runs.length} run(s) · generated ${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC</div>
<div class="kpis">
<div><label>Runs</label><b>${runs.length}</b></div>
<div><label>Pass</label><b>${verdicts.pass}</b></div>
<div><label>Warn</label><b>${verdicts.warn}</b></div>
<div><label>Fail</label><b>${verdicts.fail}</b></div>
<div><label>Inconclusive</label><b>${verdicts.inconclusive}</b></div>
<div><label>Run pass rate</label><b>${pct(runRate)}</b></div>
</div>
<h2>Per-check results</h2>
<p class="note">Pass rate = pass ÷ (pass + warn + fail). Skip and missing are excluded because the data was not available.</p>
<table><tr><th>check</th>${STATUSES.map((s) => `<th>${s}</th>`).join('')}<th>pass rate</th></tr>${checkRows}</table>
<h2>Runs</h2>
<table><tr><th>run</th><th>verdict</th><th>ended</th><th>main questions</th><th>duration</th><th>transcript</th><th>report</th></tr>${runRows}</table>
<p class="note">No invite tokens or candidate media are stored in this aggregate; it reads only the generated interview-data.json files.</p>
</main></body></html>`;

  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, html);
  console.log(`Aggregated ${runs.length} run(s) -> ${out}`);
}

main();
