const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { CSS, esc } = require('./html');
const { similarity } = require('../qa/text');

const EXTRA = `
td.t{max-width:380px;word-break:break-word}.pill.sm{font-size:10px}
.timeline td:first-child{white-space:nowrap}
.pill.inconclusive{background:#6b5ce7}.pill.info{background:#5b6472}
.checks li.inconclusive{border-left-color:#6b5ce7}.checks li.info{border-left-color:#5b6472}
.raw{white-space:pre-wrap;color:var(--mut);font-size:12px;margin-top:4px}
.warnbox{border:1px solid #d92d20;border-left:4px solid #d92d20;border-radius:8px;padding:8px 12px;margin:10px 0;color:#d92d20;font-size:13px}
.meta td:first-child{white-space:nowrap;color:var(--mut);width:150px}
.fixed td:first-child{white-space:nowrap}
`;
const pill = (s) => `<span class="pill ${s}">${s}</span>`;
const fmtSec = (v) => (Number.isFinite(v) ? `${Math.round(v * 10) / 10}s` : '—');
const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
const dash = (status, value, fallback = '—') => (status === 'skip' ? 'not checked' : (value || fallback));

// Model-family names are only used in the combined report. The evaluator itself
// never sees the persona model, so this warning cannot live inside eval/.
const MODEL_FAMILIES = [
  [/^(openai|azure|azure-openai)$/i, 'openai'],
  [/^(anthropic)$/i, 'anthropic'],
  [/^(google|gemini)$/i, 'google'],
  [/^(meta|meta-llama|llama)$/i, 'meta'],
  [/^(qwen|alibaba)$/i, 'qwen'],
  [/^(deepseek)$/i, 'deepseek'],
  [/^(mistralai|mistral)$/i, 'mistral'],
  [/^(cohere)$/i, 'cohere'],
  [/^(x-ai|xai|grok)$/i, 'xai'],
];

function modelFamily(model) {
  const text = String(model || '').trim().toLowerCase();
  if (!text) return null;
  const vendor = text.split('/')[0].trim();
  if (!vendor) return null;
  for (const [re, name] of MODEL_FAMILIES) if (re.test(vendor)) return name;
  return vendor;
}

function personaJudgeWarning(personaModel, judgeModel) {
  const persona = modelFamily(personaModel);
  const judge = modelFamily(judgeModel);
  if (!persona || !judge || persona !== judge) return null;
  return `Persona and judge both use the "${persona}" model family. The judge may share the persona's blind spots; prefer a judge from a different family.`;
}

/** Human-readable provenance for the transcript used by the answers check. */
function transcriptSourceLabel(run = {}) {
  const source = String(run.transcriptSource || '').trim().toLowerCase();
  const turns = Array.isArray(run.turns) ? run.turns : [];
  const hasText = turns.some((t) => String((t && t.transcriptText) || '').trim())
    || (Array.isArray(run.fullTranscript) && run.fullTranscript.some((l) => l && l.candidate && String(l.text || '').trim()));
  if (source === 'ui') return 'bot-captured (ui)';
  if (source === 'manual') return 'manual';
  if (source === 'stored') return 'stored';
  if (hasText) return 'unknown (text present, not bot-captured)';
  return 'unknown';
}

function loadScript(meta) {
  if (meta.script && typeof meta.script === 'object') {
    const text = JSON.stringify(meta.script);
    return { script: meta.script, text, path: meta.scriptPath || '(in-memory)' };
  }
  const p = meta.scriptPath || process.env.INTERVIEW_SCRIPT || 'interview-script.json';
  try {
    const text = fs.readFileSync(p, 'utf8');
    return { script: JSON.parse(text), text, path: p };
  } catch (e) {
    return { script: null, text: null, path: p };
  }
}

function gitCommit() {
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'unavailable';
  } catch (e) {
    return 'unavailable (not a git repo)';
  }
}

function writeQaReport(dir, { run = {}, result = {}, expected = [], meta = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const checks = (result.checks || []).map((c) => `<li class="${c.status}"><b>${esc(c.title)}</b>${pill(c.status)}<div>${esc(c.detail)}</div></li>`).join('');
  const questions = result.questions || {};
  const allRows = Array.isArray(questions.rows) ? questions.rows : [];
  const mainRows = Array.isArray(questions.mainRows) ? questions.mainRows : allRows.filter((r) => r.type !== 'followup');
  const followupRows = Array.isArray(questions.followupRows) ? questions.followupRows : allRows.filter((r) => r.type === 'followup');
  const mainTotal = Number.isFinite(questions.mainTotal) ? questions.mainTotal : mainRows.length;
  const mainCovered = Number.isFinite(questions.mainCovered) ? questions.mainCovered : mainRows.filter((r) => r.found || r.status === 'pass' || r.status === 'warn').length;
  const followupsSeen = Number.isFinite(questions.followupsSeen) ? questions.followupsSeen : followupRows.filter((r) => r.found).length;
  const answers = Array.isArray(result.answers) ? result.answers : [];
  const transcribed = answers.filter((a) => a.status !== 'skip' && String(a.recorded || '').trim()).length;
  const latency = result.latency || {};
  const transcriptSource = transcriptSourceLabel(run);
  let evalData = meta.eval;
  if (!evalData) {
    try {
      evalData = JSON.parse(fs.readFileSync(path.join(dir, 'eval.json'), 'utf8'));
    } catch (e) {
      evalData = null;
    }
  }
  const judgeModel = evalData && evalData.judge ? evalData.judge.model : null;
  const familyWarning = personaJudgeWarning(meta.persona && meta.persona.model, judgeModel);
  const evaluatorSection = evalData ? `<h3>Blind evaluator</h3><table class="meta">
<tr><td>Judge model</td><td><code>${esc(judgeModel || 'unknown')}</code></td></tr>
<tr><td>Status</td><td>${pill(evalData.status || 'unknown')}</td></tr>
</table>${familyWarning ? `<div class="warnbox">${esc(familyWarning)}</div>` : ''}` : '';

  const rawBlock = (raw, asked) => (raw && raw !== asked
    ? `<details><summary>raw AI text</summary><div class="raw">${esc(raw)}</div></details>`
    : '');
  const noteBlock = (r) => {
    const note = `<div style="color:var(--mut);font-size:12px;margin-top:4px">${esc(r.note)}</div>`;
    const when = Number.isFinite(r.askedAt) && r.askedTurn && !/asked at/i.test(String(r.note || ''))
      ? `<div style="color:var(--mut);font-size:12px">asked at ${fmtSec(r.askedAt)} (turn ${r.askedTurn})</div>`
      : '';
    return `${note}${when}`;
  };

  const qRows = mainRows.map((r) => {
    const asked = r.asked || '';
    return `<tr><td>${r.index}</td><td class="t">${esc(r.expected)}</td><td class="t">${esc(asked || '—')}${rawBlock(r.raw, asked)}</td><td>${Math.round((r.similarity || 0) * 100)}%</td><td>${pill(r.status)}${noteBlock(r)}</td></tr>`;
  }).join('');

  const fRows = followupRows.map((r) => {
    const asked = r.asked || '';
    return `<tr><td>${r.index}</td><td class="t">${esc(r.expected)}</td><td class="t">${esc(asked || '—')}${rawBlock(r.raw, asked)}</td><td>${Math.round((r.similarity || 0) * 100)}%</td><td>${pill(r.status)}${noteBlock(r)}</td></tr>`;
  }).join('');
  const followups = followupRows.length
    ? `<details><summary>Follow-ups — informational (${followupRows.length})</summary><table><tr><th>#</th><th>Expected follow-up</th><th>Asked on screen</th><th>Match</th><th>Info</th></tr>${fRows}</table></details>`
    : '';

  const unexpected = Array.isArray(questions.unexpected) ? questions.unexpected : [];
  const extra = unexpected.length
    ? `<h3>Unexpected questions</h3><table><tr><th>at</th><th>kind</th><th>question</th></tr>${unexpected.map((u) => {
      const kind = u.kind || 'unknown';
      const cls = kind === 'unknown' ? 'warn' : 'info';
      return `<tr><td>${fmtSec(u.at)}</td><td><span class="pill ${cls}">${esc(kind)}</span></td><td class="t">${esc(u.text)}</td></tr>`;
    }).join('')}</table>` : '';

  const aRows = answers.map((a) => {
    const skip = a.status === 'skip';
    const recorded = skip ? 'not checked' : (String(a.recorded || '').trim() || (a.status === 'warn' ? 'not captured' : '—'));
    const wer = skip ? 'not checked' : (a.wer === null || a.wer === undefined ? '—' : `${Math.round(a.wer * 100)}%`);
    return `<tr><td>${a.index}</td><td class="t">${esc(a.question)}</td><td class="t">${esc(a.said)}</td><td class="t">${esc(recorded)}</td><td>${wer}</td><td>${pill(a.status)}<div style="color:var(--mut);font-size:12px;margin-top:4px">${esc(a.note || '')}</div></td></tr>`;
  }).join('');

  const storedRows = result.storedAnswers
    ? `<h3>Stored / processed answers</h3><table><tr><th>#</th><th>said</th><th>stored</th><th>WER</th><th>status</th></tr>${result.storedAnswers.map((a) => `<tr><td>${a.index}</td><td class="t">${esc(a.said)}</td><td class="t">${esc(a.recorded || '—')}</td><td>${a.wer === null ? '—' : `${Math.round(a.wer * 100)}%`}</td><td>${pill(a.status)}</td></tr>`).join('')}</table>`
    : '';

  const turns = Array.isArray(run.turns) ? run.turns : [];
  const tl = turns.map((t) => `<tr><td>${t.index + 1}</td><td>${t.speakStartedAt}s → ${t.speakEndedAt}s</td><td>${Math.round((t.answerDurationMs || 0) / 100) / 10}s</td><td>${Math.round((t.aiWaitMs || 0) / 100) / 10}s${t.aiAudioDetected ? '' : ' (captured via fallback)'}</td><td>${t.nextQuestionLatencyMs === null || t.nextQuestionLatencyMs === undefined ? 'TIMEOUT' : `${Math.round(t.nextQuestionLatencyMs / 100) / 10}s`}</td></tr>`).join('');

  const events = Array.isArray(run.events) ? run.events : [];
  const ev = events.length ? `<h3>Events</h3><table>${events.map((e) => `<tr><td>${e.at}s</td><td>${esc(e.type)}</td><td class="t">${esc(e.text || e.question || '')}</td></tr>`).join('')}</table>` : '';
  const fullTranscript = Array.isArray(run.fullTranscript) ? run.fullTranscript : [];
  const tr = fullTranscript.map((l) => `<tr><td>${l.candidate ? 'candidate' : 'ai'}</td><td class="t">${esc(l.text)}</td></tr>`).join('') || '<tr><td colspan="2">No transcript lines captured - check selectors.transcriptLine</td></tr>';

  const scriptInfo = loadScript(meta);
  const script = scriptInfo.script || {};
  const fixed = script.fixed || {};
  const scriptPrelude = Array.isArray(script.prelude) ? script.prelude : [];
  const runPrelude = Array.isArray(run.prelude) ? run.prelude : [];
  const preludeById = new Map(runPrelude.map((p) => [p.answerId, p]));
  const preludeRaw = (id, fallbackIndex) => {
    const hit = preludeById.get(id) || runPrelude[fallbackIndex];
    return hit ? String(hit.raw || hit.text || '') : '';
  };
  const outro = unexpected.find((u) => u.kind === 'outro')
    || (run.asked || []).find((a) => /thanks so much|thank you for your time|that['’]s all i had/i.test(String(a.raw || a.text || '')))
    || fullTranscript.find((l) => !l.candidate && /thanks so much|thank you for your time|that['’]s all i had/i.test(String(l.text || '')));
  const outroRaw = outro ? String(outro.raw || outro.text || '') : '';

  const greetingRaw = preludeRaw('intro', 0);
  const introRaw = preludeRaw('intro2', 1);
  const fixedRows = [
    { label: 'Greeting', expected: fixed.greeting || '', raw: greetingRaw, template: true },
    { label: 'Intro', expected: fixed.intro || '', raw: introRaw, template: false },
    { label: 'Outro', expected: fixed.outro || '', raw: outroRaw, template: false },
  ].map((r) => {
    const sim = r.raw && r.expected ? similarity(r.raw, r.expected) : null;
    let status = 'skip';
    let note = 'not captured';
    if (r.raw) {
      status = 'pass';
      note = 'captured';
      if (r.template && r.raw.includes('{{')) { status = 'fail'; note = 'unreplaced template placeholder'; }
    }
    return { ...r, sim, status, note };
  });
  const templateWarning = fixedRows.some((r) => r.status === 'fail');
  const fixedTable = fixedRows.map((r) => `<tr><td>${esc(r.label)}</td><td class="t">${esc(r.expected || '—')}</td><td class="t">${esc(r.raw || 'not captured')}</td><td>${r.sim === null ? '—' : `${Math.round(r.sim * 100)}%`}</td><td>${pill(r.status)}<div style="color:var(--mut);font-size:12px;margin-top:4px">${esc(r.note)}</div></td></tr>`).join('');
  const fixedSection = `<h3>Fixed script lines</h3>${templateWarning ? '<div class="warnbox">The greeting still contains an unreplaced template placeholder ({{...}}).</div>' : ''}<table class="fixed"><tr><th>line</th><th>expected</th><th>captured raw text</th><th>similarity</th><th>status</th></tr>${fixedTable}</table>`;

  const thresholds = (result.meta && result.meta.thresholds) || meta.thresholds || (() => {
    try { return require('../config/interview.config').thresholds; } catch (e) { return {}; }
  })();
  const scriptHash = scriptInfo.text
    ? crypto.createHash('sha256').update(scriptInfo.text).digest('hex').slice(0, 12)
    : 'unavailable';
  const inbound = run.inboundEnergy || null;
  const inboundRow = inbound
    ? `<tr><td>Inbound audio probe</td><td>${inbound.probeAvailable
      ? (inbound.changed
        ? `changed - AI voice heard on ${esc(inbound.heard)} of ${esc(inbound.messages)} AI message(s)`
        : `present, but never rose during any AI message (${esc(inbound.heard)} of ${esc(inbound.messages)})`)
      : 'unavailable during the run'} · ${esc(inbound.samples)} energy sample(s)</td></tr>`
    : '';
  const metaTable = `<h3>Run metadata</h3><table class="meta">
<tr><td>Script file hash</td><td><code>${esc(scriptHash)}</code> · ${esc(scriptInfo.path)}</td></tr>
<tr><td>Thresholds</td><td><code>${esc(JSON.stringify(thresholds))}</code></td></tr>
<tr><td>Git commit</td><td><code>${esc(gitCommit())}</code></td></tr>
<tr><td>Transcript source</td><td>${esc(transcriptSource)}</td></tr>${inboundRow}
</table>`;

  const summary = `<div class="kpis">
<div><label>Main questions</label><b>${mainCovered}/${mainTotal}</b></div>
<div><label>Follow-ups seen</label><b>${followupsSeen}</b></div>
<div><label>Answers transcribed</label><b>${transcribed}/${answers.length}</b></div>
<div><label>Latency p50 / p95</label><b>${latency.p50 === undefined ? '—' : `${latency.p50}s / ${latency.p95}s`}</b></div>
<div><label>Transcript source</label><b>${esc(transcriptSource)}</b></div>
</div>`;

  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI interview verification</title><style>${CSS}${EXTRA}</style></head><body><main>
<h1>AI interview – automated run &amp; verification ${pill(result.verdict || 'unknown')}</h1>
<div class="sub">${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC · ${esc(meta.origin || '')} · ran ${run.durationSec}s · ${turns.length} answer(s) of ${expected.length} expected${meta.perfReport ? ` · <a href="${esc(meta.perfReport)}">WebRTC performance report</a>` : ''}</div>
${summary}
${evaluatorSection}
<h3>Checks</h3><ul class="checks">${checks}</ul>
<h3>Questions: expected vs actually asked</h3>
<table><tr><th>#</th><th>Expected (from job setup)</th><th>Asked on screen</th><th>Match</th><th>Result</th></tr>${qRows}</table>${followups}${extra}
${fixedSection}
<h3>Answers: what the bot said vs what was recorded (candidate transcript)</h3>
<table><tr><th>#</th><th>Question</th><th>Bot said</th><th>Recorded</th><th>Word error</th><th>Result</th></tr>${aRows}</table>${storedRows}
<h3>Turn timeline</h3>
<table class="timeline"><tr><th>#</th><th>Bot spoke</th><th>Length</th><th>AI message duration</th><th>Next question after</th></tr>${tl}</table>${ev}
${metaTable}
<details><summary>Full transcript as captured (${fullTranscript.length} lines)</summary><table><tr><th>speaker</th><th>text</th></tr>${tr}</table></details>
<p class="note">"Recorded" is the transcript shown to the candidate during the interview; "not checked" means no transcript source was available. "Word error" is the share of words that differ from what the bot said; speech-to-text is never perfectly exact, so the tolerance is configurable. Invite tokens are not stored in this report.</p>
</main></body></html>`;
  const file = path.join(dir, 'interview-report.html');
  fs.writeFileSync(file, html);
  // When eval data is available, write it as the primary eval HTML report.
  if (evalData) {
    writeEvalReport(dir, evalData);
  }
  // Keep the inputs needed to regenerate this report after eval.json exists.
  // The evaluator result is passed through meta.eval for rendering only and is
  // not persisted here, so this file stays a stable report input.
  const { eval: _evalData, ...persistedMeta } = meta;
  fs.writeFileSync(
    path.join(dir, 'interview-data.json'),
    JSON.stringify({ run, result, expected, meta: persistedMeta }, null, 2),
  );
  return file;
}
/** Write an HTML report from a deepeval eval.json. Replaces the traditional QA
 * report as the primary output when eval data is present. */
function writeEvalReport(dir, evalData) {
  fs.mkdirSync(dir, { recursive: true });
  const statusColor = {
    pass: '#12a150', warn: '#c77700', fail: '#d92d20',
    skip: '#8a93a0', inconclusive: '#6b5ce7',
  }[evalData.status] || '#666';
  const verdictLabel = (s) => {
    const map = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP', inconclusive: 'INCONCLUSIVE' };
    return map[s] || String(s || '').toUpperCase();
  };
  const detailClass = (v) => (v === 'violated' ? 'violated' : v === 'followed' ? 'followed' : 'na');
  const rows = (evalData.rules || []).map((r, i) => {
    const cls = detailClass(r.verdict);
    const mark = r.verdict === 'violated' ? '&#10007;' : r.verdict === 'followed' ? '&#10003;' : '\u2014';
    return `<tr>
      <td>${i + 1}</td>
      <td><strong>${esc(r.id)}</strong></td>
      <td>${esc(r.category)}</td>
      <td>${esc(r.severity)}</td>
      <td><span class="pill-${cls}">${mark} ${esc(r.verdict)}</span></td>
      <td>${esc(r.reason || '')}</td>
    </tr>`;
  }).join('');
  const hardRows = (evalData.hardViolations || []).map((v) => `<li><strong>${esc(v.id)}</strong> (${esc(v.source)}): ${esc(v.text)}</li>`).join('');
  const notes = (evalData.notes || []).map((n) => `<li>${esc(n)}</li>`).join('');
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
<p style="color:#5b6472">Judge: ${esc(evalData.judge?.model || 'unknown')} · deepeval ${esc(evalData.stamp?.deepevalVersion || 'unknown')}</p>
<div class="kpis">
  <div class="kpi"><div class="v" style="color:${statusColor}">${verdictLabel(evalData.status)}</div><div class="l">Overall status</div></div>
  <div class="kpi"><div class="v">${evalData.hardViolations?.length || 0}</div><div class="l">Hard violations</div></div>
  <div class="kpi"><div class="v">${evalData.coverage?.judged || 0}/${evalData.coverage?.rules || 0}</div><div class="l">Rules judged</div></div>
  <div class="kpi"><div class="v">${evalData.coverage?.notApplicable || 0}</div><div class="l">Not applicable</div></div>
  <div class="kpi"><div class="v">${evalData.budget?.calls || 0}</div><div class="l">Judge calls</div></div>
  <div class="kpi"><div class="v">${evalData.budget?.estimatedTokens || 0}</div><div class="l">Est. tokens</div></div>
</div>
<h2>Rule Results</h2>
<table>
<thead><tr><th>#</th><th>Rule ID</th><th>Category</th><th>Severity</th><th>Verdict</th><th>Reason</th></tr></thead>
<tbody>${rows}</tbody>
</table>
<h2>Hard Violations (${evalData.hardViolations?.length || 0})</h2>
${hardRows ? `<ul>${hardRows}</ul>` : '<p>None.</p>'}
<h2>Notes</h2>
<ul>${notes}</ul>
<p class="note">Estimated cost: ${esc(String(evalData.estimatedCost ?? 'N/A'))} · Partial: ${evalData.budget?.partial ? 'yes' : 'no'} · Max tokens: ${esc(String(evalData.budget?.maxTokens))} · Max calls: ${esc(String(evalData.budget?.maxCalls))}</p>
</body>
</html>`;
  const file = path.join(dir, 'eval-report.html');
  fs.writeFileSync(file, html, 'utf8');
  return file;
}

module.exports = { writeQaReport, writeEvalReport, transcriptSourceLabel, modelFamily, personaJudgeWarning };
