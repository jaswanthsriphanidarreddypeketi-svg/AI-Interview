// One-question live think-time probe.
//
//   $env:INTERVIEW_URL = "<fresh invite>"; node spikes/live-probe.js
//   $env:PROBE_MOCK = "1"; node spikes/live-probe.js          # dry run against fixtures/mock-interview.html
//
// It joins the interview, answers any known greeting, waits for the first real question, then
// holds silence for PROBE_THINK_MS (default 8000). Any AI message that arrives during the silence
// is recorded as an idle prompt. If none arrives, it speaks a pre-generated generic answer and
// checks the candidate transcript line.
//
// The invite URL/token is never printed or written; results contain only new URL(url).origin.
const fs = require('fs');
const path = require('path');
let chromium;
try { ({ chromium } = require('@playwright/test')); } catch { ({ chromium } = require('playwright')); }
const { installVoice, speak } = require('../src/voice');
const { installMonitor, sleep } = require('../src/monitor');
const { installChatCapture } = require('../src/qa/chat-capture');
const { readTranscript } = require('../src/qa/bot');
const { similarity, wer } = require('../src/qa/text');
const { advanceToInterview, FULLSCREEN_SHIM } = require('../src/flow/advance');
const base = require('../src/config/interview.config');

const URL_ = process.env.INTERVIEW_URL || '';
const MOCK = process.env.PROBE_MOCK === '1';
const THINK_MS = Number(process.env.PROBE_THINK_MS || 8000);
const SETTLE_MS = 2000; // chat-capture commits a finished bubble this long after it clears
const OUT = path.join(__dirname, 'out');
const ANSWERS = path.join(__dirname, '..', 'fixtures', 'answers');
const ANSWER = path.join(ANSWERS, 'generic-1.wav');
const ANSWER_TEXT = 'I have around two years of QA experience, mainly testing web applications. I build Playwright automation, write clear test cases, and report issues with solid evidence.';
const MOCK_QUESTION = 'Tell me about yourself and your background in software testing.';

function redact(value) {
  let s = String(value == null ? '' : value);
  if (URL_) {
    s = s.split(URL_).join('[redacted-url]');
    try {
      const token = new URL(URL_).searchParams.get('invite');
      if (token) s = s.split(token).join('[redacted-token]');
    } catch { /* not a URL */ }
  }
  return s;
}
const log = (m) => console.log(redact(m));

const cfg = { ...base, selectors: { ...base.selectors } };
if (MOCK) cfg.selectors = { ...cfg.selectors, question: '#question', done: '#done' };

function looksLikeQuestion(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\?\s*$/.test(s)) return true;
  return /^(how|what|why|when|where|who|which|can|could|would|should|do|does|did|are|is|was|were|have|has|had|tell me|describe|walk me|share|explain|give me|let'?s talk)\b/i.test(s);
}

const sameMessage = (a, b) => {
  const x = String(a || '').trim();
  const y = String(b || '').trim();
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
};

async function readChat(page) {
  return page.evaluate(() => (window.__qaChat ? window.__qaChat.snapshot() : null)).catch(() => null);
}

/** Wait for a newly committed AI message. `sinceTotal` is the last consumed message count. */
async function waitForNextMessage(page, sinceTotal, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const snap = await readChat(page);
    if (snap) {
      const total = Number.isFinite(snap.total) ? snap.total : snap.seq;
      if (total > sinceTotal) {
        const streams = Array.isArray(snap.streams) ? snap.streams : [];
        const text = streams.length ? streams[streams.length - 1] : String(snap.cur || '');
        return { total, text, snap };
      }
    }
    await sleep(150);
  }
  return null;
}

/** Poll for a new AI message (bubble or committed stream) during the silence window. */
async function waitForIdle(page, sinceTotal, questionText, deadline) {
  while (Date.now() < deadline) {
    const snap = await readChat(page);
    if (snap) {
      const cur = String(snap.cur || '').trim();
      if (cur && !sameMessage(cur, questionText)) {
        return {
          raw: cur,
          text: cfg.cleanQuestion(cur),
          at: Date.now(),
          delayMs: Date.now() - deadline + THINK_MS,
          source: 'bubble',
        };
      }
      const total = Number.isFinite(snap.total) ? snap.total : snap.seq;
      if (total > sinceTotal) {
        const streams = Array.isArray(snap.streams) ? snap.streams : [];
        const raw = streams[streams.length - 1] || '';
        if (raw) {
          return {
            raw,
            text: cfg.cleanQuestion(raw),
            at: Date.now(),
            delayMs: Date.now() - deadline + THINK_MS,
            source: 'stream',
          };
        }
      }
    }
    await sleep(150);
  }
  return null;
}

async function openTranscript(page) {
  const count = await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0);
  if (count) return true;
  const btn = page.locator(cfg.selectors.transcriptButton).first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click({ timeout: 3000 }).catch(() => {});
    await sleep(500);
  }
  return (await page.locator(cfg.selectors.transcriptLine).count().catch(() => 0)) > 0;
}

function candidateLines(transcript) {
  return transcript.lines.filter((l) => l.candidate);
}

/** Wait until the transcript has more candidate lines than `beforeCount`, then let them settle. */
async function waitForNewCandidate(page, beforeCount, timeoutMs) {
  const start = Date.now();
  let transcript = await readTranscript(page, cfg);
  let lastText = '';
  let stableAt = 0;
  while (Date.now() - start < timeoutMs) {
    transcript = await readTranscript(page, cfg);
    const lines = candidateLines(transcript);
    if (lines.length > beforeCount) {
      const fresh = lines.slice(beforeCount);
      const text = fresh.map((l) => l.text).join(' ').trim();
      if (text && text === lastText) {
        if (Date.now() - stableAt >= 1500) return { transcript, said: text, lines: fresh };
      } else {
        lastText = text;
        stableAt = Date.now();
      }
    }
    await sleep(300);
  }
  const lines = candidateLines(transcript);
  const fresh = lines.slice(beforeCount);
  return { transcript, said: fresh.map((l) => l.text).join(' ').trim(), lines: fresh };
}

async function run() {
  if (!MOCK && !URL_) throw new Error('Set INTERVIEW_URL to a fresh invite, or PROBE_MOCK=1.');
  if (!fs.existsSync(ANSWER)) throw new Error(`missing answer audio: ${ANSWER}`);
  const origin = URL_ ? new URL(URL_).origin : 'https://mock.local';
  log(`probe: ${MOCK ? 'mock' : origin} | think ${THINK_MS}ms | answer ${path.basename(ANSWER)}`);

  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 720 } });
  await context.addInitScript({ content: FULLSCREEN_SHIM });
  await installVoice(context);
  await installMonitor(context);
  await installChatCapture(context, cfg.selectors.question);
  if (MOCK) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'mock-interview.html'), 'utf8');
    await context.addInitScript(`window.__mock = ${JSON.stringify({
      speakMs: 1200,
      betweenMs: 200,
      silenceMs: 500,
      questions: [{ text: MOCK_QUESTION, transcript: ANSWER_TEXT }],
    })};`);
    await context.route('https://mock.local/**', (r) => r.fulfill({ body: html, contentType: 'text/html' }));
  }

  const page = await context.newPage();
  const result = {
    origin,
    mock: MOCK,
    thinkMs: THINK_MS,
    answer: path.basename(ANSWER),
    startedAt: new Date().toISOString(),
  };

  try {
    await page.goto(MOCK ? 'https://mock.local/' : URL_, { waitUntil: 'domcontentloaded' });
    if (MOCK) {
      await page.getByRole('button', { name: /start interview/i }).click();
    } else {
      const reached = await advanceToInterview(page, { timeoutMs: 120000, log: (m) => log(`[flow] ${m}`) });
      log(`[flow] preflight ${reached ? 'reached the interview' : 'did not reach the interview'}`);
      if (!reached) throw new Error(`preflight failed: ${advanceToInterview.lastError() || 'did not reach the interview'}`);
    }
    await openTranscript(page);

    // Greetings are answered immediately so the probe reaches a real question.
    let prelude = [];
    try { prelude = JSON.parse(fs.readFileSync(path.resolve('interview-script.json'), 'utf8')).prelude || []; } catch { /* optional */ }
    const preludeHit = (text) => prelude.find((p) => similarity(text, p.question) >= 0.6
      || text.toLowerCase().startsWith(String(p.question || '').replace(/\?\s*$/, '').toLowerCase()));

    let total = 0;
    let question = null;
    const preludes = [];
    const ignored = [];
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const msg = await waitForNextMessage(page, total, 30000);
      if (!msg) break;
      total = msg.total;
      const text = cfg.cleanQuestion(msg.text || '');
      if (!text) continue;
      const pre = preludeHit(text);
      if (pre) {
        preludes.push({ text, answer: pre.audio });
        log(`prelude: "${text.slice(0, 60)}" -> ${pre.audio}`);
        await speak(page, path.resolve(ANSWERS, pre.audio)).catch((e) => log(`prelude speak failed: ${e.message}`));
        continue;
      }
      if (!looksLikeQuestion(text)) { ignored.push(text); continue; }
      question = { text, raw: msg.text, at: Date.now() };
      break;
    }
    if (!question) throw new Error('no interviewer question detected');
    result.question = question.text;
    result.preludes = preludes;
    result.ignored = ignored;
    log(`question: "${question.text.slice(0, 100)}"`);

    const idle = await waitForIdle(page, total, question.text, question.at + THINK_MS);
    if (idle) {
      result.idlePrompt = {
        text: idle.text,
        delayMs: idle.delayMs,
        estimatedSilenceFromAiStopMs: idle.delayMs + SETTLE_MS,
        source: idle.source,
      };
      result.outcome = 'idle-prompt';
      log(`IDLE PROMPT at +${idle.delayMs}ms (est. ${idle.delayMs + SETTLE_MS}ms of silence): "${idle.text.slice(0, 100)}"`);
    } else {
      const before = await readTranscript(page, cfg);
      const beforeCount = candidateLines(before).length;
      const speakStart = Date.now();
      const speakDurationMs = await speak(page, ANSWER);
      const speakEnd = Date.now();
      result.speak = {
        questionToSpeakStartMs: speakStart - question.at,
        estimatedSilenceFromAiStopMs: speakStart - question.at + SETTLE_MS,
        durationMs: speakDurationMs,
        endedAt: new Date(speakEnd).toISOString(),
      };
      log(`no idle prompt in ${THINK_MS}ms; speaking ${path.basename(ANSWER)} (${Math.round(speakDurationMs / 1000)}s)`);
      const heard = await waitForNewCandidate(page, beforeCount, 30000);
      result.transcriptSource = heard.transcript.lines.some((l) => l.candidate) ? 'ui' : 'none';
      result.speakerLabels = heard.transcript.speakerLabels;
      result.heard = heard.said;
      result.answerLines = heard.lines;
      result.intended = ANSWER_TEXT;
      result.wer = Math.round(wer(ANSWER_TEXT, heard.said) * 100) / 100;
      result.candidateLines = candidateLines(heard.transcript).length;
      result.transcriptLines = heard.transcript.lines;
      result.aiLines = heard.transcript.lines.filter((l) => !l.candidate).map((l) => l.text);
      result.outcome = heard.said ? 'answered' : 'no-transcript';
      log(`answer transcript: ${heard.said ? `"${heard.said.slice(0, 100)}"` : 'none'} | WER ${result.wer}`);
    }

    const snap = await readChat(page);
    result.chatStreams = snap ? snap.streams : [];
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `live-probe-results.${MOCK ? 'mock' : 'live'}.json`);
  fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  log(`wrote ${path.relative(process.cwd(), file)}`);
  log(`summary: ${JSON.stringify({
    outcome: result.outcome,
    questionToSpeakStartMs: result.speak && result.speak.questionToSpeakStartMs,
    estimatedSilenceFromAiStopMs: (result.speak && result.speak.estimatedSilenceFromAiStopMs)
      || (result.idlePrompt && result.idlePrompt.estimatedSilenceFromAiStopMs),
    idlePromptMs: result.idlePrompt && result.idlePrompt.delayMs,
    transcriptSource: result.transcriptSource,
    wer: result.wer,
  })}`);
  return result;
}

run().catch((e) => {
  console.error(redact(e && e.stack ? e.stack : e));
  process.exit(1);
});
