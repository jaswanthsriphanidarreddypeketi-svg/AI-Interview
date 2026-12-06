// Minimal Groq chat client. Built-in fetch only; no SDK and no new dependencies.
// Groq is OpenAI-compatible: https://api.groq.com/openai/v1/chat/completions
// The API key is never logged, and error messages are redacted before they leave this module.

class GroqError extends Error {
  constructor(message, { code = 'groq_error', status = null, retryable = false } = {}) {
    super(message);
    this.name = 'GroqError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1/chat/completions';

function resolveEndpoint(baseUrl) {
  const raw = String(baseUrl || DEFAULT_BASE_URL).trim();
  if (/\/chat\/completions\/?$/i.test(raw)) return raw.replace(/\/$/, '');
  return `${raw.replace(/\/$/, '')}/chat/completions`;
}

function redact(value, secret) {
  let s = String(value == null ? '' : value);
  if (secret) s = s.split(secret).join('[redacted]');
  return s;
}

function extractContent(data) {
  const message = data && data.choices && data.choices[0] && data.choices[0].message;
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part && (part.text || part.content)) || ''))
      .join(' ');
  }
  return '';
}

function cleanAnswer(raw, maxChars = 1500) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^```(?:json|text)?\s*/i, '').replace(/\s*```$/i, '').trim();
  s = s.replace(/^answer\s*:\s*/i, '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('\u201c') && s.endsWith('\u201d')))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxChars) {
    const cut = s.slice(0, maxChars);
    const at = cut.lastIndexOf(' ');
    s = `${cut.slice(0, at > 0 ? at : maxChars).trim()}...`;
  }
  return s;
}

async function chat({
  messages,
  model,
  apiKey,
  baseUrl,
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch,
  temperature = 0.7,
  maxTokens = 220,
} = {}) {
  if (!apiKey) throw new GroqError('GROQ_API_KEY is not set', { code: 'missing_api_key' });
  if (typeof fetchImpl !== 'function') throw new GroqError('fetch is not available', { code: 'no_fetch' });
  if (!model) throw new GroqError('PERSONA_MODEL is not set', { code: 'missing_model' });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(250, Number(timeoutMs) || 8000));
  let res;
  try {
    res = await fetchImpl(resolveEndpoint(baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
      signal: controller.signal,
    });
  } catch (e) {
    const aborted = !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
    throw new GroqError(
      aborted ? `Groq request timed out after ${timeoutMs}ms` : `Groq request failed: ${redact(e && e.message, apiKey)}`,
      { code: aborted ? 'timeout' : 'network', retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  const bodyText = await res.text().catch(() => '');
  if (!res.ok) {
    const retryable = res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
    throw new GroqError(
      `Groq HTTP ${res.status}: ${redact(bodyText.slice(0, 300), apiKey)}`,
      { code: `http_${res.status}`, status: res.status, retryable },
    );
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new GroqError('Groq returned invalid JSON', { code: 'bad_json' });
  }

  const raw = extractContent(data);
  const text = cleanAnswer(raw);
  if (!text) throw new GroqError('Groq returned an empty answer', { code: 'empty_answer' });
  return { text, raw, model: (data && data.model) || model, usage: (data && data.usage) || null };
}

module.exports = { GroqError, chat, resolveEndpoint, cleanAnswer, extractContent, redact, DEFAULT_BASE_URL };
