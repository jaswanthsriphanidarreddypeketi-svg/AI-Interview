const fs = require('fs');
const path = require('path');
const { speak } = require('../voice');
const { similarity, containment, normalize, answerHash } = require('./text');
const { sleep } = require('../monitor');
const { gateBeforeSpeaking } = require('./turn-gate');
const BASE_CFG = require('../config/interview.config');

const stamp = (t0) => Math.round((Date.now() - t0) / 100) / 10;
const typeOf = (item) => (String((item && item.type) || 'main').toLowerCase() === 'followup' ? 'followup' : 'main');
const REASK_TEXT = /circle back|let me ask (more )?directly|refocus|once more|repeat (that|the question)/i;

/** The in-page capture (src/qa/chat-capture.js) sees the bubble while it streams; prefer it. */
async function readChat(page) {
  return page.evaluate(() => (window.__qaChat ? window.__qaChat.snapshot() : null)).catch(() => null);
}

function cleanQuestion(cfg, raw) {
  const cleaned = cfg.cleanQuestion ? cfg.cleanQuestion(raw) : raw;
  return String(cleaned || raw || '').trim();
}

const GENERIC_ID = /^generic-\d+$/;

/**
 * Every generated answer audio must carry <audio>.txthash containing the SHA-256 of the
 * answer text it was generated from. Returns { errors, warnings }; callers abort on errors
 * (a stale sidecar means "npm run answers" must be rerun) and log warnings for missing ones.
 *
 * In persona mode the LLM supplies job answers, so only the prelude and the generic-N bank
 * entries that can be spoken as fallback need valid audio. Items and other bank entries are
 * not used in that mode and are ignored.
 */
function checkAnswerHashes(script, answersDir, { persona = false } = {}) {
  const errors = [];
  const warnings = [];
  const bank = Array.isArray(script && script.bank) ? script.bank : [];
  const groups = persona
    ? [script && script.prelude, bank.filter((item) => GENERIC_ID.test(String((item && item.id) || '')))]
    : [script && script.prelude, script && script.items, script && script.bank];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const item of group) {
      if (!item || !item.answer || !item.audio) continue;
      const audioFile = path.resolve(answersDir, item.audio);
      const hashFile = `${audioFile}.txthash`;
      const want = answerHash(item.answer);
      let got = '';
      try {
        got = fs.readFileSync(hashFile, 'utf8').trim().toLowerCase();
      } catch {
        warnings.push(`${item.id}: missing ${path.basename(hashFile)} for ${path.basename(audioFile)}`);
        continue;
      }
      if (!got) warnings.push(`${item.id}: empty ${path.basename(hashFile)} for ${path.basename(audioFile)}`);
      else if (got !== want) errors.push(`${item.id}: ${path.basename(audioFile)} is stale (audio hash ${got.slice(0, 12)}..., script hash ${want.slice(0, 12)}...)`);
    }
  }
  return { errors, warnings };
}

async function isDone(page, sel) { return page.locator(sel).first().isVisible().catch(() => false); }

/** Read the real transcript panel: header <p> has "<speaker> · mm:ss", body <p> has the text. */
async function readTranscript(page, cfg) {
  const caption = await page.locator(cfg.selectors.aiNameCaption).first().innerText({ timeout: 1000 }).catch(() => '');
  const rows = await page.$$eval(cfg.selectors.transcriptLine, (els) => els.map((el) => {
    const ps = Array.from(el.querySelectorAll(':scope > p'));
    return {
      header: ps[0] ? (ps[0].innerText || '') : '',
      body: ps[1] ? (ps[1].innerText || '') : '',
    };
  })).catch(() => []);
  let aiName = String(caption || '').split(/[–—]|\s-\s/)[0].trim();
  const lines = rows.map((row) => {
    const header = String(row.header || '').replace(/\s+/g, ' ').trim();
    const m = header.match(/^(.*?)\s*[·•|]\s*(\d{1,2}):(\d{2})\b/);
    return {
      header,
      speaker: m ? m[1].trim() : header,
      at: m ? Number(m[2]) * 60 + Number(m[3]) : null,
      text: String(row.body || '').replace(/\s+/g, ' ').trim(),
    };
  }).filter((l) => l.text);
  if (!aiName) aiName = lines[0] ? lines[0].speaker : '';
  const speakerLabels = [...new Set(lines.map((l) => l.speaker).filter(Boolean))];
  return {
    aiName,
    speakerLabels,
    lines: lines.map((l) => ({ ...l, candidate: l.speaker !== aiName })),
  };
}

async function getTranscript(page, cfg) {
  return (await readTranscript(page, cfg)).lines;
}

/**
 * Accumulates transcript snapshots while the interview runs.
 *
 * The live panel is replaced by the completion screen when the interview ends, so a single
 * read at the end can return zero lines even though the panel had lines a moment earlier
 * (this is exactly how run 1 lost its whole transcript). Merging snapshots also upgrades a
 * partial line such as "Are you" to its completed text without duplicating it.
 */
function createTranscriptCollector() {
  const lines = [];
  const seen = new Set();
  let aiName = '';
  const keyOf = (l) => `${l.speaker}\u0000${Number.isFinite(l.at) ? l.at : ''}\u0000${l.text}`;
  return {
    merge(snapshot) {
      if (!snapshot) return;
      if (snapshot.aiName) aiName = snapshot.aiName;
      for (const raw of snapshot.lines || []) {
        const text = String(raw.text || '').trim();
        if (!text) continue;
        const key = keyOf({ ...raw, text });
        if (seen.has(key)) continue;
        const slot = lines.filter((l) => l.speaker === raw.speaker && l.at === raw.at);
        const related = slot.find((l) => text.startsWith(l.text) || l.text.startsWith(text));
        if (related) {
          if (text.length > related.text.length) {
            seen.delete(keyOf(related));
            related.text = text;
            if (raw.header) related.header = raw.header;
            seen.add(keyOf(related));
          }
          continue;
        }
        const copy = { ...raw, text };
        lines.push(copy);
        seen.add(keyOf(copy));
      }
    },
    snapshot() {
      const finalAi = aiName || (lines[0] ? lines[0].speaker : '');
      const out = lines.map((l) => ({ ...l, candidate: l.speaker !== finalAi }));
      return {
        aiName: finalAi,
        speakerLabels: [...new Set(out.map((l) => l.speaker).filter(Boolean))],
        lines: out,
      };
    },
    size: () => lines.length,
  };
}

/**
 * Background sampler for window.__nova.inboundEnergy().
 *
 * Samples the cumulative inbound energy every 250 ms for the whole run. Each time the bot
 * finishes reading an AI message the caller records the read time; the sampler attributes any
 * energy rise since the previous read to that message's bubble (the AI only raises inbound
 * energy while its voice is active, which is while its bubble is live).
 *
 * run.inboundEnergy reports "AI voice heard on N of M messages". A flat-probe warning is only
 * emitted when M >= 3 and N == 0 - the probe worked but never heard the AI speak.
 */
function createInboundEnergySampler(page) {
  const samples = [];
  const messages = []; // { at, heard }
  let running = true;
  let lastReadAt = null;
  const timer = setInterval(async () => {
    if (!running) return;
    const en = await page
      .evaluate(() => (window.__nova && window.__nova.inboundEnergy ? window.__nova.inboundEnergy() : null))
      .catch(() => null);
    if (en && Number.isFinite(en.e)) samples.push({ ts: en.ts, e: en.e });
  }, 250);
  const timerUnref = timer.unref ? timer.unref() : null;
  void timerUnref;
  return {
    /** Call when the bot has finished reading one AI message at time `at`. */
    noteMessageRead(at) {
      const start = lastReadAt ?? Date.now() - 30000;
      const window = samples.filter((s) => s.ts >= start && s.ts <= at);
      const heard =
        window.length >= 2
          ? Math.max(...window.map((s) => s.e)) - Math.min(...window.map((s) => s.e)) > 0.001
          : false;
      messages.push({ at, heard });
      lastReadAt = at;
    },
    stop() {
      running = false;
      clearInterval(timer);
    },
    snapshot() {
      const M = messages.length;
      const N = messages.filter((m) => m.heard).length;
      const probeAvailable = samples.length > 0;
      return {
        probeAvailable,
        messages: M,
        heard: N,
        changed: samples.length >= 2
          ? Math.max(...samples.map((s) => s.e)) - Math.min(...samples.map((s) => s.e)) > 0.001
          : false,
        samples: samples.length,
        flat: M >= 3 && N === 0,
      };
    },
  };
}

async function openTranscript(page, cfg, log, { quiet = false } = {}) {
  let count = await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0);
  if (count) return { opened: false, count };
  const button = page.locator(cfg.selectors.transcriptButton).first();
  const visible = await button.isVisible().catch(() => false);
  const viewport = page.viewportSize ? page.viewportSize() : null;
  if (!visible) {
    if (!quiet) log(`WARN: transcript button is not visible at ${viewport ? `${viewport.width}x${viewport.height}` : 'the current viewport'}; transcript capture may be unavailable`);
    return { opened: false, count };
  }
  await button.click({ timeout: 3000 }).catch((e) => log(`WARN: could not open the transcript: ${e.message}`));
  await sleep(500);
  count = await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0);
  // An empty panel is normal right after joining: the first line only appears once Neha speaks.
  if (!count && !quiet) log('transcript panel is open and still empty; lines will be read as the interview progresses');
  return { opened: true, count };
}

const qWords = (q) => String(q || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Whole-word or word-prefix match for each intent, case-insensitive. */
function keywordHit(q, intents) {
  if (!Array.isArray(intents) || !intents.length) return 0;
  const words = qWords(q);
  const matched = intents.filter((intent) => {
    const parts = String(intent || '').toLowerCase().trim().split(/[^a-z0-9]+/).filter(Boolean);
    return parts.length > 0 && parts.every((part) => words.some((w) => w === part || w.startsWith(part)));
  }).length;
  return Math.min(1, matched / Math.min(3, intents.length));
}

function scoreAnswer(q, item) {
  const sim = similarity(q, item.question);
  const words = normalize(item.question).length;
  const contain = words >= 6 ? containment(item.question, q) : 0;
  const keyword = keywordHit(q, item.intents);
  const score = Math.max(sim, contain, keyword);
  const via = keyword > 0 && keyword >= sim && keyword >= contain ? 'intent' : 'matched';
  return { item, score, sim, contain, keyword, via };
}

function rankScripted(list, state) {
  return list.slice().sort((a, b) => {
    const aBlocked = typeOf(a.item) === 'followup' && a.item.parent && !state.answeredMains.has(a.item.parent);
    const bBlocked = typeOf(b.item) === 'followup' && b.item.parent && !state.answeredMains.has(b.item.parent);
    if (aBlocked !== bBlocked) return aBlocked ? 1 : -1;
    return b.score - a.score;
  });
}

function ensureState(state) {
  const s = state || {};
  if (!s.used) s.used = new Set();
  if (!s.reuseCount) s.reuseCount = new Map();
  if (!s.answeredMains) s.answeredMains = new Set();
  if (!Number.isFinite(s.genericIndex)) s.genericIndex = 0;
  if (!s.lastQuestion) s.lastQuestion = '';
  if (!s.lastAnswerId) s.lastAnswerId = null;
  return s;
}

/** Snapshot the mutable answer state so an ai-continued turn can be rolled back cleanly. */
function snapshotAnswerState(state) {
  return {
    used: new Set(state.used),
    reuseCount: new Map(state.reuseCount),
    answeredMains: new Set(state.answeredMains),
    genericIndex: state.genericIndex,
    lastQuestion: state.lastQuestion,
    lastAnswerId: state.lastAnswerId,
  };
}

function restoreAnswerState(state, snap) {
  state.used = new Set(snap.used);
  state.reuseCount = new Map(snap.reuseCount);
  state.answeredMains = new Set(snap.answeredMains);
  state.genericIndex = snap.genericIndex;
  state.lastQuestion = snap.lastQuestion;
  state.lastAnswerId = snap.lastAnswerId;
}

/**
 * Pick the answer for `q`.
 * score = max(similarity, containment (6+ word questions only), keywordHit).
 * Unused scripted items first; then bank entries by intent; then generic-1..3.
 * Used items are only eligible when the AI is re-asking.
 */
function selectAnswer(q, script, state) {
  const s = ensureState(state);
  const items = Array.isArray(script && script.items) ? script.items : [];
  const bank = Array.isArray(script && script.bank) ? script.bank : [];
  const th = s.thresholds || BASE_CFG.thresholds || {};
  const answerMatch = Number.isFinite(th.answerMatch) ? th.answerMatch : 0.5;
  const sameQuestion = Number.isFinite(th.sameQuestion) ? th.sameQuestion : 0.6;
  const isReask = !!s.lastQuestion && (similarity(q, s.lastQuestion) >= sameQuestion || REASK_TEXT.test(q));

  if (isReask) {
    const used = items
      .filter((item) => s.used.has(item.id))
      .map((item) => scoreAnswer(q, item))
      .filter((c) => c.score >= answerMatch || (REASK_TEXT.test(q) && c.item.id === s.lastAnswerId));
    const bestUsed = rankScripted(used, s)[0];
    if (bestUsed) {
      const count = s.reuseCount.get(bestUsed.item.id) || 0;
      if (count < 1) {
        s.reuseCount.set(bestUsed.item.id, count + 1);
        return {
          item: bestUsed.item,
          answerSource: 'reuse',
          matchScore: bestUsed.score,
          matchedId: bestUsed.item.id,
          via: bestUsed.via,
        };
      }
      const mentioned = bank.find((b) => b.id === 'as-mentioned');
      if (mentioned) {
        s.used.add(mentioned.id);
        return {
          item: mentioned,
          answerSource: 'intent',
          matchScore: 1,
          matchedId: mentioned.id,
          via: 'intent',
        };
      }
    }
  }

  const unused = rankScripted(items
    .filter((item) => !s.used.has(item.id))
    .map((item) => scoreAnswer(q, item))
    .filter((c) => c.score >= answerMatch), s);
  if (unused.length) {
    const chosen = unused[0];
    s.used.add(chosen.item.id);
    if (typeOf(chosen.item) === 'main') s.answeredMains.add(chosen.item.id);
    return {
      item: chosen.item,
      answerSource: chosen.via,
      matchScore: chosen.score,
      matchedId: chosen.item.id,
      via: chosen.via,
    };
  }

  const bankCandidates = bank
    .filter((b) => b.id !== 'as-mentioned' && !s.used.has(b.id))
    .map((b) => ({ item: b, keyword: keywordHit(q, b.intents) }))
    .filter((b) => b.keyword >= 0.34)
    .sort((a, b) => b.keyword - a.keyword);
  if (bankCandidates.length) {
    const chosen = bankCandidates[0];
    s.used.add(chosen.item.id);
    return {
      item: chosen.item,
      answerSource: 'intent',
      matchScore: chosen.keyword,
      matchedId: chosen.item.id,
      via: 'intent',
    };
  }

  const generics = bank.filter((b) => /^generic-\d+$/.test(String(b.id || '')))
    .sort((a, b) => Number(String(a.id).replace(/\D/g, '')) - Number(String(b.id).replace(/\D/g, '')));
  if (generics.length) {
    const chosen = generics[s.genericIndex % generics.length];
    s.genericIndex += 1;
    return {
      item: chosen,
      answerSource: 'generic',
      matchScore: 0,
      matchedId: chosen.id,
      via: 'generic',
    };
  }

  return null;
}

/**
 * The scripted fallback for the opt-in persona. It always uses generic-N, never an unrelated
 * scripted answer. Returns null when the bank has no generic entry, so the caller can end with
 * no-answer.
 */
function pickPersonaFallback(script, state) {
  const s = ensureState(state);
  const generics = (Array.isArray(script && script.bank) ? script.bank : [])
    .filter((b) => /^generic-\d+$/.test(String((b && b.id) || '')))
    .sort((a, b) => Number(String(a.id).replace(/\D/g, '')) - Number(String(b.id).replace(/\D/g, '')));
  if (!generics.length) return null;
  const chosen = generics[s.genericIndex % generics.length];
  s.genericIndex += 1;
  return chosen;
}

/** The site streams text word by word; a message is only complete once it ends in "?". */
const isCompleteQuestion = (t) => /\?\s*$/.test(String(t || ''));

const QUESTION_START = /^(how|what|why|when|where|who|which|can|could|would|should|do|does|did|are|is|was|were|have|has|had|tell me|describe|walk me|share|explain|give me|let'?s talk)\b/i;

// Bound the "AI kept talking while the answer was prepared" loop. A keep-alive, reminder, or ack
// keeps the prepared answer; a real new question discards it.
const MAX_REGATES = 3;

// A shared question stem ("What is your ...?") must not make two different questions look the
// same. The re-gate uses a stricter test than the scripted-answer re-ask heuristic.
const SAME_QUESTION_STRICT = 0.8;

/** True when `a` restates `b` (exact, near-exact, or a prefix), not merely the same stem. */
function isSameQuestionText(a, b) {
  const na = normalize(a); const nb = normalize(b);
  if (!na.length || !nb.length) return false;
  if (na.join(' ') === nb.join(' ')) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (short.length >= 4 && long.slice(0, short.length).join(' ') === short.join(' ')) return true;
  return similarity(a, b) >= SAME_QUESTION_STRICT;
}

/** True for a real question, not an acknowledgement such as "Thanks for sharing that." */
function looksLikeQuestion(t) {
  const s = String(t || '').trim();
  if (!s) return false;
  if (isCompleteQuestion(s)) return true;
  return QUESTION_START.test(s);
}

/**
 * Consume the AI chat capture one finished message at a time. The site removes the bubble when
 * Neha stops speaking; chat-capture pushes that finished text into `streams`. Reading finished
 * messages (instead of the half-typed bubble) is what prevents answering "I appreciate" or
 * "Thanks" as if it were a question.
 */
function newChatState() {
  return { lastTotal: 0, queue: [], stableText: '', stableAt: 0, suppress: '' };
}

async function nextFinishedMessage(page, cfg, st) {
  const snap = await readChat(page);
  if (!snap) return null;
  const total = Number.isFinite(snap.total) ? snap.total : snap.seq;
  if (!Number.isFinite(st.lastTotal)) st.lastTotal = total;
  if (total > st.lastTotal) {
    const delta = Math.min(total - st.lastTotal, snap.streams.length);
    st.lastTotal = total;
    if (delta > 0) st.queue.push(...snap.streams.slice(-delta));
  }
  while (st.queue.length) {
    const text = st.queue.shift();
    if (st.suppress && text === st.suppress) { st.suppress = ''; continue; }
    if (text) return text;
  }

  // Fallback for the rare case where the bubble is never removed: accept a stable, complete
  // question after a generously long silence. A later matching push is suppressed above.
  const cur = String(snap.cur || '').trim();
  if (cur && looksLikeQuestion(cur)) {
    if (cur !== st.stableText) { st.stableText = cur; st.stableAt = Date.now(); }
    const stableMs = Math.max(Number(cfg.timing.aiSilenceMs) || 3000, 8000);
    if (Date.now() - st.stableAt >= stableMs) {
      st.suppress = cur;
      st.stableText = '';
      st.stableAt = 0;
      return cur;
    }
  } else {
    st.stableText = '';
    st.stableAt = 0;
  }
  return null;
}

/** Wait for one finished AI message (or the completion screen). */
async function waitForAiMessage(page, cfg, st, timeoutMs, log, onTick, onMessage) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (onTick) await onTick();
    if (await isDone(page, cfg.selectors.done)) return { kind: 'done' };
    const text = await nextFinishedMessage(page, cfg, st);
    if (text) {
      if (onMessage) onMessage(text);
      return { kind: 'message', raw: text, text: cleanQuestion(cfg, text) };
    }
    await sleep(150);
  }
  log(`waiting for the interviewer to speak (${Math.round(timeoutMs / 1000)}s)`);
  return { kind: 'timeout' };
}

/** Join candidate transcript lines into the turn whose [speakStart, nextQuestion] window contains them. */
function assignTranscript(turns, lines, firstAiAt) {
  const list = Array.isArray(lines) ? lines : [];
  const firstAiLine = list.find((l) => !l.candidate && Number.isFinite(l.at));
  const offset = firstAiLine && Number.isFinite(firstAiAt) ? firstAiLine.at - firstAiAt : null;
  const candidates = list.map((l, index) => ({ ...l, index })).filter((l) => l.candidate);
  let cursor = 0;
  turns.forEach((turn) => {
    const start = Number.isFinite(turn.speakStartedAt) ? turn.speakStartedAt : turn.askedAt;
    const end = Number.isFinite(turn.nextQuestionAt)
      ? turn.nextQuestionAt
      : turn.speakEndedAt + (Number.isFinite(turn.nextQuestionLatencyMs) ? turn.nextQuestionLatencyMs / 1000 : 0);
    let chosen = [];
    if (offset !== null) {
      const lo = start + offset - 0.75;
      const hi = end + offset + 0.75;
      chosen = candidates.filter((l) => l.index >= cursor && Number.isFinite(l.at) && l.at >= lo && l.at <= hi);
    }
    if (!chosen.length) {
      // cursor is a transcript line index, not a position in the candidate array, so search
      // for the next candidate at/after it. This keeps turns assigned when timestamps drift.
      const next = candidates.find((l) => l.index >= cursor);
      if (next) chosen = [next];
    }
    turn.transcriptText = chosen.map((l) => l.text).join(' ').trim();
    turn.transcriptAt = chosen.map((l) => l.at);
    if (chosen.length) cursor = chosen[chosen.length - 1].index + 1;
  });
}

async function runInterviewBot(page, cfg, script, opts = {}) {
  const log = opts.log || ((m) => console.log(`[bot] ${m}`));
  const shots = opts.screenshot || (async () => {});
  const persona = opts.persona || null;
  const answersDir = opts.answersDir || 'fixtures/answers';
  if (opts.checkAudioHashes !== false) {
    const hashCheck = checkAnswerHashes(script, answersDir, { persona: !!persona });
    if (hashCheck.warnings.length) {
      for (const w of hashCheck.warnings) log(`WARN: ${w}`);
    }
    if (hashCheck.errors.length) {
      throw new Error(`Refusing to start: answer audio is stale or missing its .txthash file. Run "npm run answers" first.\n- ${hashCheck.errors.join('\n- ')}`);
    }
  }
  const t0 = Date.now();
  const asked = []; const turns = []; const events = []; const preludeLog = [];
  const personaTurns = [];
  // One persona/LLM+TTS result per question text. A re-gate or a re-read of the same question
  // must never call the model again; the prepared audio is reused verbatim.
  const personaAnswers = new Map();
  const discardOnContinue = !!opts.discardOnContinue; // test-only negative control (old behavior)
  const expected = Array.isArray(script.items) ? script.items : [];
  const state = ensureState({ thresholds: cfg.thresholds });
  let lastQ = ''; let lastRawQ = ''; let ended = 'unknown';
  let queued = null;
  let firstAiAt = null;
  let lastTurnEnd = t0;
  const chat = newChatState();
  const energySampler = createInboundEnergySampler(page);
  // Ack fallback: an ignored acknowledgement becomes the question if no further AI
  // message arrives within ackFallbackMs (prevents cut-off texts from timing out).
  let pendingAck = null;
  const ackFallbackMs = Number.isFinite(cfg.timing.ackFallbackMs) ? cfg.timing.ackFallbackMs : 12000;

  const prelude = Array.isArray(script.prelude) ? script.prelude : [];
  const usedPrelude = new Set();

  // First unused prelude line that matches (fuzzy, or a prefix such as "Are you still there? Take your time...").
  const preludeHit = (q) => {
    for (let i = 0; i < prelude.length; i += 1) {
      const p = prelude[i];
      // Repeatable lines ("Are you still there?") can be spoken again when the AI checks in
      // while a persona answer is being prepared; one-shot greetings are consumed once.
      if (usedPrelude.has(i) && !p.repeat) continue;
      if (similarity(q, p.question) >= cfg.thresholds.sameQuestion
        || q.toLowerCase().startsWith(p.question.replace(/\?\s*$/, '').toLowerCase())) return i;
    }
    return -1;
  };

  const opened = await openTranscript(page, cfg, log, { quiet: true });
  if (opened.opened) log('transcript panel opened (it starts empty; lines are read as the interview progresses)');
  else if (!opened.count) log('WARN: transcript panel could not be opened; answer fidelity will be reported as unchecked');

  // Keep a running copy of the transcript. The live panel can disappear when the completion
  // screen appears, so the final read alone is not reliable.
  const transcriptCollector = createTranscriptCollector();
  const TRANSCRIPT_CAPTURE_MS = 1000;
  let lastTranscriptCaptureAt = 0;
  let lastNonEmptyLines = 0;
  const captureTranscript = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && now - lastTranscriptCaptureAt < TRANSCRIPT_CAPTURE_MS) return;
    lastTranscriptCaptureAt = now;
    const snapshot = await readTranscript(page, cfg);
    if (snapshot.lines.length) {
      lastNonEmptyLines = snapshot.lines.length;
      transcriptCollector.merge(snapshot);
    } else if (lastNonEmptyLines > 0) {
      // The panel had lines earlier but is now empty: the completion screen replaced it.
      log('WARN: transcript panel closed mid-run; keeping the lines captured before it closed');
    }
  };
  const onTick = () => captureTranscript();
  await captureTranscript({ force: true });

  const isExpectedQuestion = (t) => expected.some((e) => similarity(t, e.question) >= cfg.thresholds.sameQuestion);
  const isQuestionText = (t) => looksLikeQuestion(t) || isExpectedQuestion(t);

  const gateFn = opts.gateBeforeSpeaking || gateBeforeSpeaking;
  const speakPrelude = async (pi, chunk, raw, { stillStreaming = false } = {}) => {
    const baseCount = Number.isFinite(chat.lastTotal) ? chat.lastTotal : null;
    const gate = await gateFn(page, cfg, {
      text: chunk,
      log,
      allowPartial: (t) => preludeHit(t) >= 0,
      // When the keep-alive bubble may still be on screen (it arrived while an answer was
      // being prepared), treat it as a live message and wait for it to finish instead of
      // mistaking it for a brand-new AI message.
      messageFinished: !stillStreaming,
      baseCount,
    });
    if (gate.reason === 'ai-continued') {
      events.push({ at: stamp(t0), type: 'ai-continued', text: raw || chunk });
      log(`ai-continued; not speaking prelude "${chunk.slice(0, 90)}"`);
      return;
    }
    if (gate.reason === 'timeout') {
      log(`WARN: pre-speak gate timed out for prelude; answering anyway`);
      events.push({ at: stamp(t0), type: 'gate-timeout', text: raw || chunk });
    }
    if (!prelude[pi].repeat) usedPrelude.add(pi);
    lastQ = chunk;
    lastRawQ = raw || chunk;
    const at = stamp(t0);
    const speakStart = Date.now();
    log(`prelude: "${chunk.slice(0, 90)}" -> ${prelude[pi].audio}`);
    try {
      await speak(page, path.resolve(answersDir, prelude[pi].audio));
    } catch (e) {
      events.push({ at: stamp(t0), type: 'speak-error', answerId: prelude[pi].id, error: e.message });
      log(`could not speak prelude ${prelude[pi].audio}: ${e.message}`);
      return;
    }
    preludeLog.push({
      at,
      raw: raw || chunk,
      answerId: prelude[pi].id,
      speakStartedAt: Math.round((speakStart - t0) / 100) / 10,
    });
    lastTurnEnd = Date.now();
  };

  while (Date.now() - t0 < cfg.timing.interviewMaxMs) {
    if (await isDone(page, cfg.selectors.done)) { ended = 'done'; break; }

    let msg = null;
    let fromAckFallback = false;

    // Ack fallback: a previously-ignored acknowledgement with no follow-up within
    // ackFallbackMs is treated as the question (prevents cut-off texts timing out).
    if (pendingAck && Date.now() - pendingAck.at >= ackFallbackMs) {
      fromAckFallback = true;
      msg = { raw: pendingAck.raw, text: pendingAck.chunk };
      pendingAck = null;
    } else if (queued) {
      msg = queued;
      fromAckFallback = !!queued.fromAckFallback;
      queued = null;
    } else {
      const waitTimeout = pendingAck
        ? Math.max(100, ackFallbackMs - (Date.now() - pendingAck.at))
        : cfg.timing.aiMaxWaitMs;
      const r = await waitForAiMessage(page, cfg, chat, waitTimeout, log, onTick,
        (m) => energySampler.noteMessageRead(Date.now()));
      if (r.kind === 'done') { ended = 'done'; break; }
      if (r.kind === 'timeout') continue;
      msg = r;
    }

    // A new (non-fallback) message arrived: the pending ack was genuine, clear it.
    if (!fromAckFallback && pendingAck) pendingAck = null;

    const raw = String(msg.raw || '').trim();
    const chunk = String(msg.text || cleanQuestion(cfg, raw) || '').trim();
    if (!chunk) continue;
    const aiWaitMs = Date.now() - lastTurnEnd;
    if (firstAiAt === null) firstAiAt = stamp(t0);

    // The outro bubble disappears from the DOM once the completion panel appears.
    if (cfg.doneText && (cfg.doneText.test(raw) || cfg.doneText.test(chunk))) {
      await captureTranscript({ force: true });
      ended = 'done';
      lastQ = chunk;
      lastRawQ = raw || chunk;
      events.push({ at: stamp(t0), type: 'outro', text: raw || chunk });
      log(`interview outro detected: "${chunk.slice(0, 90)}"`);
      break;
    }

    // Time warnings are not questions. Never speak over them.
    if (cfg.reminderText && (cfg.reminderText.test(raw) || cfg.reminderText.test(chunk))) {
      lastQ = chunk;
      lastRawQ = raw || chunk;
      events.push({ at: stamp(t0), type: 'reminder', text: raw || chunk });
      log(`reminder detected; not answering: "${chunk.slice(0, 90)}"`);
      continue;
    }

    // ---- small-talk prelude (greeting / "sounds good" / "are you still there?") ----
    const pi = preludeHit(chunk);
    if (pi >= 0 && !fromAckFallback) {
      await speakPrelude(pi, chunk, raw);
      continue;
    }

    // Acknowledgements are finished messages but not questions. Remember it as a candidate
    // fallback question: if no further AI message arrives within ackFallbackMs, answer it.
    if (!isQuestionText(chunk) && !fromAckFallback) {
      pendingAck = { raw, chunk, at: Date.now() };
      events.push({ at: stamp(t0), type: 'ack', text: raw || chunk });
      log(`ignoring acknowledgement (not a question): "${chunk.slice(0, 90)}"`);
      continue;
    }

    // ---- a real job question ----
    const q = chunk;
    const qRaw = raw || q;
    lastQ = q;
    lastRawQ = qRaw;
    const questionCapturedAt = Date.now();
    // The finished-message counter when this question was READ. The gate compares against
    // this (not when the gate starts), so a message that arrives while the persona LLM is
    // still working is detected even though the gate itself only starts later.
    const baseCount = Number.isFinite(chat.lastTotal) ? chat.lastTotal : null;
    const stateBeforeAnswer = snapshotAnswerState(state);

    const sims = expected.map((e) => similarity(q, e.question));
    const best = sims.length ? sims.indexOf(Math.max(...sims)) : -1;
    const matched = best >= 0 && sims[best] >= cfg.thresholds.sameQuestion ? best : -1;
    const qNo = asked.length + 1;
    const askedEntry = {
      index: asked.length,
      text: q,
      raw: qRaw,
      at: stamp(t0),
      matchedExpected: matched,
      similarity: best >= 0 ? Math.round(sims[best] * 100) / 100 : 0,
      fromTranscript: false,
      fromAckFallback: !!fromAckFallback,
    };

    let choice = null;
    let personaResult = null;
    let personaTurnEntry = null;
    let personaFallbackEvent = null;
    let personaCached = false;
    if (persona) {
      const questionAt = Date.now();
      const turnIndex = turns.length;
      const cacheKey = normalize(q).join(' ') || String(q).trim().toLowerCase();
      if (personaAnswers.has(cacheKey)) {
        // A re-gate or a re-read of the same question must never call the model twice.
        personaResult = personaAnswers.get(cacheKey);
        personaCached = true;
        log(`reusing the prepared persona answer for this question (no second model call)`);
      } else {
        try {
          personaResult = await persona.answer({ question: q, turnIndex, questionAt });
        } catch (e) {
          personaResult = { ok: false, error: (e && e.message) || 'persona-error', totalMs: Date.now() - questionAt };
        }
        if (personaResult && personaResult.ok) personaAnswers.set(cacheKey, personaResult);
      }
      if (personaResult && personaResult.ok) {
        const item = {
          id: `persona-${turnIndex + 1}`,
          answer: personaResult.text,
          audio: personaResult.audioFile,
          type: 'main',
        };
        choice = {
          item,
          answerSource: personaResult.source === 'replay' ? 'replay' : 'persona',
          matchScore: 1,
          matchedId: item.id,
          via: 'persona',
        };
      } else {
        const fallback = pickPersonaFallback(script, state);
        if (fallback) {
          choice = {
            item: fallback,
            answerSource: 'persona-fallback',
            matchScore: 0,
            matchedId: fallback.id,
            via: 'generic',
          };
          personaFallbackEvent = {
            at: stamp(t0),
            type: 'persona-fallback',
            question: q,
            fallbackId: fallback.id,
            error: (personaResult && personaResult.error) || 'persona-error',
          };
          log(`persona failed (${(personaResult && personaResult.error) || 'error'}); using scripted fallback "${fallback.id}"`);
        }
      }
      personaTurnEntry = {
        at: askedEntry.at,
        question: q,
        source: choice ? choice.answerSource : 'no-answer',
        fallbackId: choice && choice.answerSource === 'persona-fallback' ? choice.item.id : null,
        llmMs: personaResult && personaResult.llmMs,
        ttsMs: personaResult && personaResult.ttsMs,
        totalMs: personaResult && personaResult.totalMs,
        overSoft: !!(personaResult && personaResult.overSoft),
        overHard: !!(personaResult && personaResult.overHard),
        attempts: personaResult && personaResult.attempts,
        error: personaResult && personaResult.error,
        replay: !!(personaResult && personaResult.replay),
        cached: personaCached,
        speakMs: null,
      };
    } else {
      choice = selectAnswer(q, script, state);
    }
    if (!choice) {
      asked.push(askedEntry);
      events.push({ at: stamp(t0), type: 'no-answer-available', question: q });
      log(persona
        ? 'persona failed and no scripted generic fallback is available; ending'
        : 'no scripted, bank, or generic answer is available for this question; ending');
      ended = 'no-answer';
      break;
    }
    const item = choice.item;
    askedEntry.answerSource = choice.answerSource;
    askedEntry.matchScore = Math.round(choice.matchScore * 100) / 100;
    askedEntry.matchedId = choice.matchedId;

    // Gate immediately before speaking. The answer is fully prepared (the persona LLM has
    // already run), but NOTHING is marked asked/answered yet.
    //
    // If the AI keeps talking while the answer is prepared, classify the new message:
    //   - keep-alive / prelude ("Are you still there?") -> speak the prelude clip, then
    //     re-gate and speak the SAME prepared answer
    //   - reminder or acknowledgement                  -> ignore, re-gate, keep the answer
    //   - the same question restated                    -> ignore, re-gate, keep the answer
    //   - a genuinely new question                      -> discard the stale answer
    // Bounded by MAX_REGATES so a chatty AI cannot keep us here forever.
    let gate = null;
    let discarded = false;
    let regates = 0;
    while (true) {
      gate = await gateFn(page, cfg, {
        text: q,
        log,
        allowPartial: (t) => preludeHit(t) >= 0,
        messageFinished: true,
        baseCount: Number.isFinite(chat.lastTotal) ? chat.lastTotal : baseCount,
      });
      if (gate.reason !== 'ai-continued') break;
      if (discardOnContinue) {
        events.push({ at: stamp(t0), type: 'ai-continued', question: q, negativeControl: true });
        log(`ai-continued; not speaking "${q.slice(0, 90)}", discarding answer (negative control)`);
        discarded = true;
        break;
      }
      if (regates >= MAX_REGATES) {
        events.push({ at: stamp(t0), type: 'ai-continued', question: q, discarded: true, regates });
        log(`ai-continued ${regates + 1} times while preparing the answer; discarding to avoid a loop`);
        discarded = true;
        break;
      }
      regates += 1;
      events.push({ at: stamp(t0), type: 'ai-continued', question: q, regate: regates });
      log(`ai-continued (re-gate ${regates}/${MAX_REGATES}); classifying the new message`);

      const cont = await waitForAiMessage(page, cfg, chat, Math.min(Number(cfg.timing.aiMaxWaitMs) || 15000, 15000), log, onTick,
        (m) => energySampler.noteMessageRead(Date.now()));
      if (cont.kind === 'done') { ended = 'done'; discarded = true; break; }
      if (cont.kind === 'timeout') {
        log('ai-continued but no finished message was readable; re-gating');
        continue;
      }
      const craw = String(cont.raw || '').trim();
      const ctext = String(cont.text || cleanQuestion(cfg, craw) || '').trim();
      if (!ctext) continue;

      if (cfg.doneText && (cfg.doneText.test(craw) || cfg.doneText.test(ctext))) {
        await captureTranscript({ force: true });
        events.push({ at: stamp(t0), type: 'outro', text: craw || ctext });
        log(`interview outro detected: "${ctext.slice(0, 90)}"`);
        ended = 'done';
        discarded = true;
        break;
      }
      if (cfg.reminderText && (cfg.reminderText.test(craw) || cfg.reminderText.test(ctext))) {
        events.push({ at: stamp(t0), type: 'reminder', text: craw || ctext });
        log(`reminder during preparation; keeping the prepared answer: "${ctext.slice(0, 90)}"`);
        continue;
      }
      const cpi = preludeHit(ctext);
      if (cpi >= 0) {
        log('keep-alive during preparation; speaking the prelude, then the prepared answer');
        await speakPrelude(cpi, ctext, craw, { stillStreaming: true });
        continue;
      }
      if (isSameQuestionText(ctext, q)) {
        events.push({ at: stamp(t0), type: 'ai-repeated', question: q, text: craw || ctext });
        log('AI restated the same question; keeping the prepared answer');
        continue;
      }
      if (!isQuestionText(ctext)) {
        events.push({ at: stamp(t0), type: 'ack', text: craw || ctext });
        log(`ignoring acknowledgement during preparation: "${ctext.slice(0, 90)}"`);
        continue;
      }
      // A genuinely new question: the prepared answer is stale. Queue the new question so the
      // main loop answers it next instead of waiting for another message.
      events.push({ at: stamp(t0), type: 'ai-continued-new-question', question: q, newQuestion: ctext });
      log(`ai-continued with a new question; discarding the answer to "${q.slice(0, 90)}"`);
      queued = { raw: craw, text: ctext };
      discarded = true;
      break;
    }
    if (discarded) {
      restoreAnswerState(state, stateBeforeAnswer);
      if (ended === 'done') break;
      continue;
    }
    if (gate.reason === 'timeout') {
      log(`WARN: pre-speak gate timed out; answering anyway`);
      events.push({ at: stamp(t0), type: 'gate-timeout', question: q });
    }
    asked.push(askedEntry);
    if (personaFallbackEvent) events.push(personaFallbackEvent);
    if (personaTurnEntry) personaTurns.push(personaTurnEntry);
    log(`Q${qNo} @${stamp(t0)}s: "${q.slice(0, 90)}" -> ${choice.answerSource} "${item.id}" (${Math.round(choice.matchScore * 100)}%)`);

    const answerFile = path.isAbsolute(item.audio) ? item.audio : path.resolve(opts.answersDir || 'fixtures/answers', item.audio);
    const speakStart = Date.now();
    const captureToSpeakMs = speakStart - questionCapturedAt;
    let durMs = 0;
    try {
      durMs = await speak(page, answerFile);
    } catch (e) {
      events.push({ at: stamp(t0), type: 'speak-error', answerId: item.id, error: e.message });
      log(`could not speak ${item.audio}: ${e.message}`);
      ended = 'no-answer';
      break;
    }
    const speakEnd = Date.now();
    lastTurnEnd = speakEnd;
    if (cfg.selectors.submitAnswer) await page.locator(cfg.selectors.submitAnswer).first().click({ timeout: 3000 }).catch(() => {});
    log(`   answered with "${item.id}" via ${choice.answerSource} (${Math.round(durMs / 1000)}s)`);
    if (persona && personaTurns.length) personaTurns[personaTurns.length - 1].speakMs = durMs;

    state.lastQuestion = q;
    state.lastAnswerId = item.id;
    if (typeOf(item) === 'main') state.answeredMains.add(item.id);

    const turn = {
      index: turns.length,
      question: q,
      questionRaw: qRaw,
      askedAt: askedEntry.at,
      answerId: item.id,
      answerText: item.answer,
      answerSource: choice.answerSource,
      matchScore: Math.round(choice.matchScore * 100) / 100,
      matchedId: choice.matchedId,
      answerDurationMs: durMs,
      transcriptText: '',
      transcriptAt: [],
      aiWaitMs,
      aiAudioDetected: true,
      fromTranscript: false,
      fromAckFallback: !!fromAckFallback,
      gate: { ...gate },
      captureToSpeakMs,
      finalTextRefreshed: !!(gate.finalText && gate.finalText !== q),
      speakStartedAt: Math.round((speakStart - t0) / 100) / 10,
      speakEndedAt: Math.round((speakEnd - t0) / 100) / 10,
      nextQuestionAt: null,
      nextQuestionLatencyMs: null,
      timedOut: false,
    };
    if (persona) {
      turn.personaSource = choice.answerSource;
      turn.personaFallback = choice.answerSource === 'persona-fallback';
      turn.personaCached = personaCached;
      turn.llmMs = personaResult && personaResult.llmMs;
      turn.ttsMs = personaResult && personaResult.ttsMs;
      turn.totalMs = personaResult && personaResult.totalMs;
      turn.overSoft = !!(personaResult && personaResult.overSoft);
      turn.overHard = !!(personaResult && personaResult.overHard);
    }

    // ---- wait for the next question (ignore acknowledgements in between) ----
    let moved = false; let timedOut = false;
    const waitStart = Date.now();
    while (Date.now() - waitStart < cfg.timing.questionTimeoutMs) {
      if (await isDone(page, cfg.selectors.done)) {
        ended = 'done'; moved = true; turn.nextQuestionAt = stamp(t0); break;
      }
      // An acknowledgement seen here (after answering) is also a cut-off-question candidate:
      // if no further AI message follows within ackFallbackMs, make it the next question.
      if (pendingAck && Date.now() - pendingAck.at >= ackFallbackMs) {
        moved = true;
        turn.nextQuestionAt = stamp(t0);
        queued = { raw: pendingAck.raw, text: pendingAck.chunk, fromAckFallback: true };
        pendingAck = null;
        break;
      }
      const remaining = cfg.timing.questionTimeoutMs - (Date.now() - waitStart);
      const ackLeft = pendingAck ? Math.max(100, ackFallbackMs - (Date.now() - pendingAck.at)) : 15000;
      const r = await waitForAiMessage(page, cfg, chat, Math.min(remaining, 15000, ackLeft), log, onTick,
        (m) => energySampler.noteMessageRead(Date.now()));
      if (r.kind === 'done') { ended = 'done'; moved = true; turn.nextQuestionAt = stamp(t0); break; }
      if (r.kind === 'timeout') continue;

      const raw2 = String(r.raw || '').trim();
      const text2 = String(r.text || cleanQuestion(cfg, raw2) || '').trim();
      if (!text2) continue;

      if (cfg.doneText && (cfg.doneText.test(raw2) || cfg.doneText.test(text2))) {
        await captureTranscript({ force: true });
        pendingAck = null;
        events.push({ at: stamp(t0), type: 'outro', text: raw2 || text2 });
        log(`interview outro detected: "${text2.slice(0, 90)}"`);
        ended = 'done'; moved = true; turn.nextQuestionAt = stamp(t0); break;
      }
      if (cfg.reminderText && (cfg.reminderText.test(raw2) || cfg.reminderText.test(text2))) {
        pendingAck = null; // the AI really is talking; the earlier ack was not a cut-off question
        events.push({ at: stamp(t0), type: 'reminder', text: raw2 || text2 });
        log(`reminder detected; not answering: "${text2.slice(0, 90)}"`);
        continue;
      }
      const pi2 = preludeHit(text2);
      if (pi2 >= 0) {
        pendingAck = null;
        await speakPrelude(pi2, text2, raw2);
        continue;
      }
      if (!isQuestionText(text2)) {
        pendingAck = pendingAck || { raw: raw2, chunk: text2, at: Date.now() };
        events.push({ at: stamp(t0), type: 'ack', text: raw2 || text2 });
        log(`ignoring acknowledgement (not a question): "${text2.slice(0, 90)}"`);
        continue;
      }
      pendingAck = null;
      moved = true;
      turn.nextQuestionAt = stamp(t0);
      queued = { raw: raw2, text: text2 };
      break;
    }
    if (!moved && ended !== 'done') {
      timedOut = true;
      turn.nextQuestionAt = stamp(t0);
      await shots(`timeout-q${asked.length}`);
      events.push({ at: stamp(t0), type: 'timeout', question: q });
    }
    turn.timedOut = timedOut;
    turn.nextQuestionLatencyMs = moved ? Date.now() - speakEnd : null;
    turns.push(turn);
    await captureTranscript({ force: true });
    if (timedOut) { ended = 'timeout'; break; }
    if (ended === 'done') break;
  }
  if (ended === 'unknown') ended = 'max-time';
  await sleep(cfg.timing.transcriptSettleMs);
  await openTranscript(page, cfg, log, { quiet: true }); // make sure the panel is open for the final read
  // Merge one last snapshot, then use the collector. If the completion screen already replaced
  // the panel this read is empty, but the incremental captures from during the run survive.
  let finalRead = await readTranscript(page, cfg);
  if (!finalRead.lines.length) {
    await sleep(1500);
    finalRead = await readTranscript(page, cfg);
  }
  transcriptCollector.merge(finalRead);
  const transcript = transcriptCollector.snapshot();
  // The outro bubble is removed the instant the completion panel appears. Recover it from the
  // transcript so it is still logged as an event (and never answered).
  if (ended === 'done' && !events.some((e) => e.type === 'outro')) {
    const lastAi = transcript.lines.filter((l) => !l.candidate).slice(-1)[0];
    if (lastAi && cfg.doneText && cfg.doneText.test(lastAi.text)) {
      events.push({ at: stamp(t0), type: 'outro', text: lastAi.text });
      lastQ = cleanQuestion(cfg, lastAi.text);
      lastRawQ = lastAi.text;
      log(`interview outro recovered from transcript: "${lastAi.text.slice(0, 90)}"`);
    }
  }
  assignTranscript(turns, transcript.lines, firstAiAt);
  const transcriptSource = transcript.lines.some((l) => l.candidate) ? 'ui' : 'none';

  // Stop the background inbound-energy sampler and report what it heard during AI message bubbles.
  energySampler.stop();
  const energyReport = energySampler.snapshot();
  const inboundEnergy = {
    probeAvailable: energyReport.probeAvailable,
    changed: energyReport.changed,
    messages: energyReport.messages,
    heard: energyReport.heard,
    samples: energyReport.samples,
  };
  if (energyReport.flat) {
    const detail = energyReport.probeAvailable
      ? 'window.__nova.inboundEnergy() was available but never rose during any AI message bubble'
      : 'window.__nova.inboundEnergy() was unavailable during the whole run';
    log(`WARN: ${detail} (${energyReport.heard} of ${energyReport.messages} AI messages heard)`);
    events.push({ at: stamp(t0), type: 'audio-probe-flat', text: detail });
  }

  log(`finished: ${ended} after ${stamp(t0)}s, ${turns.length} answer(s), transcript source ${transcriptSource}`);
  const result = {
    ended,
    durationSec: stamp(t0),
    asked,
    turns,
    events,
    fullTranscript: transcript.lines,
    prelude: preludeLog,
    transcriptSource,
    speakerLabels: transcript.speakerLabels,
    inboundEnergy,
  };
  if (persona) {
    result.personaTurns = personaTurns;
    result.persona = typeof persona.meta === 'function' ? persona.meta() : null;
  }
  return result;
}

module.exports = { runInterviewBot, getTranscript, selectAnswer, readTranscript, keywordHit, pickPersonaFallback, checkAnswerHashes };