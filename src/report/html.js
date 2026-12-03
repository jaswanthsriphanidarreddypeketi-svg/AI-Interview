const fs = require('fs');
const path = require('path');

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (v, unit = '') => (v === null || v === undefined ? '–' : `${v}${unit}`);

const COLORS = ['#2f7cf6', '#e8590c', '#12a150', '#9c36b5'];

function lineChart({ title, unit, series }) {
  const W = 440; const H = 150; const pad = { l: 44, r: 10, t: 10, b: 22 };
  const all = series.flatMap((s) => s.pts.filter((p) => p.v !== null && p.v !== undefined));
  if (!all.length) {
    return `<div class="chart"><h4>${esc(title)}</h4><div class="nodata">no data in this run</div></div>`;
  }
  const xmin = Math.min(...all.map((p) => p.t)); const xmax = Math.max(...all.map((p) => p.t), xmin + 1);
  const ymaxRaw = Math.max(...all.map((p) => p.v)); const ymax = ymaxRaw > 0 ? ymaxRaw * 1.15 : 1;
  const X = (t) => pad.l + ((t - xmin) / (xmax - xmin)) * (W - pad.l - pad.r);
  const Y = (v) => H - pad.b - (v / ymax) * (H - pad.t - pad.b);
  const paths = series.map((s, i) => {
    let dAttr = ''; let pen = false;
    s.pts.forEach((p) => {
      if (p.v === null || p.v === undefined) { pen = false; return; }
      dAttr += `${pen ? 'L' : 'M'}${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)} `; pen = true;
    });
    return `<path d="${dAttr}" fill="none" stroke="${COLORS[i % COLORS.length]}" stroke-width="2" stroke-linejoin="round"/>`;
  }).join('');
  const legend = series.length > 1
    ? `<div class="legend">${series.map((s, i) => `<span><i style="background:${COLORS[i % COLORS.length]}"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  const yl = (v) => (v >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  return `<div class="chart"><h4>${esc(title)} <small>${esc(unit)}</small></h4>${legend}
  <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
    <line x1="${pad.l}" y1="${Y(0)}" x2="${W - pad.r}" y2="${Y(0)}" class="ax"/>
    <line x1="${pad.l}" y1="${Y(ymax / 1.15)}" x2="${W - pad.r}" y2="${Y(ymax / 1.15)}" class="gl"/>
    <text x="${pad.l - 6}" y="${Y(0) + 4}" class="tk" text-anchor="end">0</text>
    <text x="${pad.l - 6}" y="${Y(ymax / 1.15) + 4}" class="tk" text-anchor="end">${yl(ymax / 1.15)}</text>
    <text x="${pad.l}" y="${H - 6}" class="tk">${xmin}s</text>
    <text x="${W - pad.r}" y="${H - 6}" class="tk" text-anchor="end">${xmax}s</text>
    ${paths}
  </svg></div>`;
}

const pts = (series, key) => series.map((p) => ({ t: p.t, v: p[key] }));

function candidateSection(r, idx) {
  const a = r.analysis; const s = a.summary; const ser = a.series;
  const checks = a.checks.map((c) => `<li class="${c.status}"><b>${esc(c.title)}</b><span class="pill ${c.status}">${c.status}</span><div>${esc(c.detail)}</div></li>`).join('');
  const charts = [
    lineChart({ title: 'Round-trip time', unit: 'ms', series: [{ name: 'RTT', pts: pts(ser, 'rttMs') }] }),
    lineChart({ title: 'Jitter', unit: 'ms', series: [{ name: 'jitter', pts: pts(ser, 'jitterMs') }] }),
    lineChart({ title: 'Packet loss', unit: '%', series: [{ name: 'inbound audio', pts: pts(ser, 'inLossPct') }, { name: 'far-end feedback (our outbound)', pts: pts(ser, 'remoteLossPct') }] }),
    lineChart({ title: 'Audio bitrate', unit: 'kbps', series: [{ name: 'candidate → server', pts: pts(ser, 'outAudioKbps') }, { name: 'AI → candidate', pts: pts(ser, 'inAudioKbps') }] }),
    lineChart({ title: 'Video bitrate', unit: 'kbps', series: [{ name: 'candidate → server', pts: pts(ser, 'outVideoKbps') }, { name: 'server → candidate', pts: pts(ser, 'inVideoKbps') }] }),
    lineChart({ title: 'Outbound video frame rate', unit: 'fps', series: [{ name: 'fps', pts: pts(ser, 'outFps') }] }),
    lineChart({ title: 'Audio concealment', unit: '% samples', series: [{ name: 'concealed', pts: pts(ser, 'concealedPct') }] }),
    lineChart({ title: 'Jitter buffer delay', unit: 'ms', series: [{ name: 'buffer', pts: pts(ser, 'jitterBufferMs') }] }),
  ].join('');
  const events = r.final.events.map((e) => {
    const { t, type, ...rest } = e;
    const extra = Object.values(rest).join(' · ');
    return `<tr><td>${(t / 1000).toFixed(2)}s</td><td>${esc(type)}</td><td>${esc(extra)}</td></tr>`;
  }).join('');
  const tracks = r.final.tracks.map((t) => `<tr><td>${esc(t.kind)}</td><td>${esc(t.readyState)}</td><td>${t.enabled}</td><td>${t.muted}</td><td>${esc(JSON.stringify(t.settings))}</td></tr>`).join('')
    || '<tr><td colspan="5">none captured</td></tr>';
  const recs = r.final.recorders.length
    ? r.final.recorders.map((x) => `<tr><td>${esc(x.mimeType)}</td><td>${esc(x.state)}</td><td>${x.chunks}</td><td>${x.bytes}</td></tr>`).join('')
    : '<tr><td colspan="4">No MediaRecorder created (recording is probably server-side).</td></tr>';
  return `<section id="c${idx}">
    <h2>${esc(r.candidate)} <span class="pill ${a.verdict}">${a.verdict}</span></h2>
    <div class="kpis">
      <div><label>Setup time</label><b>${fmt(s.setupMs, ' ms')}</b></div>
      <div><label>Network path</label><b>${esc(s.connectionType || '–')}</b></div>
      <div><label>RTT p50 / p95</label><b>${fmt(s.rttMs.p50)} / ${fmt(s.rttMs.p95)} ms</b></div>
      <div><label>Jitter p95</label><b>${fmt(s.jitterMs.p95, ' ms')}</b></div>
      <div><label>Candidate video</label><b>${fmt(s.outVideoKbps.mean, ' kbps')} · ${fmt(s.outFps.p50)} fps · ${esc(s.lastResolution || '–')}</b></div>
      <div><label>Audio out / AI in</label><b>${fmt(s.outAudioKbps.mean)} / ${fmt(s.inAudioKbps.mean)} kbps</b></div>
    </div>
    <h3>Checks</h3><ul class="checks">${checks}</ul>
    <h3>Time series</h3><div class="charts">${charts}</div>
    <details><summary>Connection &amp; media event timeline (${r.final.events.length})</summary>
      <table><tr><th>t</th><th>event</th><th>detail</th></tr>${events}</table></details>
    <details><summary>Captured tracks</summary>
      <table><tr><th>kind</th><th>readyState</th><th>enabled</th><th>muted</th><th>settings</th></tr>${tracks}</table></details>
    <details><summary>MediaRecorder activity</summary>
      <table><tr><th>mime</th><th>state</th><th>chunks</th><th>bytes</th></tr>${recs}</table></details>
  </section>`;
}

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#14181f;--mut:#5b6472;--line:#e3e6ea;--pass:#12a150;--warn:#c77700;--fail:#d92d20;--skip:#8a93a0}
@media (prefers-color-scheme:dark){:root{--bg:#0f1318;--card:#171c23;--fg:#e8ebf0;--mut:#9aa4b2;--line:#2a313b;--pass:#3ccf7a;--warn:#f0a43a;--fail:#ff6b5e;--skip:#76808d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:1100px;margin:0 auto;padding:28px 20px 60px}h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:34px 0 10px;display:flex;gap:10px;align-items:center}h3{font-size:14px;margin:22px 0 8px;color:var(--mut);text-transform:uppercase;letter-spacing:.04em}
.sub{color:var(--mut);margin-bottom:18px}.pill{font-size:11px;font-weight:700;text-transform:uppercase;padding:2px 9px;border-radius:99px;color:#fff;letter-spacing:.04em}
.pill.pass{background:var(--pass)}.pill.warn{background:var(--warn)}.pill.fail{background:var(--fail)}.pill.skip{background:var(--skip)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;font-size:13px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--mut);font-weight:600;background:var(--bg)}
section{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:6px 22px 22px;margin-top:22px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px}.kpis div{background:var(--bg);border-radius:10px;padding:10px 12px}
.kpis label{display:block;color:var(--mut);font-size:11px;text-transform:uppercase;letter-spacing:.04em}.kpis b{font-size:15px}
.checks{list-style:none;margin:0;padding:0;display:grid;gap:8px}.checks li{border:1px solid var(--line);border-left:4px solid var(--skip);border-radius:8px;padding:8px 12px;display:grid;grid-template-columns:1fr auto;gap:2px 10px}
.checks li.pass{border-left-color:var(--pass)}.checks li.warn{border-left-color:var(--warn)}.checks li.fail{border-left-color:var(--fail)}.checks li div{grid-column:1/-1;color:var(--mut);font-size:13px}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(380px,1fr));gap:14px}.chart{border:1px solid var(--line);border-radius:10px;padding:10px 12px}
.chart h4{margin:0 0 4px;font-size:13px}.chart h4 small{color:var(--mut);font-weight:400}.chart svg{width:100%;height:auto;display:block}
.ax{stroke:var(--line);stroke-width:1}.gl{stroke:var(--line);stroke-dasharray:3 4}.tk{fill:var(--mut);font-size:10px}.nodata{color:var(--mut);padding:30px 0;text-align:center}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11px;color:var(--mut);margin-bottom:2px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}
details{margin-top:12px}summary{cursor:pointer;color:var(--mut);font-weight:600;margin-bottom:8px}
.note{color:var(--mut);font-size:12px;margin-top:30px}
`;

function writeReport(dir, results, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rows = results.map((r, i) => {
    const s = r.analysis.summary;
    return `<tr><td><a href="#c${i}">${esc(r.candidate)}</a></td><td><span class="pill ${r.analysis.verdict}">${r.analysis.verdict}</span></td>
      <td>${fmt(s.setupMs, ' ms')}</td><td>${fmt(s.rttMs.p95, ' ms')}</td><td>${fmt(s.jitterMs.p95, ' ms')}</td>
      <td>${fmt(s.outVideoKbps.mean, ' kbps')}</td><td>${fmt(s.inAudioKbps.mean, ' kbps')}</td><td>${fmt(s.inLossPct.p95, '%')}</td></tr>`;
  }).join('');
  const failed = results.filter((r) => r.analysis.verdict === 'fail').length;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(opts.title || 'WebRTC performance report')}</title><style>${CSS}</style></head><body><main>
<h1>${esc(opts.title || 'Interview link – WebRTC performance report')}</h1>
<div class="sub">${new Date().toISOString().replace('T', ' ').slice(0, 19)} UTC · ${results.length} candidate session(s) · ${esc(opts.durationSec || '?')}s sampling window · ${esc(results[0]?.browser ? `Chromium ${results[0].browser}` : '')} · ${esc(results[0]?.origin || '')}</div>
<table><tr><th>Candidate</th><th>Verdict</th><th>Setup</th><th>RTT p95</th><th>Jitter p95</th><th>Video out</th><th>AI audio in</th><th>Audio loss p95</th></tr>${rows}</table>
<div class="sub" style="margin-top:8px">${failed ? `${failed} of ${results.length} session(s) failed at least one check.` : 'No failing checks.'}</div>
${results.map(candidateSection).join('')}
<p class="note">Thresholds are starting points, not product SLAs. Values are derived from RTCPeerConnection.getStats() counter deltas sampled in the candidate's browser; they describe this session's network path and device, not every user's experience. No audio, video, DataChannel payloads, IP addresses or device ids are stored in this report.</p>
</main></body></html>`;
  const file = path.join(dir, 'report.html');
  fs.writeFileSync(file, html);
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(results.map((r) => ({ candidate: r.candidate, analysis: r.analysis, final: r.final })), null, 2));
  return file;
}

module.exports = { writeReport, CSS, esc };
