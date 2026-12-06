#!/usr/bin/env node
/** Generate an HTML report from a deepeval eval.json output.
 *
 *   node scripts/eval-report.js reports/<run>/eval.json [out.html]
 */
const fs = require('fs');
const path = require('path');

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const input = process.argv[2];
if (!input) {
  console.error('Usage: node scripts/eval-report.js <eval.json> [out.html]');
  process.exit(1);
}

const out = process.argv[3] || input.replace(/\.json$/, '.html');
if (!fs.existsSync(input)) {
  console.error('File not found:', input);
  process.exit(1);
}

const evalData = JSON.parse(fs.readFileSync(input, 'utf8'));

const statusColor = {
  pass: '#12a150',
  warn: '#c77700',
  fail: '#d92d20',
  skip: '#8a93a0',
  inconclusive: '#6b5ce7',
}[evalData.status] || '#666';

const verdictLabel = (s) => {
  const map = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP', inconclusive: 'INCONCLUSIVE' };
  return map[s] || s.toUpperCase();
};

const escapeHtml = (s) => esc(s ?? '');

const pill = (text, status) => {
  const c = statusColor[status] || '#666';
  return `<span style="background:${c};color:#fff;padding:2px 8px;border-radius:10px;font-size:12px;font-weight:600">${escapeHtml(text)}</span>`;
};

const detailClass = (v) => (v === 'violated' ? 'violated' : v === 'followed' ? 'followed' : 'na');

const rows = (evalData.rules || []).map((r, i) => {
  const cls = detailClass(r.verdict);
  const mark = r.verdict === 'violated' ? '&#10007;' : r.verdict === 'followed' ? '&#10003;' : '\u2014';
  return `<tr>
    <td>${i + 1}</td>
    <td><strong>${escapeHtml(r.id)}</strong></td>
    <td>${escapeHtml(r.category)}</td>
    <td>${escapeHtml(r.severity)}</td>
    <td><span class="pill-${cls}">${mark} ${escapeHtml(r.verdict)}</span></td>
    <td>${escapeHtml(r.reason || '')}</td>
  </tr>`;
}).join('');

const css = `
* { box-sizing: border-box; }
body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1a1a1a; }
h1 { font-size: 22px; margin-bottom: 8px; }
h2 { font-size: 16px; margin-top: 28px; margin-bottom: 8px; border-bottom: 1px solid #e3e6ea; padding-bottom: 4px; }
table { border-collapse: collapse; width: 100%; margin-top: 10px; }
th, td { text-align: left; padding: 8px 10px; border: 1px solid #e3e6ea; font-size: 13px; }
th { background: #f4f6f8; font-weight: 600; }
td:nth-child(2) { font-family: ui-monospace, SFMono-Regular, monospace; }
.meta td { background: #f9fafb; }
.pill-violated { background: #d92d20; color: #fff; padding: 2px 6px; border-radius: 10px; font-size: 11px; font-weight: 600; }
.pill-followed { background: #12a150; color: #fff; padding: 2px 6px; border-radius: 10px; font-size: 11px; font-weight: 600; }
.pill-na { background: #8a93a0; color: #fff; padding: 2px 6px; border-radius: 10px; font-size: 11px; font-weight: 600; }
.kpis { display: flex; gap: 16px; margin: 16px 0; }
.kpi { border: 1px solid #e3e6ea; border-radius: 8px; padding: 12px 16px; flex: 1; }
.kpi .v { font-size: 20px; font-weight: 700; }
.kpi .l { font-size: 12px; color: #5b6472; margin-top: 2px; }
.note { font-size: 12px; color: #5b6472; margin-top: 6px; }
`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Deepeval Evaluation Report</title>
<style>${css}</style>
</head>
<body>
<h1>Deepeval Evaluation Report</h1>
<p style="color:#5b6472">Generated from <strong>${escapeHtml(path.basename(input))}</strong> · judge: ${escapeHtml(evalData.judge?.model || 'unknown')} · deepeval ${escapeHtml(evalData.stamp?.deepevalVersion || 'unknown')}</p>

<div class="kpis">
  <div class="kpi"><div class="v" style="color:${statusColor}">${verdictLabel(evalData.status)}</div><div class="l">Overall status</div></div>
  <div class="kpi"><div class="v">${evalData.hardViolations.length}</div><div class="l">Hard violations</div></div>
  <div class="kpi"><div class="v">${evalData.coverage.judged}/${evalData.coverage.rules}</div><div class="l">Rules judged</div></div>
  <div class="kpi"><div class="v">${evalData.coverage.notApplicable}</div><div class="l">Not applicable</div></div>
  <div class="kpi"><div class="v">${evalData.budget.calls}</div><div class="l">Judge calls</div></div>
  <div class="kpi"><div class="v">${evalData.budget.estimatedTokens}</div><div class="l">Est. tokens</div></div>
</div>

<h2>Rule Results</h2>
<table>
<thead><tr><th>#</th><th>Rule ID</th><th>Category</th><th>Severity</th><th>Verdict</th><th>Reason</th></tr></thead>
<tbody>${rows}</tbody>
</table>

<h2>Hard Violations (${evalData.hardViolations.length})</h2>
${evalData.hardViolations.length ? `<ul>${evalData.hardViolations.map((v) => `<li><strong>${escapeHtml(v.id)}</strong> (${escapeHtml(v.source)}): ${escapeHtml(v.text)}</li>`).join('')}</ul>` : '<p>None.</p>'}

<h2>Notes</h2>
<ul>
${(evalData.notes || []).map((n) => `<li>${escapeHtml(n)}</li>`).join('')}
</ul>

<p class="note">Estimated cost: ${evalData.estimatedCost ?? 'N/A'} · Partial: ${evalData.budget.partial ? 'yes' : 'no'} · Max tokens: ${evalData.budget.maxTokens} · Max calls: ${evalData.budget.maxCalls}</p>
</body>
</html>`;

fs.writeFileSync(out, html, 'utf8');
console.log('Wrote', out);
