// LLM persona agent: builds the prompt, calls OpenRouter, synthesizes speech, and enforces the
// two-setting latency budget. It never speaks filler audio; if the budget is exceeded the caller
// uses the scripted generic fallback (or ends with no-answer).
const path = require('path');
const { loadPersona } = require('./data');
const { buildMessages } = require('./prompt');
const { chat, OpenRouterError } = require('./openrouter');
const { loadCache, saveCache, makeKey, getEntry, setEntry } = require('./cache');
const ttsDefault = require('./tts');

const DEFAULT_MODEL = 'particle-ai/particle-1:free';
const DEFAULT_SOFT_MS = 6000;
const DEFAULT_HARD_MS = 9000;
const DEFAULT_TTS_RESERVE_MS = 2500;
const DEFAULT_LLM_TIMEOUT_MS = 8000;
const DEFAULT_RETRY_MIN_MS = 1200;

function numberOption(value, envValue, fallback) {
  const raw = value !== undefined ? value : envValue;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function boolOption(value, envValue) {
  if (value !== undefined) return !!value;
  const raw = String(envValue == null ? '' : envValue).toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function stampId(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Create a persona agent.
 *
 * Required: a persona object or personaId/file. Live mode also needs a key:
 * PERSONA_OPENROUTER_API_KEY (or CANDIDATE_OPENROUTER_API_KEY / OPENROUTER_API_KEY).
 * Budget: PERSONA_THINK_SOFT_MS (default 6000) and PERSONA_THINK_HARD_MS (default 9000).
 * Replay: PERSONA_REPLAY=1 reads the cache and never calls the network.
 */
const PERSONA_KEY_ENVS = ['PERSONA_OPENROUTER_API_KEY', 'CANDIDATE_OPENROUTER_API_KEY', 'OPENROUTER_API_KEY'];

/** Return the candidate/persona key, preferring the persona-specific variable. */
function personaApiKey(env = process.env) {
  for (const name of PERSONA_KEY_ENVS) {
    const value = env[name];
    if (value) return value;
  }
  return '';
}

function createPersonaAgent(options = {}) {
  const persona = options.persona || loadPersona(options.personaId || process.env.PERSONA_ID || 'riley-chen');
  const model = options.model || process.env.PERSONA_MODEL || DEFAULT_MODEL;
  const apiKey = options.apiKey !== undefined ? options.apiKey : personaApiKey();
  const baseUrl = options.baseUrl || process.env.PERSONA_OPENROUTER_BASE_URL || undefined;
  const softMs = numberOption(options.softMs, process.env.PERSONA_THINK_SOFT_MS, DEFAULT_SOFT_MS);
  const hardMs = numberOption(options.hardMs, process.env.PERSONA_THINK_HARD_MS, DEFAULT_HARD_MS);
  const replay = boolOption(options.replay, process.env.PERSONA_REPLAY);
  const ttsReserveMs = numberOption(options.ttsReserveMs, process.env.PERSONA_TTS_RESERVE_MS, DEFAULT_TTS_RESERVE_MS);
  const llmTimeoutMs = numberOption(options.llmTimeoutMs, process.env.PERSONA_LLM_TIMEOUT_MS, DEFAULT_LLM_TIMEOUT_MS);
  const retryMinMs = numberOption(options.retryMinMs, process.env.PERSONA_RETRY_MIN_MS, DEFAULT_RETRY_MIN_MS);
  const maxAttempts = Math.max(1, Math.min(2, Number(options.maxAttempts) || 2));
  const log = options.log || ((m) => console.log(`[persona] ${m}`));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const tts = options.tts || ttsDefault;
  const synth = typeof tts.synthesizeCached === 'function' ? tts.synthesizeCached : tts.synthesize;
  const voice = (persona.voice && persona.voice.voice) || ttsDefault.VOICE;
  const rate = (persona.voice && persona.voice.rate) || ttsDefault.RATE;

  const runId = options.runId || stampId();
  const cacheFile = options.cacheFile || path.join(process.cwd(), 'reports', 'persona-cache', `${persona.id}.json`);
  const ttsCacheDir = options.ttsCacheDir === null ? null
    : (options.ttsCacheDir || path.join(process.cwd(), 'reports', 'persona-tts'));
  const outDir = options.outDir || path.join(process.cwd(), 'reports', 'persona-audio', runId);
  // Always load the cache: live runs append to it, replay reads from it.
  const cache = loadCache(cacheFile);

  if (hardMs <= softMs) log(`WARN: PERSONA_THINK_HARD_MS (${hardMs}) is not greater than soft (${softMs})`);

  function meta() {
    return {
      id: persona.id,
      model,
      softMs,
      hardMs,
      replay,
      voice: { engine: 'edge-tts', voice, rate },
      ttsCache: !!ttsCacheDir,
    };
  }

  /**
   * Generate one answer. Never throws for expected failures; returns { ok:false, code, ... } so the
   * bot can apply the scripted generic fallback.
   */
  async function answer({ question, turnIndex = 0, questionAt } = {}) {
    const startedAt = Number.isFinite(questionAt) ? questionAt : Date.now();
    const elapsed = () => Date.now() - startedAt;
    const remaining = () => hardMs - elapsed();
    let attempts = 0;
    let llmMs = 0;
    let ttsMs = 0;
    let text = '';
    let source = 'llm';
    let error = null;

    const fail = (code, extra = {}) => {
      const totalMs = elapsed();
      return {
        ok: false,
        code,
        error: code,
        text: extra.text || '',
        llmMs: Number.isFinite(extra.llmMs) ? extra.llmMs : llmMs,
        ttsMs: Number.isFinite(extra.ttsMs) ? extra.ttsMs : ttsMs,
        totalMs,
        overSoft: totalMs > softMs,
        overHard: code === 'hard-deadline' || totalMs > hardMs,
        attempts,
        replay,
      };
    };

    const key = makeKey({ model, personaId: persona.id, question });

    if (replay) {
      const hit = getEntry(cache, key);
      if (!hit) return fail('replay-miss');
      text = hit.text;
      source = 'replay';
      // No artificial delay for a cache hit. TTS may still take real time on a cold audio cache.
      llmMs = 0;
    } else {
      let lastError = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const budget = remaining() - ttsReserveMs;
        if (budget < 250) { lastError = 'hard-deadline'; break; }
        attempts = attempt;
        try {
          const result = await chat({
            messages: buildMessages(persona, question),
            model,
            apiKey,
            baseUrl,
            timeoutMs: Math.min(llmTimeoutMs, budget),
            fetchImpl,
          });
          text = result.text;
          llmMs = elapsed();
          break;
        } catch (e) {
          lastError = (e && e.code) || 'llm-error';
          const retryable = e instanceof OpenRouterError ? e.retryable : true;
          const retryBudget = remaining() - ttsReserveMs;
          if (!retryable || attempt >= maxAttempts || retryBudget < retryMinMs) break;
          log(`retry after ${lastError} (${Math.round(retryBudget)}ms left before the hard deadline)`);
        }
      }
      if (!text) return fail(lastError || 'llm-error', { attempts });
      setEntry(cache, key, {
        text,
        model,
        personaId: persona.id,
        createdAt: new Date().toISOString(),
      });
      try {
        saveCache(cacheFile, cache);
      } catch (e) {
        log(`WARN: could not write the persona cache: ${e.message}`);
      }
    }

    if (remaining() <= 0) return fail('hard-deadline', { text, llmMs, attempts });

    let audioFile = path.join(outDir, `turn-${turnIndex}-${ttsDefault.sha256(text).slice(0, 8)}.mp3`);
    try {
      const timeoutMs = Math.max(1000, remaining());
      const ttsStarted = Date.now();
      const result = await synth(text, audioFile, { cacheDir: ttsCacheDir, voice, rate, timeoutMs });
      ttsMs = result.cached ? 0 : Date.now() - ttsStarted;
      audioFile = result.file;
    } catch (e) {
      return fail((e && e.code) || 'tts-error', { text, llmMs, attempts });
    }

    const totalMs = elapsed();
    const overSoft = totalMs > softMs;
    const overHard = totalMs > hardMs;
    if (overHard) return fail('hard-deadline', { text, llmMs, ttsMs, attempts, overSoft, overHard });
    if (overSoft) log(`WARN: persona answer took ${totalMs}ms (soft budget ${softMs}ms)`);

    return {
      ok: true,
      text,
      audioFile,
      source,
      llmMs,
      ttsMs,
      totalMs,
      overSoft,
      overHard,
      attempts,
      replay,
    };
  }

  return { answer, meta, personaId: persona.id, personaName: persona.name };
}

module.exports = {
  createPersonaAgent,
  personaApiKey,
  PERSONA_KEY_ENVS,
  DEFAULT_MODEL,
  DEFAULT_SOFT_MS,
  DEFAULT_HARD_MS,
  DEFAULT_TTS_RESERVE_MS,
  DEFAULT_LLM_TIMEOUT_MS,
  DEFAULT_RETRY_MIN_MS,
};
