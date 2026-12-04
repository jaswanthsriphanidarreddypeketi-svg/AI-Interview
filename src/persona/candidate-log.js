// candidate-log.json: per-turn persona latency and fallback decisions.
// This is an internal tuning artifact. It contains the persona id, never the persona name,
// and never the invite URL or token.
const fs = require('fs');
const path = require('path');

const round1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);

function percentile(values, p) {
  const a = values.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.max(0, Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1))];
}

function stats(values) {
  const list = values.filter(Number.isFinite);
  if (!list.length) return { count: 0, p50: null, p95: null, max: null };
  return {
    count: list.length,
    p50: round1(percentile(list, 50)),
    p95: round1(percentile(list, 95)),
    max: round1(Math.max(...list)),
  };
}

function summarize(turns) {
  const list = Array.isArray(turns) ? turns : [];
  return {
    turns: list.length,
    llm: stats(list.map((t) => t.llmMs)),
    tts: stats(list.map((t) => t.ttsMs)),
    total: stats(list.map((t) => t.totalMs)),
    speak: stats(list.map((t) => t.speakMs)),
    overSoft: list.filter((t) => t.overSoft).length,
    overHard: list.filter((t) => t.overHard).length,
    fallbacks: list.filter((t) => t.source === 'persona-fallback').length,
    noAnswer: list.filter((t) => t.source === 'no-answer').length,
    replay: list.filter((t) => t.replay).length,
  };
}

function writeCandidateLog(file, {
  run = {}, personaId = '', model = '', softMs = null, hardMs = null,
  replay = false, origin = '', startedAt = null,
} = {}) {
  const turns = (Array.isArray(run.personaTurns) ? run.personaTurns : []).map((t, i) => ({
    i,
    at: round1(t.at),
    question: String(t.question || ''),
    source: t.source || t.answerSource || 'unknown',
    fallbackId: t.fallbackId || null,
    llmMs: round1(t.llmMs),
    ttsMs: round1(t.ttsMs),
    totalMs: round1(t.totalMs),
    speakMs: round1(t.speakMs),
    overSoft: !!t.overSoft,
    overHard: !!t.overHard,
    attempts: Number.isFinite(t.attempts) ? t.attempts : null,
    error: t.error || null,
    replay: !!t.replay,
  }));

  const data = {
    schema: 1,
    run: {
      startedAt: startedAt || new Date().toISOString(),
      ended: run.ended || 'unknown',
      durationSec: run.durationSec || null,
      origin: origin || '',
      personaId,
      model,
      softMs,
      hardMs,
      replay: !!replay,
    },
    summary: summarize(turns),
    turns,
  };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return file;
}

module.exports = { writeCandidateLog, summarize, stats };
