// Build conversation.json (contract schema 1) from a bot run. The evaluator sees only this file.
// Timestamps come from the platform transcript when candidate lines exist, otherwise from the
// bot's own run-relative clock. The two clocks are never mixed.
const fs = require('fs');
const path = require('path');
const { wer, similarity } = require('../qa/text');
const { validateConversation } = require('./contract');

const round2 = (x) => Math.round(x * 100) / 100;
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;

function isQuestionLike(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\?\s*$/.test(s)) return true;
  return /^(how|what|why|when|where|who|which|can|could|would|should|do|does|did|are|is|was|were|have|has|had|tell me|describe|walk me|share|explain|give me|let'?s talk)\b/i.test(s);
}

function preludeHit(text, script) {
  const prelude = Array.isArray(script && script.prelude) ? script.prelude : [];
  return prelude.some((p) => {
    const q = String(p.question || '');
    return similarity(text, q) >= 0.6
      || String(text || '').toLowerCase().startsWith(q.replace(/\?\s*$/, '').toLowerCase());
  });
}

function matchesExpected(text, script, cfg) {
  const expected = Array.isArray(script && script.items) ? script.items : [];
  const same = (cfg && cfg.thresholds && cfg.thresholds.sameQuestion) || 0.6;
  return expected.some((e) => similarity(text, e.question) >= same);
}

/** "Wonderful. Let's dive in. What is your notice period?" -> ack + question. */
function splitAck(raw, cleaned) {
  const r = String(raw || '').trim();
  const q = String(cleaned || '').trim();
  if (!r || !q || r === q) return {};
  if (r.toLowerCase().endsWith(q.toLowerCase())) {
    const ack = r.slice(0, r.length - q.length).trim().replace(/[\s,;:\-—–]+$/u, '');
    if (ack) return { ackText: ack, questionText: q };
  }
  return {};
}

function classifyInterviewer(raw, cleaned, script, cfg) {
  if (cfg && cfg.doneText && (cfg.doneText.test(raw) || cfg.doneText.test(cleaned))) return 'outro';
  if (cfg && cfg.reminderText && (cfg.reminderText.test(raw) || cfg.reminderText.test(cleaned))) return 'reminder';
  if (preludeHit(cleaned, script)) return 'greeting';
  if (isQuestionLike(cleaned) || matchesExpected(cleaned, script, cfg)) return 'question';
  return 'ack';
}

function interviewerItem(raw, cleaned, t, order, script, cfg) {
  const kind = classifyInterviewer(raw, cleaned, script, cfg);
  const item = { speaker: 'interviewer', kind, text: raw, t, order };
  if (kind === 'question') {
    const parts = splitAck(raw, cleaned);
    if (parts.ackText) item.ackText = parts.ackText;
    if (parts.questionText) item.questionText = parts.questionText;
  }
  return item;
}

function findTurn(run, line) {
  const turns = Array.isArray(run && run.turns) ? run.turns : [];
  if (Number.isFinite(line.at)) {
    const byAt = turns.find((t) => Array.isArray(t.transcriptAt)
      && t.transcriptAt.includes(line.at)
      && nonEmpty(t.transcriptText));
    if (byAt) return byAt;
  }
  const text = String(line.text || '').trim();
  return turns.find((t) => String(t.transcriptText || '').trim() === text) || null;
}

function fromTranscript({ run, script, cfg }) {
  const lines = Array.isArray(run.fullTranscript) ? run.fullTranscript : [];
  const items = [];
  let lastT = 0;
  lines.forEach((line, order) => {
    const text = String(line.text || '').trim();
    if (!text) return;
    const t = Number.isFinite(line.at) ? Math.max(lastT, line.at) : lastT;
    lastT = t;
    if (line.candidate) {
      const turn = findTurn(run, line);
      const item = {
        speaker: 'candidate',
        kind: 'answer',
        text,
        t,
        order,
        textSource: 'heard',
      };
      if (turn && nonEmpty(turn.answerText)) item.wer = round2(wer(turn.answerText, text));
      items.push(item);
      return;
    }
    const cleaned = cfg && cfg.cleanQuestion ? cfg.cleanQuestion(text) : text;
    items.push(interviewerItem(text, cleaned, t, order, script, cfg));
  });
  return items;
}

function fromRun({ run, script, cfg }) {
  const items = [];
  let order = 0;
  (run.prelude || []).forEach((p) => {
    const raw = String(p.raw || p.text || '').trim();
    if (!raw) return;
    const t = Number.isFinite(p.at) ? p.at : 0;
    items.push({ speaker: 'interviewer', kind: 'greeting', text: raw, t, order: order++ });
  });
  (run.asked || []).forEach((a) => {
    const raw = String(a.raw || a.text || '').trim();
    if (!raw) return;
    const cleaned = String(a.text || (cfg && cfg.cleanQuestion ? cfg.cleanQuestion(raw) : raw)).trim();
    const t = Number.isFinite(a.at) ? a.at : 0;
    items.push(interviewerItem(raw, cleaned, t, order++, script, cfg));
  });
  (run.events || []).forEach((e) => {
    const kind = e.type === 'ack' ? 'ack' : e.type === 'reminder' ? 'reminder' : e.type === 'outro' ? 'outro' : null;
    const text = String(e.text || '').trim();
    if (!kind || !text) return;
    const t = Number.isFinite(e.at) ? e.at : 0;
    items.push({ speaker: 'interviewer', kind, text, t, order: order++ });
  });
  (run.turns || []).forEach((turn) => {
    const heard = String(turn.transcriptText || '').trim();
    const text = heard || String(turn.answerText || '').trim();
    if (!text) return;
    const t = Number.isFinite(turn.speakStartedAt) ? turn.speakStartedAt : 0;
    const item = {
      speaker: 'candidate',
      kind: 'answer',
      text,
      t,
      order: order++,
      textSource: heard ? 'heard' : 'intended',
    };
    if (heard && nonEmpty(turn.answerText)) item.wer = round2(wer(turn.answerText, heard));
    items.push(item);
  });
  return items;
}

function buildConversation({ run, script, cfg } = {}) {
  const lines = Array.isArray(run && run.fullTranscript) ? run.fullTranscript : [];
  const hasHeardCandidate = lines.some((l) => l && l.candidate && nonEmpty(l.text));
  const items = hasHeardCandidate
    ? fromTranscript({ run, script, cfg })
    : fromRun({ run: run || {}, script: script || {}, cfg: cfg || {} });

  items.sort((a, b) => (a.t - b.t) || (a.order - b.order));
  let lastT = 0;
  const turns = items.map((item, i) => {
    const t = Math.max(lastT, Number.isFinite(item.t) ? item.t : lastT);
    lastT = t;
    const { order, ...rest } = item;
    return { i, ...rest, t };
  });

  const conversation = { schema: 1, turns };
  const check = validateConversation(conversation);
  if (!check.ok) {
    throw new Error(`conversation.json failed the contract: ${check.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`);
  }
  return conversation;
}

function writeConversation(file, conversation) {
  const check = validateConversation(conversation);
  if (!check.ok) throw new Error(`refusing to write an invalid conversation: ${check.errors.map((e) => e.code).join(', ')}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(conversation, null, 2)}\n`);
  return file;
}

module.exports = { buildConversation, writeConversation, splitAck, classifyInterviewer, preludeHit };
