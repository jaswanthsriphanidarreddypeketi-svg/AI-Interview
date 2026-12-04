// Phase 0c voice spike.
//   node spikes/voice-spike.js
//
// Generates one hard-coded answer with edge-tts at runtime, speaks it through the existing
// src/voice speak() path into the mock interview page, and prints timing + transcript match.
// If INTERVIEW_URL is set it would also run one live turn; this run prints a skip instead.
const fs = require('fs');
const path = require('path');
let chromium;
try { ({ chromium } = require('@playwright/test')); } catch { ({ chromium } = require('playwright')); }
const { installVoice, speak } = require('../src/voice');
const { installMonitor, sleep } = require('../src/monitor');
const { installChatCapture } = require('../src/qa/chat-capture');
const { readTranscript } = require('../src/qa/bot');
const { wer } = require('../src/qa/text');
const base = require('../src/config/interview.config');
const { resolveTts, synthesize, VOICE, RATE } = require('./tts');

const HTML = fs.readFileSync(path.join(__dirname, '../fixtures/mock-interview.html'), 'utf8');
const OUT_DIR = path.join(__dirname, 'out');
const TEXT = 'I have about two years of experience testing web applications, mainly with Playwright and JavaScript. I build reliable automation and report clear evidence when I find a bug.';
const QUESTION = 'Tell me about yourself and your background in software testing.';

const cfg = {
  ...base,
  selectors: { ...base.selectors, question: '#question', done: '#done' },
};

async function waitForCandidate(page, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const t = await readTranscript(page, cfg);
    const said = t.lines.filter((l) => l.candidate).map((l) => l.text).join(' ').trim();
    if (said) return { transcript: t, said };
    await sleep(200);
  }
  return { transcript: await readTranscript(page, cfg), said: '' };
}

async function mockTrial({ label, thinkMs }) {
  const outFile = path.join(OUT_DIR, `spike-${label}.mp3`);
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 720 } });
  await installVoice(context);
  await installMonitor(context);
  await installChatCapture(context, cfg.selectors.question);
  await context.addInitScript(`window.__mock = ${JSON.stringify({
    speakMs: 1200,
    betweenMs: 200,
    silenceMs: 500,
    questions: [{ text: QUESTION, transcript: TEXT }],
  })};`);
  await context.route('https://mock.local/**', (r) => r.fulfill({ body: HTML, contentType: 'text/html' }));
  const page = await context.newPage();
  await page.goto('https://mock.local/');
  await page.getByRole('button', { name: /start interview/i }).click();
  await page.locator('#transcriptButton').click().catch(() => {});
  await page.waitForFunction(() => window.__mockState && window.__mockState().question.length > 0, null, { timeout: 15000 });
  const detectedAt = Date.now();

  if (thinkMs > 0) await sleep(thinkMs);
  const tts = synthesize(TEXT, outFile);
  const speakStart = Date.now();
  const speakDurationMs = await speak(page, outFile);
  const speakEnd = Date.now();

  const heard = await waitForCandidate(page, 20000);
  const idlePromptSeen = heard.transcript.lines.some((l) => !l.candidate && /still there/i.test(l.text));
  await browser.close();

  return {
    trial: label,
    thinkMs,
    ttsMs: tts.ms,
    ttsBytes: tts.bytes,
    questionToSpeakStartMs: speakStart - detectedAt,
    speakDurationMs,
    speakEndMs: speakEnd - detectedAt,
    transcriptSource: heard.transcript.lines.some((l) => l.candidate) ? 'ui' : 'none',
    heard: heard.said,
    intended: TEXT,
    wer: Math.round(wer(TEXT, heard.said) * 100) / 100,
    idlePromptSeen,
    aiLines: heard.transcript.lines.filter((l) => !l.candidate).map((l) => l.text),
  };
}

(async () => {
  const tts = resolveTts();
  console.log(`edge-tts: ${tts ? tts.label : 'NOT FOUND'} | voice ${VOICE} rate ${RATE}`);
  console.log(`intended: ${TEXT}\n`);

  const results = [];
  for (const t of [{ label: 'no-think', thinkMs: 0 }, { label: 'think-4s', thinkMs: 4000 }]) {
    const r = await mockTrial(t);
    results.push(r);
    console.log(JSON.stringify(r, null, 2));
  }

  console.log('\n== summary');
  for (const r of results) {
    console.log(`  ${r.trial}: tts=${r.ttsMs}ms question->speak=${r.questionToSpeakStartMs}ms speak=${r.speakDurationMs}ms transcript=${r.transcriptSource} wer=${r.wer} idlePrompt=${r.idlePromptSeen}`);
  }
  if (process.env.INTERVIEW_URL) {
    console.log('\nINTERVIEW_URL is set, but the live one-question probe is not implemented in this scratch script.');
    console.log('Run the full spec against a fresh invite instead: npx playwright test tests/ai-interview.spec.js --headed');
  } else {
    console.log('\nLive probe skipped: INTERVIEW_URL is not set (no fresh invite available).');
  }
  fs.writeFileSync(path.join(OUT_DIR, 'voice-spike-results.json'), `${JSON.stringify({ voice: VOICE, rate: RATE, results }, null, 2)}\n`);
})().catch((e) => { console.error(e); process.exit(1); });
