const defaults = require('../config/thresholds');

const finite = (a) => a.filter((x) => Number.isFinite(x));
const pctile = (arr, p) => {
  const a = finite(arr).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.max(0, Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1))];
};
const mean = (arr) => { const a = finite(arr); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };
const round = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const d = (cur, prev, key) => (Number(cur[key]) || 0) - (Number(prev[key]) || 0);

function indexSample(sample) {
  const m = new Map();
  const extras = { pairs: [], transports: [], localCands: new Map() };
  sample.pcs.forEach((pc) => {
    pc.entries.forEach((e) => {
      const key = `${pc.idx}:${e.id}`;
      m.set(key, e);
      if (e.type === 'candidate-pair') extras.pairs.push({ pc: pc.idx, e });
      if (e.type === 'transport') extras.transports.push({ pc: pc.idx, e });
      if (e.type === 'local-candidate') extras.localCands.set(key, e);
    });
  });
  return { m, extras };
}

function selectedPair(extras) {
  for (const { pc, e } of extras.transports) {
    if (e.selectedCandidatePairId) {
      const hit = extras.pairs.find((p) => p.pc === pc && p.e.id === e.selectedCandidatePairId);
      if (hit) return hit;
    }
  }
  return extras.pairs.find((p) => p.e.nominated && p.e.state === 'succeeded') || null;
}

/** Cumulative counters -> per-interval metrics. */
function buildSeries(samples) {
  const points = [];
  let connectionType = null;

  for (let i = 1; i < samples.length; i += 1) {
    const prev = indexSample(samples[i - 1]);
    const cur = indexSample(samples[i]);
    const fallbackDt = (samples[i].t - samples[i - 1].t) / 1000;
    const A = { outA: null, outV: null, inA: null, inV: null, rtts: [], remLoss: [], remJit: [] };

    for (const [key, c] of cur.m) {
      const p = prev.m.get(key);
      if (!p) continue;
      const dt = (c.timestamp - p.timestamp) / 1000;
      if (!(dt > 0)) continue;
      const kind = c.kind || c.mediaType;

      if (c.type === 'outbound-rtp') {
        const db = d(c, p, 'bytesSent');
        if (kind === 'audio') {
          A.outA = A.outA || { bytes: 0, dt: 0 };
          A.outA.bytes += db; A.outA.dt = Math.max(A.outA.dt, dt);
        } else if (kind === 'video') {
          A.outV = A.outV || { bytes: 0, dt: 0, frames: 0, fps: 0, w: 0, h: 0, limit: 'none' };
          A.outV.bytes += db; A.outV.dt = Math.max(A.outV.dt, dt);
          const fr = d(c, p, 'framesEncoded');
          A.outV.frames += fr;
          A.outV.fps = Math.max(A.outV.fps, fr / dt); // simulcast: report the busiest layer
          A.outV.w = Math.max(A.outV.w, c.frameWidth || 0);
          A.outV.h = Math.max(A.outV.h, c.frameHeight || 0);
          if (c.qualityLimitationReason && c.qualityLimitationReason !== 'none') A.outV.limit = c.qualityLimitationReason;
        }
      } else if (c.type === 'inbound-rtp') {
        const db = d(c, p, 'bytesReceived');
        if (kind === 'audio') {
          A.inA = A.inA || { bytes: 0, dt: 0, pkts: 0, lost: 0, conc: 0, samp: 0, jb: 0, jbn: 0, jitter: 0 };
          A.inA.bytes += db; A.inA.dt = Math.max(A.inA.dt, dt);
          A.inA.pkts += d(c, p, 'packetsReceived');
          A.inA.lost += Math.max(0, d(c, p, 'packetsLost'));
          A.inA.conc += d(c, p, 'concealedSamples');
          A.inA.samp += d(c, p, 'totalSamplesReceived');
          A.inA.jb += d(c, p, 'jitterBufferDelay');
          A.inA.jbn += d(c, p, 'jitterBufferEmittedCount');
          A.inA.jitter = Math.max(A.inA.jitter, c.jitter || 0);
        } else if (kind === 'video') {
          A.inV = A.inV || { bytes: 0, dt: 0, frames: 0, fps: 0, w: 0, h: 0, lost: 0, pkts: 0 };
          A.inV.bytes += db; A.inV.dt = Math.max(A.inV.dt, dt);
          const fr = d(c, p, 'framesDecoded');
          A.inV.frames += fr; A.inV.fps = Math.max(A.inV.fps, fr / dt);
          A.inV.w = Math.max(A.inV.w, c.frameWidth || 0);
          A.inV.h = Math.max(A.inV.h, c.frameHeight || 0);
          A.inV.pkts += d(c, p, 'packetsReceived');
          A.inV.lost += Math.max(0, d(c, p, 'packetsLost'));
        }
      } else if (c.type === 'remote-inbound-rtp') {
        // The far end's report about what IT received from US (our outbound media).
        if (Number.isFinite(c.roundTripTime)) A.rtts.push(c.roundTripTime * 1000);
        if (Number.isFinite(c.fractionLost)) A.remLoss.push(c.fractionLost * 100);
        if (Number.isFinite(c.jitter)) A.remJit.push(c.jitter * 1000);
      }
    }

    const pair = selectedPair(cur.extras);
    let pairRtt = null; let avail = null;
    if (pair) {
      if (Number.isFinite(pair.e.currentRoundTripTime)) pairRtt = pair.e.currentRoundTripTime * 1000;
      if (Number.isFinite(pair.e.availableOutgoingBitrate)) avail = pair.e.availableOutgoingBitrate / 1000;
      const lc = cur.extras.localCands.get(`${pair.pc}:${pair.e.localCandidateId}`);
      if (lc && lc.candidateType) connectionType = `${lc.candidateType}/${lc.protocol || '?'}`;
    }

    const kbps = (o) => (o ? round((o.bytes * 8) / 1000 / (o.dt || fallbackDt), 1) : null);
    points.push({
      t: round(samples[i].t / 1000, 1),
      outAudioKbps: kbps(A.outA),
      outVideoKbps: kbps(A.outV),
      outFps: A.outV ? round(A.outV.fps, 1) : null,
      outRes: A.outV && A.outV.w ? `${A.outV.w}x${A.outV.h}` : null,
      outLimit: A.outV ? A.outV.limit : null,
      inAudioKbps: kbps(A.inA),
      inVideoKbps: kbps(A.inV),
      inFps: A.inV ? round(A.inV.fps, 1) : null,
      inLossPct: A.inA && A.inA.lost + A.inA.pkts > 0 ? round((A.inA.lost / (A.inA.lost + A.inA.pkts)) * 100, 2) : null,
      remoteLossPct: A.remLoss.length ? round(Math.max(...A.remLoss), 2) : null,
      jitterMs: A.inA ? round(A.inA.jitter * 1000, 1) : (A.remJit.length ? round(Math.max(...A.remJit), 1) : null),
      concealedPct: A.inA && A.inA.samp > 0 ? round((A.inA.conc / A.inA.samp) * 100, 2) : null,
      jitterBufferMs: A.inA && A.inA.jbn > 0 ? round((A.inA.jb / A.inA.jbn) * 1000, 1) : null,
      rttMs: round(pairRtt !== null ? pairRtt : (A.rtts.length ? Math.max(...A.rtts) : null), 1),
      availKbps: round(avail, 0),
      flow: {
        outA: A.outA ? A.outA.bytes : 0,
        outV: A.outV ? A.outV.frames : 0,
        inA: A.inA ? A.inA.bytes : 0,
        inV: A.inV ? A.inV.frames : 0,
      },
    });
  }
  return { points, connectionType };
}

const col = (pts, k) => pts.map((p) => p[k]);
const stat = (arr) => ({
  mean: round(mean(arr)), p50: round(pctile(arr, 50)), p95: round(pctile(arr, 95)), max: round(finite(arr).length ? Math.max(...finite(arr)) : null),
});

function setupTimeMs(events) {
  const created = {}; const connected = {};
  events.forEach((e) => {
    if (e.type === 'pc.created') created[e.pc] = e.t;
    if (e.type === 'pc.connectionState' && e.state === 'connected' && connected[e.pc] === undefined) connected[e.pc] = e.t;
  });
  const times = Object.keys(connected).filter((k) => created[k] !== undefined).map((k) => connected[k] - created[k]);
  return times.length ? Math.max(...times) : null;
}

const grade = (value, th, lowerIsWorse = false) => {
  if (value === null || value === undefined) return 'skip';
  const bad = (limit) => (lowerIsWorse ? value < limit : value > limit);
  if (th.fail !== undefined && bad(th.fail)) return 'fail';
  if (th.warn !== undefined && bad(th.warn)) return 'warn';
  return 'pass';
};

/**
 * samples: result of sampleFor(); final: result of collectFinal(); meta: { connectedWithinMs, cleanup? }
 */
function analyze(samples, final, meta = {}, thresholds = defaults) {
  const T = { ...defaults, ...thresholds, expect: { ...defaults.expect, ...(thresholds.expect || {}) } };
  const { points, connectionType } = buildSeries(samples);
  const sum = (k) => points.reduce((s, p) => s + p.flow[k], 0);
  const active = (k) => (points.length ? points.filter((p) => p.flow[k] > 0).length / points.length : 0);
  const flows = { outA: sum('outA'), outV: sum('outV'), inA: sum('inA'), inV: sum('inV') };

  const summary = {
    windowSec: points.length ? points[points.length - 1].t : 0,
    intervals: points.length,
    connectionType,
    outAudioKbps: stat(col(points, 'outAudioKbps')),
    outVideoKbps: stat(col(points, 'outVideoKbps')),
    outFps: stat(col(points, 'outFps')),
    inAudioKbps: stat(col(points, 'inAudioKbps')),
    inVideoKbps: stat(col(points, 'inVideoKbps')),
    rttMs: stat(col(points, 'rttMs')),
    jitterMs: stat(col(points, 'jitterMs')),
    jitterBufferMs: stat(col(points, 'jitterBufferMs')),
    inLossPct: stat(col(points, 'inLossPct')),
    remoteLossPct: stat(col(points, 'remoteLossPct')),
    concealedPct: stat(col(points, 'concealedPct')),
    setupMs: setupTimeMs(final.events),
    activeRatio: { outA: round(active('outA'), 2), outV: round(active('outV'), 2), inA: round(active('inA'), 2), inV: round(active('inV'), 2) },
    lastResolution: [...points].reverse().find((p) => p.outRes)?.outRes || null,
  };

  const checks = [];
  const add = (id, title, status, detail) => checks.push({ id, title, status, detail });

  // 1. connection
  if (meta.connectedWithinMs === null || meta.connectedWithinMs === undefined) {
    add('connect', 'Peer connection reaches "connected"', 'fail', 'Never reached connected before the timeout. Check preflight steps / permissions / screenshot.');
  } else {
    add('connect', 'Peer connection reaches "connected"', grade(summary.setupMs, T.setupMs),
      `Peer connection created -> connected in ${summary.setupMs} ms (page reached it ${meta.connectedWithinMs} ms after the flow started).`);
  }
  const bad = final.events.filter((e) => e.type === 'pc.connectionState' && (e.state === 'failed' || e.state === 'disconnected'));
  add('stable', 'No failed / disconnected states', bad.some((e) => e.state === 'failed') ? 'fail' : bad.length ? 'warn' : 'pass',
    bad.length ? `Saw: ${bad.map((e) => `${e.state}@${(e.t / 1000).toFixed(1)}s`).join(', ')}` : 'Connection state never dropped.');

  // 2. media is actually flowing (counter DELTAS, not "non-zero")
  const flowCheck = (id, title, expected, key, label, what) => {
    const has = flows[key] > 0;
    const status = expected ? (has ? (summary.activeRatio[key] < 0.5 ? 'warn' : 'pass') : 'fail') : (has ? 'pass' : 'skip');
    const detail = has
      ? `${label} advanced in ${Math.round(summary.activeRatio[key] * 100)}% of ${points.length} intervals.`
      : `${label} never advanced during the window. ${expected ? what : 'Not expected for this product.'}`;
    add(id, title, status, detail);
  };
  flowCheck('audioOut', 'Candidate audio is being sent', T.expect.audioOut, 'outA', 'outbound audio bytes', 'Mic track may be muted/absent, or the app never published it.');
  flowCheck('videoOut', 'Candidate video is being sent', T.expect.videoOut, 'outV', 'outbound video frames', 'Camera preview can look fine while nothing is published.');
  flowCheck('aiAudio', 'AI interviewer audio is arriving', T.expect.aiAudioIn, 'inA', 'inbound audio bytes', 'AI may not have spoken inside the window, or the agent/audio path is broken. Note: Opus DTX can pause packets during silence.');
  flowCheck('videoIn', 'Inbound video is arriving', T.expect.videoIn, 'inV', 'inbound video frames', 'Only a defect if the product is designed to send video to the candidate.');

  // 3. quality
  const lossAll = [...col(points, 'inLossPct'), ...col(points, 'remoteLossPct')];
  add('loss', 'Packet loss (p95)', grade(pctile(lossAll, 95), T.lossPct), `p95 ${pctile(lossAll, 95) ?? 'n/a'}% (inbound audio + far-end feedback on our outbound).`);
  add('rtt', 'Round-trip time (p95)', grade(summary.rttMs.p95, T.rttMs), `p95 ${summary.rttMs.p95 ?? 'n/a'} ms, median ${summary.rttMs.p50 ?? 'n/a'} ms.`);
  add('jitter', 'Jitter (p95)', grade(summary.jitterMs.p95, T.jitterMs), `p95 ${summary.jitterMs.p95 ?? 'n/a'} ms.`);
  add('fps', 'Outbound video frame rate (median)', flows.outV > 0 ? grade(summary.outFps.p50, T.outFps, true) : 'skip',
    `median ${summary.outFps.p50 ?? 'n/a'} fps at ${summary.lastResolution || 'n/a'}.`);
  add('conceal', 'Audio concealment (mean)', grade(summary.concealedPct.mean, T.concealedPct), `mean ${summary.concealedPct.mean ?? 'n/a'}% of inbound samples were synthesised by the decoder.`);
  const limited = points.filter((p) => p.outLimit && p.outLimit !== 'none');
  const ratio = points.length ? limited.length / points.length : 0;
  add('limit', 'Video not throttled by CPU / bandwidth', ratio > T.limitedRatio.warn ? 'warn' : 'pass',
    limited.length ? `Limited by ${[...new Set(limited.map((p) => p.outLimit))].join('/')} in ${Math.round(ratio * 100)}% of intervals.` : 'No quality limitation reported.');

  // 4. cleanup (only if the flow ended the interview)
  if (meta.cleanup) {
    const live = final.tracks.filter((t) => t.readyState === 'live').length;
    const openPcs = final.pcStates.filter((s) => s !== 'closed').length;
    add('cleanup', 'Tracks stopped and connection closed after exit', live === 0 && openPcs === 0 ? 'pass' : 'fail',
      `${live} live track(s), ${openPcs} non-closed peer connection(s) after leaving the interview.`);
  }

  const verdict = checks.some((c) => c.status === 'fail') ? 'fail' : checks.some((c) => c.status === 'warn') ? 'warn' : 'pass';
  return { verdict, checks, summary, series: points };
}

module.exports = { analyze, buildSeries, pctile };
