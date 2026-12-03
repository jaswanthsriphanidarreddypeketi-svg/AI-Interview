/* Runs INSIDE the page, before any app script (installed via context.addInitScript).
 * Observes only. Never alters app behaviour, never records media or DataChannel payloads,
 * and strips IPs / device ids from everything it exposes. */
(() => {
  if (window.__nova) return;

  const T0 = performance.now();
  const now = () => Math.round(performance.now() - T0);
  const events = [];
  const pcs = [];
  const tracks = new Map(); // track.id -> record
  const recorders = [];
  const ev = (type, data = {}) => events.push({ t: now(), type, ...data });

  // ---- RTCPeerConnection -------------------------------------------------
  const NativePC = window.RTCPeerConnection;
  if (NativePC) {
    function PatchedPC(...args) {
      const pc = new NativePC(...args);
      const idx = pcs.push(pc) - 1;
      ev('pc.created', { pc: idx });
      pc.addEventListener('connectionstatechange', () =>
        ev('pc.connectionState', { pc: idx, state: pc.connectionState }));
      pc.addEventListener('iceconnectionstatechange', () =>
        ev('pc.iceState', { pc: idx, state: pc.iceConnectionState }));
      return pc;
    }
    PatchedPC.prototype = NativePC.prototype;
    Object.setPrototypeOf(PatchedPC, NativePC); // keeps statics like generateCertificate
    window.RTCPeerConnection = PatchedPC;

    const origCreateDC = NativePC.prototype.createDataChannel;
    NativePC.prototype.createDataChannel = function (label, opts) {
      const dc = origCreateDC.call(this, label, opts);
      ev('dc.created', { label });
      dc.addEventListener('open', () => ev('dc.open', { label }));
      dc.addEventListener('close', () => ev('dc.close', { label }));
      return dc; // payloads are never read or stored
    };
  }

  // ---- getUserMedia + track lifecycle -------------------------------------
  const SAFE_SETTINGS = ['width', 'height', 'frameRate', 'aspectRatio', 'sampleRate',
    'channelCount', 'echoCancellation', 'noiseSuppression', 'autoGainControl'];
  const safeSettings = (t) => {
    const s = t.getSettings ? t.getSettings() : {};
    const o = {};
    SAFE_SETTINGS.forEach((k) => { if (s[k] !== undefined) o[k] = s[k]; });
    return o;
  };
  const register = (track) => {
    if (tracks.has(track.id)) return;
    const rec = { kind: track.kind, createdAt: now(), stoppedAt: null, endedAt: null, track };
    tracks.set(track.id, rec);
    track.addEventListener('ended', () => { rec.endedAt = now(); ev('track.ended', { kind: track.kind }); });
  };

  const md = navigator.mediaDevices;
  if (md && md.getUserMedia) {
    const origGUM = md.getUserMedia.bind(md);
    md.getUserMedia = async function (constraints) {
      ev('gum.request', { audio: !!(constraints && constraints.audio), video: !!(constraints && constraints.video) });
      try {
        const stream = await origGUM(constraints);
        stream.getTracks().forEach(register);
        ev('gum.ok', { kinds: stream.getTracks().map((t) => t.kind) });
        return stream;
      } catch (e) {
        ev('gum.error', { name: e && e.name });
        throw e;
      }
    };
  }
  // track.stop() does NOT fire 'ended', so wrap it to catch deliberate cleanup.
  const origStop = MediaStreamTrack.prototype.stop;
  MediaStreamTrack.prototype.stop = function () {
    const rec = tracks.get(this.id);
    if (rec && rec.stoppedAt === null) { rec.stoppedAt = now(); ev('track.stop', { kind: this.kind }); }
    return origStop.call(this);
  };

  // ---- MediaRecorder (is the app recording client-side?) ---------------------
  const NativeMR = window.MediaRecorder;
  if (NativeMR) {
    function PatchedMR(stream, opts) {
      const mr = new NativeMR(stream, opts);
      const rec = { mimeType: mr.mimeType, state: 'created', chunks: 0, bytes: 0, startedAt: null, stoppedAt: null };
      recorders.push(rec);
      mr.addEventListener('start', () => { rec.state = 'recording'; rec.startedAt = now(); ev('rec.start'); });
      mr.addEventListener('dataavailable', (e) => { rec.chunks += 1; rec.bytes += e.data ? e.data.size : 0; });
      mr.addEventListener('stop', () => { rec.state = 'stopped'; rec.stoppedAt = now(); ev('rec.stop'); });
      return mr;
    }
    PatchedMR.prototype = NativeMR.prototype;
    Object.setPrototypeOf(PatchedMR, NativeMR);
    window.MediaRecorder = PatchedMR;
  }

  // ---- stats snapshot ------------------------------------------------------
  const KEEP = new Set(['inbound-rtp', 'outbound-rtp', 'remote-inbound-rtp', 'remote-outbound-rtp',
    'candidate-pair', 'transport']);
  const DROP = new Set(['address', 'ip', 'port', 'relatedAddress', 'relatedPort', 'usernameFragment',
    'url', 'trackIdentifier', 'mid', 'rid', 'certificateId', 'localCertificateId', 'remoteCertificateId']);

  async function stats() {
    const out = { ts: Date.now(), t: now(), pcs: [] };
    for (let i = 0; i < pcs.length; i += 1) {
      const pc = pcs[i];
      const p = { idx: i, connectionState: pc.connectionState, iceConnectionState: pc.iceConnectionState, entries: [] };
      if (pc.connectionState !== 'closed') {
        try {
          const report = await pc.getStats();
          report.forEach((e) => {
            if (e.type === 'local-candidate') {
              p.entries.push({ id: e.id, type: e.type, candidateType: e.candidateType, protocol: e.protocol });
              return;
            }
            if (!KEEP.has(e.type)) return;
            const o = {};
            Object.keys(e).forEach((k) => {
              const v = e[k];
              if (!DROP.has(k) && (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean')) o[k] = v;
            });
            p.entries.push(o);
          });
        } catch (err) { p.error = String((err && err.name) || err); }
      }
      out.pcs.push(p);
    }
    return out;
  }

  // Cumulative energy of audio arriving from the far end. Rises only while someone is actually talking.
  async function inboundEnergy() {
    let e = 0;
    for (const pc of pcs) {
      if (pc.connectionState === 'closed') continue;
      try {
        const rep = await pc.getStats();
        rep.forEach((x) => { if (x.type === 'inbound-rtp' && (x.kind || x.mediaType) === 'audio') e += x.totalAudioEnergy || 0; });
      } catch (err) { /* ignore */ }
    }
    return { e, ts: Date.now() };
  }

  const trackSnapshot = () => [...tracks.values()].map((r) => ({
    kind: r.kind,
    readyState: r.track.readyState,
    enabled: r.track.enabled,
    muted: r.track.muted,
    createdAt: r.createdAt,
    stoppedAt: r.stoppedAt,
    endedAt: r.endedAt,
    settings: safeSettings(r.track),
  }));

  window.__nova = {
    stats,
    inboundEnergy,
    events: () => events.slice(),
    tracks: trackSnapshot,
    recorders: () => recorders.map((r) => ({ ...r })),
    connected: () => pcs.some((pc) => pc.connectionState === 'connected'),
    pcStates: () => pcs.map((pc) => pc.connectionState),
  };
})();
