// Pre-speak gate: call it right before the bot speaks. It returns only when the AI has really finished.
//
// The bot may speak only when ALL of these hold:
//   1. TEXT   - the AI's bubble is gone (finished), or it has stopped growing AND ends a sentence.
//   2. AUDIO  - inbound AI audio energy has stayed below cfg.timing.aiEnergyRate for cfg.timing.aiSilenceMs.
//               (No audio probe? fall back to cfg.timing.noAudioStableMs of no text change.)
//   3. INDICATOR - cfg.selectors.aiSpeaking (if configured) is not visible.
//
// Results:
//   ok:true                      -> speak now
//   ok:false, reason:'ai-continued' -> the AI started another message; do NOT speak, capture again
//   ok:false, reason:'timeout'   -> never settled within cfg.timing.aiMaxWaitMs; caller decides (log + answer anyway)
//
// Needs: window.__qaChat.snapshot() -> { cur, streams, seq, total }  (src/qa/chat-capture.js)
//        window.__nova.inboundEnergy() -> { e, ts }                  (src/monitor/page-hook.js)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Finished-message counter: `total` if the capture exposes it (it never wraps), else `seq`.
 * opts.countKey forces one of them explicitly ('total' or 'seq').
 */
const counterOf = (snap, countKey) => {
  if (countKey && Number.isFinite(snap[countKey])) return snap[countKey];
  return Number.isFinite(snap.total) ? snap.total : (snap.seq || 0);
};

/** True when the text ends like a finished sentence (., ?, !, ellipsis, optionally followed by a quote/bracket). */
const SENTENCE_END = /[.?!\u2026]["'\u201d\u2019)\]]*\s*$/;
const endsSentence = (t) => SENTENCE_END.test(String(t || '').trim());

function defaultReaders(page, cfg) {
  const sel = cfg.selectors && cfg.selectors.aiSpeaking;
  return {
    snap: () => page.evaluate(() => (window.__qaChat ? window.__qaChat.snapshot() : null)).catch(() => null),
    energy: () => page.evaluate(() => (window.__nova && window.__nova.inboundEnergy ? window.__nova.inboundEnergy() : null)).catch(() => null),
    speakingIndicator: sel ? () => page.locator(sel).first().isVisible().catch(() => false) : null,
  };
}

async function gateBeforeSpeaking(page, cfg, opts = {}) {
  const T = cfg.timing || {};
  const log = opts.log || (() => {});
  const rd = { ...defaultReaders(page, cfg), ...(opts.readers || {}) };
  const text = String(opts.text || '').trim();
  const allowPartial = opts.allowPartial || (() => false);
  const silenceMs = T.aiSilenceMs ?? 3000;
  const textStableMs = T.textStableMs ?? 1500;
  const noAudioStableMs = T.noAudioStableMs ?? 4000;
  const maxWaitMs = T.aiMaxWaitMs ?? 90000;
  const energyRate = T.aiEnergyRate ?? 0.0005;
  const pollMs = opts.pollMs ?? 250;
  // messageFinished (alias: questionFinished): the question being answered was ALREADY a finished
  // message (its bubble was removed before we got here). Then ANY live bubble text, or any finished
  // message newer than baseCount, is the AI talking again. baseCount (alias: baseSeq) is the
  // finished-message counter at the moment the question was READ, not when this gate starts.
  const questionFinished = !!(opts.messageFinished ?? opts.questionFinished);
  const baseSeq = Number.isFinite(opts.baseCount)
    ? opts.baseCount
    : (Number.isFinite(opts.baseSeq) ? opts.baseSeq : null);
  const countKey = opts.countKey || null;

  const t0 = Date.now();
  const signals = [];
  const mark = (name) => { if (!signals.some((s) => s.name === name)) signals.push({ name, atMs: Date.now() - t0 }); };
  const audio = { available: false, samples: 0, maxRate: 0, lastRate: 0, firstE: null, lastE: null, changed: false };

  let lastEnergy = null;
  let quietSince = null;
  let base = null;            // first text snapshot taken by this gate
  let lastCur = '';
  let lastTextChangeAt = t0;
  let bubbleGone = false;
  let indicatorSeen = false;
  let result = null;

  const finish = (ok, reason) => {
    const currentText = lastCur || text;
    const partial = !endsSentence(currentText) && !allowPartial(currentText);
    return {
      ok, reason, waitedMs: Date.now() - t0, signals, audio, finalText: lastCur || '',
      bubbleGone, partial, truncated: ok && bubbleGone && partial, indicatorSeen,
    };
  };

  while (Date.now() - t0 < maxWaitMs) {
    const now = Date.now();

    // ---- 1. TEXT ----
    const snap = await rd.snap();
    if (snap) {
      const cur = snap.cur || '';
      const seq = counterOf(snap, countKey);
      if (!base) {
        base = { seq: baseSeq !== null ? baseSeq : seq, cur: questionFinished ? '' : cur };
        lastCur = base.cur;
        bubbleGone = base.cur === '';
        if (bubbleGone) mark('bubble-gone');
      }
      if (base.cur === '') {
        // The question's bubble was already gone: any new text or newer finished message means the AI is talking again.
        if (cur !== '' || seq > base.seq) { result = finish(false, 'ai-continued'); break; }
      } else {
        // Bubble was still showing when we started.
        if (cur === '' && !bubbleGone) { bubbleGone = true; lastCur = lastCur || base.cur; mark('bubble-gone'); }
        else if (cur !== '') {
          const sameMessage = cur.startsWith(base.cur) || base.cur.startsWith(cur) || cur.startsWith(lastCur) || lastCur.startsWith(cur);
          if (!sameMessage && seq > base.seq) { result = finish(false, 'ai-continued'); break; }
          if (cur !== lastCur) { lastCur = cur; lastTextChangeAt = now; mark('text-growing'); }
        }
      }
    } else if (!base) {
      base = { seq: 0, cur: '' };   // no capture script on the page: rely on audio / fallback timer
    }

    // ---- 2. AUDIO ----
    const en = await rd.energy();
    if (en) {
      audio.available = true;
      if (audio.firstE === null) audio.firstE = en.e;
      audio.lastE = en.e;
      audio.changed = audio.lastE > audio.firstE;
      if (lastEnergy && en.ts > lastEnergy.ts) {
        const rate = (en.e - lastEnergy.e) / ((en.ts - lastEnergy.ts) / 1000);
        audio.samples += 1; audio.lastRate = rate; audio.maxRate = Math.max(audio.maxRate, rate);
        if (rate > energyRate) quietSince = null;
        else if (quietSince === null) quietSince = now;
      }
      lastEnergy = en;
    }

    // ---- 3. INDICATOR ----
    let indicatorOn = false;
    if (rd.speakingIndicator) {
      indicatorOn = await rd.speakingIndicator();
      if (indicatorOn) { indicatorSeen = true; quietSince = null; }
    }

    // ---- decide ----
    const currentText = lastCur || text;
    const partial = !endsSentence(currentText) && !allowPartial(currentText);
    const textOk = bubbleGone || (!partial && now - lastTextChangeAt >= textStableMs);
    const audioOk = audio.available
      ? quietSince !== null && now - quietSince >= silenceMs
      : (mark('audio-unavailable'), now - lastTextChangeAt >= noAudioStableMs && now - t0 >= noAudioStableMs);

    if (textOk && audioOk && !indicatorOn) {
      mark('ready');
      result = finish(true, 'gates-passed');
      break;
    }
    await sleep(pollMs);
  }

  if (!result) result = finish(false, 'timeout');
  if (result.truncated) log('WARN: AI bubble ended without sentence-final punctuation (text may be cut off by the UI).');
  // Only warn when the fallback was actually used. An early ai-continued break never samples audio.
  if (signals.some((s) => s.name === 'audio-unavailable')) log('WARN: no inbound audio probe; used text-stability fallback.');
  log(`gate: ${result.reason} after ${result.waitedMs} ms (audio maxRate ${audio.maxRate.toFixed(5)}/s)`);
  return result;
}

module.exports = { gateBeforeSpeaking, endsSentence };
