// Offline test of the pre-speak gate. No browser, no HelloNova: the AI's voice and bubble are simulated.
const { gateBeforeSpeaking } = require('../src/qa/turn-gate');

const cfg = {
  selectors: { aiSpeaking: null },
  timing: { aiSilenceMs: 300, aiMaxWaitMs: 2500, aiEnergyRate: 0.0005, textStableMs: 150, noAudioStableMs: 400 },
};
let failed = 0;
const ok = (name, cond, extra = '') => { console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `  ${extra}`}`); if (!cond) failed += 1; };

/** Simulated inbound audio: speaking during the given [from,to) windows (ms since start), silent otherwise. */
function audioReader(windows, available = true) {
  const start = Date.now(); let e = 0; let lastTs = start;
  return async () => {
    if (!available) return null;
    const now = Date.now(); const dt = (now - lastTs) / 1000;
    const t = now - start;
    if (windows.some(([a, b]) => t >= a && t < b)) e += 0.05 * dt;   // well above the 0.0005/s threshold
    lastTs = now;
    return { e, ts: now };
  };
}
/** Simulated bubble: steps = [[atMs, cur, seq], ...] (last step at or before now wins). */
function textReader(steps) {
  const start = Date.now();
  return async () => {
    const t = Date.now() - start; let s = steps[0];
    for (const x of steps) if (t >= x[0]) s = x;
    return { cur: s[1], streams: [], seq: s[2] };
  };
}
const run = (readers, text, extra = {}) => gateBeforeSpeaking(null, cfg, { text, readers, pollMs: 25, ...extra });

(async () => {
  console.log('== gate');

  let g = await run({ snap: textReader([[0, '', 1]]), energy: audioReader([[0, 600]]) }, 'Tell me about yourself?');
  ok('waits for AI audio to stop, then the silence window', g.ok && g.waitedMs >= 850, `waited ${g.waitedMs}`);

  g = await run({ snap: textReader([[0, '', 1]]), energy: audioReader([[0, 300], [500, 900]]) }, 'Tell me about yourself?');
  ok('a mid-message pause shorter than the silence window does NOT release the bot', g.ok && g.waitedMs >= 1150, `waited ${g.waitedMs}`);

  g = await run({
    snap: textReader([[0, 'Hello. I am Neha, your AI', 1], [500, 'Hello. I am Neha, your AI interviewer. How are you today?', 1]]),
    energy: audioReader([]),
  }, 'Hello. I am Neha, your AI');
  ok('partial text with the bubble still showing is never answered until the sentence completes', g.ok && g.waitedMs >= 650, `waited ${g.waitedMs}`);

  g = await run({
    snap: textReader([[0, 'Could', 1], [200, 'Could you describe a recent project?', 1], [300, '', 2]]),
    energy: audioReader([]),
  }, 'Could');
  ok('returns the FINAL text when the message grew while waiting', g.ok && g.finalText === 'Could you describe a recent project?', JSON.stringify(g.finalText));

  // --- question already finished (the persona/branch design) ---
  const fin = { questionFinished: true, baseSeq: 5 };
  g = await run({ snap: textReader([[0, '', 5]]), energy: audioReader([]) }, 'What is your notice period?', fin);
  ok('finished question, nothing new -> released', g.ok && g.reason === 'gates-passed', JSON.stringify(g));

  g = await run({ snap: textReader([[0, 'So, ', 5]]), energy: audioReader([]) }, 'What is your notice period?', fin);
  ok('finished question + live bubble already showing (AI talked during the LLM call) -> ai-continued', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 6]]), energy: audioReader([]) }, 'What is your notice period?', fin);
  ok('a newer FINISHED message arrived before the gate started (total 6 > baseSeq 5) -> ai-continued', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  g = await run({ snap: async () => ({ cur: '', streams: [], seq: 2, total: 5 }), energy: audioReader([]) }, 'What is your notice period?', fin);
  ok('uses snapshot.total (never wraps) when the capture exposes it', g.ok, JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 2]]), energy: audioReader([]) }, 'Hello. I am Neha, your AI');
  ok('bubble gone + partial text -> released but flagged truncated', g.ok && g.truncated === true, JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 2]]), energy: audioReader([]) }, 'Are you still there? Take your time \u2014 just let', { allowPartial: (t) => /^are you still there/i.test(t) });
  ok('known prelude is allowed to be partial (not flagged)', g.ok && g.truncated === false, JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 2], [150, 'Could you share what techniques you applied there?', 2]]), energy: audioReader([]) }, 'That is helpful.');
  ok('AI starts another message while we wait -> ai-continued, bot must not speak', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 2], [150, '', 3]]), energy: audioReader([]) }, 'That is helpful.');
  ok('a new finished stream (seq bump) while we wait -> ai-continued', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 1]]), energy: audioReader([], false) }, 'What is your notice period?');
  ok('no audio probe -> falls back to text stability and says so', g.ok && g.signals.some((s) => s.name === 'audio-unavailable') && g.waitedMs >= 400, JSON.stringify(g));

  g = await gateBeforeSpeaking(null, { ...cfg, timing: { ...cfg.timing, aiMaxWaitMs: 800 } },
    { text: 'x?', readers: { snap: textReader([[0, '', 1]]), energy: audioReader([[0, 99999]]) }, pollMs: 25 });
  ok('AI never goes quiet -> timeout (caller must log and decide)', !g.ok && g.reason === 'timeout', JSON.stringify(g));

  let indicatorOn = true; setTimeout(() => { indicatorOn = false; }, 500);
  g = await run({ snap: textReader([[0, '', 1]]), energy: audioReader([]), speakingIndicator: async () => indicatorOn }, 'What is your notice period?');
  ok('speaking indicator blocks until it clears', g.ok && g.indicatorSeen && g.waitedMs >= 800, `waited ${g.waitedMs}`);

  // --- requested option names: messageFinished / baseCount / countKey ---
  g = await run({ snap: textReader([[0, '', 5]]), energy: audioReader([]) }, 'What is your notice period?', { messageFinished: true, baseCount: 5 });
  ok('messageFinished + baseCount: finished question, nothing new -> released', g.ok, JSON.stringify(g));

  g = await run({ snap: textReader([[0, '', 6]]), energy: audioReader([]) }, 'What is your notice period?', { messageFinished: true, baseCount: 5 });
  ok('messageFinished + baseCount: a newer finished message -> ai-continued', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  g = await run({ snap: async () => ({ cur: '', streams: [], seq: 2, total: 9 }), energy: audioReader([]) }, 'What is your notice period?', { messageFinished: true, baseCount: 2, countKey: 'seq' });
  ok('countKey "seq" ignores a larger total', g.ok, JSON.stringify(g));

  g = await run({ snap: async () => ({ cur: '', streams: [], seq: 2, total: 9 }), energy: audioReader([]) }, 'What is your notice period?', { messageFinished: true, baseCount: 2 });
  ok('without countKey the never-wrapping total is used (9 > 2) -> ai-continued', !g.ok && g.reason === 'ai-continued', JSON.stringify(g));

  console.log(failed ? `\nGATE SELFTEST FAILED (${failed})` : '\nGATE SELFTEST OK');
  process.exit(failed ? 1 : 0);
})();
