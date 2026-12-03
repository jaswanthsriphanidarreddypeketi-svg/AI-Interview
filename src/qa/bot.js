// The candidate bot: reads the question, waits for the AI to stop talking, speaks a scripted answer,
// repeats until the interview ends. Everything it saw/said is returned as a log for verify.js.
const fs = require('fs');
const path = require('path');
const { speak } = require('../voice');
const { similarity, containment, normalize, answerHash } = require('./text');
const { sleep } = require('../monitor');
const BASE_CFG = require('../config/interview.config');
const fs = require('fs');
const path = require('path');

const stamp = (t0) => Math.round((Date.now() - t0) / 100) / 10;
const typeOf = (item) => (String((item && item.type) || 'main').toLowerCase() === 'followup' ? 'followup' : 'main');
const REASK_TEXT = /circle back|let me ask (more )?directly|refocus|once more|repeat (that|the question)/i;

/**
 * Returns true if the AI audio is quiet (energy below threshold for at least silenceMs).
 * Returns a promise that resolves to boolean.
 */
async function isAiAudioQuiet(page, cfg) {
  const energyRate = Number.isFinite(cfg.aiEnergyRate) ? cfg.aiEnergyRate : 0.0005;
  const silenceMs = Number.isFinite(cfg.aiSilenceMs) ? cfg.aiSilenceMs : 3000;
  const energyProbe = await page.evaluate(() => {
    try {
      return window.__nova && typeof window.__nova.inboundEnergy === 'function';
    } catch (e) {
      return false;
    }
  });

  // If probe not available, we'll require 4000ms of no text growth (handled in caller)
  if (!energyProbe) {
    return { quiet: true, reason: 'probe not available' };
  }

  let quietSince = null;
  let lastEnergy = 0;
  let lastCheck = 0;

  while (Date.now() - start < 5000) { // max wait 5s
    const { e, ts } = await page.evaluate(() => {
      try {
        const rep = await window.__nova.inboundEnergy();
        return { e: rep.totalAudioEnergy || 0, ts: Date.now() };
      } catch (err) {
        return { e: 0, ts: Date.now() };
      }
    });

    if (e > energyRate) {
      quietSince = null; // reset if energy spikes
    } else {
      if (quietSince === null) {
        quietSince = Date.now();
        lastEnergy = e;
        lastCheck = ts;
      } else if (Date.now() - lastCheck >= 100) { // check every 100ms
        if (Date.now() - lastCheck >= silenceMs) {
          return { quiet: true, reason: 'continuous quiet' };
        }
      }
    }
    await sleep(100);
  }
  return { quiet: false, reason: 'timeout' };
}

/**
 * Returns true if the AI speaking indicator is not visible (or null if not set).
 */
async function isAiSpeakingVisible(page, cfg) {
  const sel = cfg.selectors.aiSpeaking;
  if (!sel) return false;
  try {
    const visible = await page.locator(sel).first().isVisible();
    return visible;
  } catch (e) {
    return false;
  }
}

const stamp = (t0) => Math.round((Date.now() - t0) / 100) / 10;
const typeOf = (item) => (String((item && item.type) || 'main').toLowerCase() === 'followup' ? 'followup' : 'main');
const REASK_TEXT = /circle back|let me ask (more )?directly|refocus|once more|repeat (that|the question)/i;

/** The in-page capture (src/qa/chat-capture.js) sees the bubble while it streams; prefer it. */
async function readChat(page) {
  return page.evaluate(() => (window.__qaChat ? window.__qaChat.snapshot() : null)).catch(() => null);
}

function cleanQuestion(cfg, raw) {
  const cleaned = cfg.cleanQuestion ? cfg.cleanQuestion(raw) : raw;
  const trimmed = String(cleaned || raw || '').trim();
  const endsSentence = /[.?!]$/.test(trimmed);
  return { text: trimmed, endsSentence };
}

/**
 * Every generated answer audio must carry <audio>.txthash containing the SHA-256 of the
 * answer text it was generated from. Returns { errors, warnings }; callers abort on errors
 * (a stale sidecar means "npm run answers" must be rerun) and log warnings for missing ones.
 */
function checkAnswerHashes(script, answersDir) {
  const errors = [];
  const warnings = [];
  const groups = [script && script.prelude, script && script.items, script && script.bank];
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

/** Returns the current live bubble as both raw (uncleaned) and cleaned question text. */
async function readQuestion(page, cfg) {
  const snap = await readChat(page);
  if (snap) {
    const raw = String(snap.cur || '').trim().replace(/\s+/g, ' ');
    return { raw, text: raw ? cleanQuestion(cfg, raw) : '', snap };
  }
  // Fallback for pages without the capture script: newest NON-EMPTY bubble.
  const loc = page.locator(cfg.selectors.question);
  const count = await loc.count().catch(() => 0);
  for (let k = 0; k < Math.min(5, count); k += 1) {
    const t = await loc.nth(count - 1 - k).innerText({ timeout: 700 }).catch(() => '');
    const raw = t.trim().replace(/\s+/g, ' ');
    if (raw) return { raw, text: cleanQuestion(cfg, raw), snap: null };
  }
  return { raw: '', text: '', snap: null };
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

async function openTranscript(page, cfg, log) {
  let count = await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0);
  if (count) return { opened: false, count };
  const button = page.locator(cfg.selectors.transcriptButton).first();
  const visible = await button.isVisible().catch(() => false);
  const viewport = page.viewportSize ? page.viewportSize() : null;
  if (!visible) {
    log(`WARN: transcript button is not visible at ${viewport ? `${viewport.width}x${viewport.height}` : 'the current viewport'}; transcript capture may be unavailable`);
    return { opened: false, count };
  }
  await button.click({ timeout: 3000 }).catch((e) => log(`WARN: could not open the transcript: ${e.message}`));
  await sleep(500);
  count = await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0);
  if (!count) log('WARN: transcript panel opened, but transcriptLine matched nothing');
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

/** The site streams text word by word; a message is only complete once it ends in "?". */
const isCompleteQuestion = (t) => /\?\s*$/.test(String(t || ''));

/**
 * Capture one AI turn. The bubble is removed when Neha finishes speaking, so removal
 * (with a new stream seq) is the primary end signal. "Ends with ? and no growth" is
 * only a fallback, and it now requires cfg.timing.aiSilenceMs of no growth.
 */
async function captureTurn(page, cfg, accept, log, startSnap) {
  const start = Date.now();
  const silenceMs = Number.isFinite(cfg.timing.aiSilenceMs) ? cfg.timing.aiSilenceMs : 3000;
  let startSeq = startSnap && Number.isFinite(startSnap.seq) ? startSnap.seq : null;
  let lastText = startSnap ? String(startSnap.cur || '') : '';
  let lastRaw = lastText;
  let changedAt = Date.now();
  while (Date.now() - start < cfg.timing.aiMaxWaitMs) {
    const snap = await readChat(page);
    if (!snap) {
      const q = await readQuestion(page, cfg);
      if (q.text) return { raw: q.raw, text: q.text };
      await sleep(200);
      continue;
    }
    if (startSeq === null) startSeq = snap.seq;
    const t = String(snap.cur || '');
    if (t !== lastText) { lastText = t; lastRaw = t; changedAt = Date.now(); }
    if (!t) {
      const last = snap.streams[snap.streams.length - 1];
      if (last && snap.seq > startSeq) return { raw: last, text: cleanQuestion(cfg, last) };
      if (Date.now() - start >= silenceMs) return { raw: lastRaw, text: lastRaw ? cleanQuestion(cfg, lastRaw) : '' };
    } else if (accept(t) && Date.now() - changedAt >= silenceMs) {
      return { raw: lastRaw || t, text: cleanQuestion(cfg, t) };
    }
    await sleep(150);
  }
  log(`WARN: AI turn not detected as finished within ${Math.round(cfg.timing.aiMaxWaitMs / 1000)}s`);
  return { raw: lastRaw, text: lastRaw ? cleanQuestion(cfg, lastRaw) : '' };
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
      const next = candidates[cursor];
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
  const answersDir = opts.answersDir || 'fixtures/answers';
  const hashCheck = checkAnswerHashes(script, answersDir);
  if (hashCheck.warnings.length) {
    for (const w of hashCheck.warnings) log(`WARN: ${w}`);
  }
  if (hashCheck.errors.length) {
    throw new Error(`Refusing to start: answer audio is stale or missing its .txthash file. Run "npm run answers" first.\n- ${hashCheck.errors.join('\n- ')}`);
  }
  const t0 = Date.now();
  const asked = []; const turns = []; const events = []; const preludeLog = [];
  const expected = Array.isArray(script.items) ? script.items : [];
  const state = ensureState({ thresholds: cfg.thresholds });
  let lastQ = ''; let lastRawQ = ''; let ended = 'unknown';
  let lastSeen = Date.now();
  let lastSeq = -1;
  let queued = null;
  let firstAiAt = null;
  let warnedNoBubble = false;

  const prelude = Array.isArray(script.prelude) ? script.prelude : [];
  const usedPrelude = new Set();

  // First unused prelude line that matches (fuzzy, or a prefix such as "Are you still there? Take your time...").
  const preludeHit = (q) => {
    for (let i = 0; i < prelude.length; i += 1) {
      if (usedPrelude.has(i)) continue;
      const p = prelude[i];
      if (similarity(q, p.question) >= cfg.thresholds.sameQuestion
        || q.toLowerCase().startsWith(p.question.replace(/\?\s*$/, '').toLowerCase())) return i;
    }
    return -1;
  };

  const opened = await openTranscript(page, cfg, log);
  const transcriptAvailable = opened.count > 0;
  if (!transcriptAvailable) log('WARN: no transcript lines are available; transcriptSource will be "none"');
  const questionNodes = await page.locator(cfg.selectors.question).count().catch(() => 0);
  if (!questionNodes) log(`WARN: question selector "${cfg.selectors.question}" matched nothing; relying on live/transcript capture`);

  while (Date.now() - t0 < cfg.timing.interviewMaxMs) {
    if (await isDone(page, cfg.selectors.done)) { ended = 'done'; break; }

    let seen = null;
    let chunk = '';
    let raw = '';
    let settled = null;
    let fromTranscript = false;
    let isQueued = false;

    if (queued) {
      isQueued = true;
      chunk = queued.text;
      raw = queued.raw;
      settled = { raw, text: chunk };
      queued = null;
    } else {
      seen = await readQuestion(page, cfg);
      chunk = seen.text;
      raw = seen.raw;
      if (seen.snap) {
        lastSeq = seen.snap.seq;
        if (!chunk) {
          const lastStream = seen.snap.streams[seen.snap.streams.length - 1];
          if (lastStream && lastStream !== lastRawQ && cleanQuestion(cfg, lastStream) !== lastQ) {
            chunk = cleanQuestion(cfg, lastStream);
            raw = lastStream;
            settled = { raw, text: chunk };
          }
        }
      }
    }

    if (!chunk || (!isQueued && chunk === lastQ)) {
      if (chunk && chunk !== lastQ) lastSeen = Date.now();
      if (!chunk && Date.now() - lastSeen > 15000) {
        log(`waiting for a question (page text: "${(raw || '').slice(0, 80)}")`);
        lastSeen = Date.now();
      }
      await sleep(250);
      continue;
    }
    if (chunk !== lastQ) lastSeen = Date.now();

    // Opening the panel must not hide the live bubble. If it does, use the transcript AI line
    // for the question text and mark the entry so the report can show it may be truncated.
    if (transcriptAvailable && !isQueued) {
      const bubbleCount = await page.locator(cfg.selectors.question).count().catch(() => 0);
      if (!bubbleCount) {
        const tr = await readTranscript(page, cfg);
        const aiLine = tr.lines.filter((l) => !l.candidate).slice(-1)[0];
        if (aiLine && aiLine.text) {
          chunk = cleanQuestion(cfg, aiLine.text);
          raw = aiLine.text;
          settled = { raw, text: chunk };
          fromTranscript = true;
          if (!warnedNoBubble) {
            log('WARN: live question bubble is not present after opening the transcript; using transcript AI text (it may be truncated)');
            warnedNoBubble = true;
          }
        }
      }
    }

    if (firstAiAt === null) firstAiAt = stamp(t0);

    // The outro bubble disappears from the DOM, so match the text we captured.
    if (cfg.doneText && (cfg.doneText.test(raw) || cfg.doneText.test(chunk))) {
      ended = 'done';
      lastQ = chunk;
      lastRawQ = raw || chunk;
      events.push({ at: stamp(t0), type: 'outro', text: raw || chunk });
      log(`interview outro detected: "${chunk.slice(0, 90)}"`);
      break;
    }

    // Time warnings are not questions. Never speak over them; remember the text so it is not re-detected.
    if (cfg.reminderText && (cfg.reminderText.test(raw) || cfg.reminderText.test(chunk))) {
      lastQ = chunk;
      lastRawQ = raw || chunk;
      events.push({ at: stamp(t0), type: 'reminder', text: raw || chunk });
      log(`reminder detected; not answering: "${chunk.slice(0, 90)}"`);
      continue;
    }

    // ---- small-talk prelude (greeting / "sounds good" / "are you still there?") ----
    const pi = preludeHit(chunk);
    if (pi >= 0) {
      usedPrelude.add(pi);
      lastQ = chunk;
      lastRawQ = raw || chunk;
      const at = stamp(t0);
      const speakStart = Date.now();
      log(`prelude: "${chunk.slice(0, 90)}" -> ${prelude[pi].audio}`);
      await speak(page, path.resolve(answersDir, prelude[pi].audio));
      preludeLog.push({
        at,
        raw: raw || chunk,
        answerId: prelude[pi].id,
        speakStartedAt: Math.round((speakStart - t0) / 100) / 10,
      });
      continue;
    }

    // ---- a new job question is on screen ----
    const capStart = Date.now();
    if (!settled) settled = await captureTurn(page, cfg,
      (q) => isCompleteQuestion(q) || expected.some((e) => similarity(q, e.question) >= cfg.thresholds.questionMatch),
      log, seen ? seen.snap : null);
    const q = settled.text || chunk;
    const qRaw = settled.raw || raw || q;
    if (!q || (!isQueued && q === lastQ)) { await sleep(250); continue; }
    const capMs = Date.now() - capStart;
    lastQ = q;
    lastRawQ = qRaw;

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
      fromTranscript,
    };

    const choice = selectAnswer(q, script, state);
    if (!choice) {
      asked.push(askedEntry);
      events.push({ at: stamp(t0), type: 'no-answer-available', question: q });
      log('no scripted, bank, or generic answer is available for this question; ending');
      ended = 'no-answer';
      break;
    }
    const item = choice.item;
    askedEntry.answerSource = choice.answerSource;
    askedEntry.matchScore = Math.round(choice.matchScore * 100) / 100;
    askedEntry.matchedId = choice.matchedId;
    asked.push(askedEntry);
    log(`Q${qNo} @${stamp(t0)}s: "${q.slice(0, 90)}" -> ${choice.answerSource} "${item.id}" (${Math.round(choice.matchScore * 100)}%)${fromTranscript ? ' [from transcript]' : ''}`);

    const answerFile = path.resolve(opts.answersDir || 'fixtures/answers', item.audio);
    const speakStart = Date.now();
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
    if (cfg.selectors.submitAnswer) await page.locator(cfg.selectors.submitAnswer).first().click({ timeout: 3000 }).catch(() => {});
    log(`   answered with "${item.id}" via ${choice.answerSource} (${Math.round(durMs / 1000)}s)`);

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
      aiWaitMs: capMs,
      aiAudioDetected: !!settled,
      fromTranscript,
      speakStartedAt: Math.round((speakStart - t0) / 100) / 10,
      speakEndedAt: Math.round((speakEnd - t0) / 100) / 10,
      nextQuestionAt: null,
      nextQuestionLatencyMs: null,
      timedOut: false,
    };

    // ---- wait for the interview to move on ----
    let moved = false; let timedOut = false;
    const waitStart = Date.now();
    while (Date.now() - waitStart < cfg.timing.questionTimeoutMs) {
      if (await isDone(page, cfg.selectors.done)) {
        ended = 'done'; moved = true; turn.nextQuestionAt = stamp(t0); break;
      }
      const next = await readQuestion(page, cfg);
      const snap = next.snap;
      if (snap && snap.seq > lastSeq) {
        lastSeq = snap.seq;
        if (next.text) {
          moved = true;
          turn.nextQuestionAt = stamp(t0);
          queued = { raw: next.raw, text: next.text };
          break;
        }
        const lastStream = snap.streams[snap.streams.length - 1];
        if (lastStream && lastStream !== lastRawQ && cleanQuestion(cfg, lastStream) !== lastQ) {
          moved = true;
          turn.nextQuestionAt = stamp(t0);
          queued = { raw: lastStream, text: cleanQuestion(cfg, lastStream) };
          break;
        }
      }
      if (next.text && next.text !== lastQ) {
        moved = true;
        turn.nextQuestionAt = stamp(t0);
        queued = { raw: next.raw, text: next.text };
        break;
      }
      await sleep(250);
    }
    if (!moved) {
      timedOut = true;
      turn.nextQuestionAt = stamp(t0);
      await shots(`timeout-q${asked.length}`);
      events.push({ at: stamp(t0), type: 'timeout', question: q });
    }
    turn.timedOut = timedOut;
    turn.nextQuestionLatencyMs = moved ? Date.now() - speakEnd : null;
    turns.push(turn);
    if (timedOut) { ended = 'timeout'; break; }
    if (ended === 'done') break;
  }
  if (ended === 'unknown') ended = 'max-time';
  await sleep(cfg.timing.transcriptSettleMs);
  const transcript = await readTranscript(page, cfg);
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
  log(`finished: ${ended} after ${stamp(t0)}s, ${turns.length} answer(s), transcript source ${transcriptSource}`);
  return {
    ended,
    durationSec: stamp(t0),
    asked,
    turns,
    events,
    fullTranscript: transcript.lines,
    prelude: preludeLog,
    transcriptSource,
    speakerLabels: transcript.speakerLabels,
  };
}

module.exports = { runInterviewBot, getTranscript, selectAnswer, readTranscript, keywordHit };
