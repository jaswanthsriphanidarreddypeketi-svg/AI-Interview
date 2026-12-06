// Tests the bot + verification against a MOCK interview page (no HelloNova needed).
//   node scripts/selftest-bot.js
const fs = require('fs');
const path = require('path');
let chromium;
try { ({ chromium } = require('@playwright/test')); } catch { ({ chromium } = require('playwright')); }
const { installVoice } = require('../src/voice');
const { installMonitor } = require('../src/monitor');
const { installChatCapture } = require('../src/qa/chat-capture');
const { runInterviewBot } = require('../src/qa/bot');
const { verifyRun } = require('../src/qa/verify');
const { writeQaReport, modelFamily, personaJudgeWarning } = require('../src/report/qa-report');
const base = require('../src/config/interview.config');
require('./make-test-audio'); // creates the short mock recordings if they are missing

const HTML = fs.readFileSync(path.join(__dirname, '../fixtures/mock-interview.html'), 'utf8');
// Test-only negative control: run the gate-wait scenario with the gate disabled so the
// "never speaks while active" assertion is exercised and must FAIL. Never used in CI.
const BREAK_GATE = process.env.SELFTEST_BREAK_GATE === '1';
const botScript = {
  items: [
    { id: 'q1', question: 'Tell me about yourself and your background in software testing.', answer: 'I have two years of experience testing web applications and I enjoy building automation frameworks with Playwright.', audio: 'test-q1.wav', type: 'main', intents: ['background', 'experience'] },
    { id: 'q2', question: 'How do you decide what to automate and what to test manually?', answer: 'I automate stable repetitive regression flows and keep exploratory and usability checks manual because they need human judgement.', audio: 'test-q2.wav', type: 'main', intents: ['automate', 'manual'] },
    { id: 'q3', question: 'Describe a difficult bug you found and how you reported it.', answer: 'I found a race condition in the checkout flow and reported it with logs, a short video and exact reproduction steps.', audio: 'test-q3.wav', type: 'main', intents: ['bug', 'reported'] },
    { id: 'q4', question: 'Where do you see yourself in three years?', answer: 'I want to grow into a quality engineering lead who mentors others and improves the release process.', audio: 'test-q4.wav', type: 'main', intents: ['three', 'years'] },
  ],
  bank: [
    { id: 'wait-strategies', intents: ['wait', 'waits', 'retry', 'retries', 'timeout'], answer: 'I use explicit waits for specific conditions rather than fixed sleeps, and retry only transient network or animation delays.', audio: 'test-q3.wav' },
    { id: 'as-mentioned', intents: ['mentioned', 'earlier'], answer: 'As I mentioned earlier, I focus on stable locators, explicit waits, and clear evidence when reporting issues.', audio: 'test-q2.wav' },
    { id: 'generic-1', intents: [], answer: 'I have around two years of QA experience, mainly testing web applications and building Playwright automation.', audio: 'test-q1.wav' },
    { id: 'generic-2', intents: [], answer: 'My core strengths are Playwright with JavaScript, API testing, and careful regression coverage.', audio: 'test-q2.wav' },
    { id: 'generic-3', intents: [], answer: 'I focus on understanding requirements, testing edge cases, and communicating clearly with developers.', audio: 'test-q3.wav' },
  ],
};
const scenarioScript = {
  items: [
    ...botScript.items.map((i) => ({ ...i, type: 'main' })),
    {
      id: 'q1-f1', type: 'followup', parent: 'q1',
      question: 'What specific libraries or frameworks did you use?',
      answer: 'I used Playwright with TypeScript and a little Python for API checks.',
      audio: 'test-q1.wav',
      intents: ['libraries', 'frameworks'],
    },
  ],
  bank: botScript.bank,
  fixed: {
    greeting: 'Hello. I am {{agent_name}}, your AI interviewer. How are you today?',
    intro: "Perfect. I'm excited to learn about your experience and background. Just speak naturally at your own pace. We'll chat for about ten to fifteen minutes. Sounds good?",
    outro: "Thanks so much for your time today! That's all I had on my end. Our team will review the conversation and get back to you with next steps within a few business days. Have a great rest of your day!",
  },
};
const cfg = {
  ...base,
  selectors: { ...base.selectors, question: '#question', done: '#done' },
  timing: { ...base.timing, aiSilenceMs: 500, aiMaxWaitMs: 15000, transcriptSettleMs: 300, questionTimeoutMs: 20000, interviewMaxMs: 120000 },
};

const SCENARIOS = {
  good: {
    speakMs: 350,
    betweenMs: 250,
    silenceMs: 500,
    questions: botScript.items.map((i) => i.question),
    transcripts: botScript.items.map((i, k) => (k === 1 ? i.answer.replace('stable ', '') : i.answer)), // one dropped word = realistic STT noise
  },
  bad: {
    speakMs: 350,
    betweenMs: 250,
    silenceMs: 500,
    questions: [botScript.items[0].question, botScript.items[1].question, 'What is your favourite programming language and why?'], // Q3 reworded wrongly, Q4 never asked
    transcripts: [botScript.items[0].answer, 'I like cats and long walks on the beach very much indeed', botScript.items[2].answer],
  },
  acks: {
    speakMs: 300,
    betweenMs: 250,
    silenceMs: 500,
    acks: true, // Neha emits "Thanks for sharing that background." between questions
    questions: botScript.items.map((i) => i.question),
    transcripts: botScript.items.map((i) => i.answer),
  },
  segments: {
    speakMs: 1200,
    betweenMs: 250,
    silenceMs: 500,
    questions: [
      { text: botScript.items[0].question, transcript: botScript.items[0].answer },
      {
        // The real site clears the bubble between streamed segments; this must be one turn.
        text: 'Can you tell me more about the reusable helpers you built and what specific problems they solved?',
        segments: [
          'Can you tell me more about the reusable helpers',
          'you built and what specific problems',
          'they solved?',
        ],
        transcript: 'I built reusable page objects and fixtures so the tests stayed readable and easy to maintain.',
      },
    ],
  },
  fragment: {
    speakMs: 2500,
    betweenMs: 250,
    silenceMs: 500,
    questions: [
      // The real interviewer sometimes pauses after a single word and then restarts.
      { text: 'Can you', noAnswer: true },
      { text: botScript.items[0].question, transcript: botScript.items[0].answer },
    ],
  },
};

const notice = 'My notice period is 30 days.';
const flakyAnswer = 'I use stable locators, explicit waits, and small reusable helpers to keep Playwright tests reliable.';
const waitAnswer = 'I use explicit waits for specific conditions rather than fixed sleeps, and retry only transient network or animation delays.';
const teamAnswer = 'I share clear reproduction steps and evidence, then agree priorities with developers before the release.';
const hmmAnswer = 'I would focus on the requirement, test the risky paths, and report clear evidence.';
const strengthAnswer = 'I am careful and persistent, and I check evidence before reporting a bug.';
const asMentionedAnswer = 'As I mentioned earlier, I focus on stable locators, explicit waits, and clear evidence when reporting issues.';

const selectionScript = {
  prelude: [
    { id: 'intro', question: 'How are you today?', answer: "I'm doing well, thank you.", audio: 'test-q1.wav' },
  ],
  items: [
    { id: 'notice', question: 'What is your notice period?', answer: notice, audio: 'test-q1.wav', type: 'main', intents: ['notice', 'period'] },
    { id: 'flaky', question: 'What causes unstable Playwright tests in your experience?', answer: flakyAnswer, audio: 'test-q2.wav', type: 'main' },
    { id: 'team', question: 'Describe a time you collaborated with developers on a release.', answer: teamAnswer, audio: 'test-q3.wav', type: 'main', intents: ['team', 'developers'] },
    { id: 'hmm', question: 'Hmm?', answer: hmmAnswer, audio: 'test-q4.wav', type: 'main', intents: ['hmm'] },
    { id: 'strength', question: 'What is your greatest strength?', answer: strengthAnswer, audio: 'test-q1.wav', type: 'main', intents: ['strength'] },
  ],
  bank: [
    { id: 'wait-strategies', intents: ['wait', 'waits', 'retry', 'retries', 'timeout'], answer: waitAnswer, audio: 'test-q3.wav' },
    { id: 'as-mentioned', intents: ['mentioned', 'earlier'], answer: asMentionedAnswer, audio: 'test-q2.wav' },
    { id: 'generic-1', intents: [], answer: 'I have around two years of QA experience, mainly testing web applications and building Playwright automation.', audio: 'test-q1.wav' },
    { id: 'generic-2', intents: [], answer: 'My core strengths are Playwright with JavaScript, API testing, and careful regression coverage.', audio: 'test-q2.wav' },
    { id: 'generic-3', intents: [], answer: 'I focus on understanding requirements, testing edge cases, and communicating clearly with developers.', audio: 'test-q3.wav' },
  ],
};

// A repeatable keep-alive prelude, as the live site sends while a persona answer is being prepared.
const repeatScript = {
  prelude: [
    ...selectionScript.prelude,
    { id: 'still-there', question: 'Are you still there?', answer: "Yes, I'm here.", audio: 'test-q1.wav', repeat: true },
  ],
  items: selectionScript.items,
  bank: selectionScript.bank,
};

const selectionScenario = {
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 500,
  questions: [
    { text: 'What is your notice period?', transcript: notice },
    { text: 'What is your notice period?', transcript: notice },
    { text: 'What is your notice period?', transcript: asMentionedAnswer },
    { text: 'Could you explain what causes unstable Playwright tests in your experience?', transcript: flakyAnswer },
    { text: 'How do you handle waits and retries in your tests?', transcript: waitAnswer },
    { text: 'What is your favourite programming language and why?', transcript: 'I have around two years of QA experience, mainly testing web applications and building Playwright automation.' },
    { text: 'Describe a time you collaborated with developers on a release.', transcript: teamAnswer },
    { text: 'Just a reminder, we are nearing the end of the interview with approximately 5 minutes remaining, I will ask one more question.', noAnswer: true },
    { text: 'Hmm?', transcript: hmmAnswer },
    { text: 'What is your greatest strength?', transcript: ['I am careful and persistent.', 'I check evidence before I report a bug.'] },
    { text: 'What is your favourite database and why?', transcript: 'My core strengths are Playwright with JavaScript, API testing, and careful regression coverage.' },
    { text: "Thanks so much for your time today! That's all I had on my end.", noAnswer: true },
  ],
};

const bubbleScenario = {
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 500,
  questions: [
    { text: 'How are you today?', transcript: "I'm doing well, thank you." },
    { text: 'What is your notice period?', transcript: notice },
  ],
};

const noCandidateScenario = {
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 500,
  noCandidate: true,
  questions: [
    { text: 'What is your notice period?', transcript: notice },
  ],
};

// ---- pre-speak gate scenarios (real inbound audio via the mock's energy probe) ----
const gateQuestion = 'What is your notice period?';
const gateWaitScenario = {
  simulateAudio: true,
  speakMs: 250,
  betweenMs: 200,
  silenceMs: 400,
  questions: [{ text: gateQuestion, bubbleMs: 250, voiceMs: 1300, transcript: notice }],
};
const gateContinueScenario = {
  simulateAudio: true,
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    // The AI sends a second message on its own while the persona answer is being prepared.
    { text: gateQuestion, bubbleMs: 300, voiceMs: 300, nextAfterMs: 350 },
    { text: 'What is your greatest strength?', bubbleMs: 300, voiceMs: 300, transcript: strengthAnswer },
  ],
};

// The live failure: "Are you still there? Take your time..." arrives while the persona answer
// is being prepared. The prepared answer must NOT be thrown away; the prelude is spoken first
// and then the same answer is spoken exactly once.
const keepAliveKeepScenario = {
  simulateAudio: true,
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    { text: gateQuestion, bubbleMs: 300, voiceMs: 300, nextAfterMs: 500 },
    { text: 'Are you still there? Take your time — just let me know when you\'re ready.', bubbleMs: 300, voiceMs: 300, transcript: notice },
  ],
};

// A real new question while preparing must discard the stale answer; the new question is then
// answered next. Later the original question is repeated, which must hit the per-question cache
// instead of calling the model a second time for the same text.
const cacheReaskScenario = {
  simulateAudio: true,
  speakMs: 300,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    { text: gateQuestion, bubbleMs: 300, voiceMs: 300, nextAfterMs: 350 },
    { text: 'What is your greatest strength?', bubbleMs: 300, voiceMs: 300, transcript: strengthAnswer },
    { text: gateQuestion, bubbleMs: 300, voiceMs: 300, transcript: notice },
  ],
};
const ackFallbackScenario = {
  speakMs: 250,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    // Cut off by the UI: no "?" and no question-word start, so it looks like an acknowledgement.
    { text: 'Thanks for sharing that background.', transcript: 'I have around two years of QA experience, mainly testing web applications and building Playwright automation.' },
  ],
};

// The transcript panel is replaced by the completion screen when the interview ends. The bot
// must still report transcriptSource 'ui' and give every turn its candidate text from captures
// made while the panel was open.
const transcriptVanishScenario = {
  simulateAudio: true,
  speakMs: 250,
  betweenMs: 200,
  silenceMs: 400,
  hideTranscriptOnDone: true,
  questions: [
    { text: 'What is your notice period?', transcript: notice },
    { text: 'What is your greatest strength?', transcript: strengthAnswer },
    { text: 'Describe a time you collaborated with developers on a release.', transcript: teamAnswer },
    { text: "Thanks so much for your time today! That's all I had on my end.", noAnswer: true },
  ],
};

// The inbound-energy probe is healthy (it returns values) and the AI's voice raises energy
// during each message bubble, so the run must NOT report a flat-probe warning even though each
// pre-speak gate sees silence once the AI has finished.
const energyHealthyScenario = {
  simulateAudio: true,
  speakMs: 250,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    { text: 'What is your notice period?', bubbleMs: 250, voiceMs: 700, transcript: notice },
    { text: 'What is your greatest strength?', bubbleMs: 250, voiceMs: 700, transcript: strengthAnswer },
    { text: 'Describe a time you collaborated with developers on a release.', bubbleMs: 250, voiceMs: 700, transcript: teamAnswer },
    { text: "Thanks so much for your time today! That's all I had on my end.", noAnswer: true },
  ],
};
const repeatKeepAliveScenario = {
  speakMs: 250,
  betweenMs: 200,
  silenceMs: 400,
  questions: [
    { text: gateQuestion, transcript: notice },
    // The live site repeats this while the persona is thinking. It must be spoken as the short
    // still-there prelude every time, never answered as a job question.
    { text: 'Are you still there? Take your time — just let me know when you\'re ready.' },
    { text: 'Are you still there? Take your time — just let me know when you\'re ready.' },
    // The live outro must end the run, not become an ack-fallback question.
    { text: "Unfortunately we've reached the end of our scheduled time today. Thank you for your participation today, the hiring team will take it from here." },
  ],
};

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const personaStub = (llmMs, calls) => ({
  answer: async ({ question, turnIndex }) => {
    if (Array.isArray(calls)) calls.push(question); // one entry per model call (a cache hit adds none)
    await delay(llmMs); // model the persona LLM delay the gate must tolerate
    return {
      ok: true,
      text: `Stub answer ${turnIndex + 1} for ${question}`,
      audioFile: path.join(__dirname, '../fixtures/answers/test-q1.wav'),
      source: 'persona',
      llmMs,
      ttsMs: 0,
      totalMs: llmMs,
    };
  },
  meta: () => ({ model: 'selftest/stub' }),
});
const noGate = async () => ({
  ok: true, reason: 'gates-passed', waitedMs: 0, signals: [],
  audio: { available: true, samples: 0, maxRate: 0, lastRate: 0 },
  finalText: '', bubbleGone: true, partial: false, truncated: false, indicatorSeen: false,
});

/** Bot utterances that began while AI audio or the AI bubble was active. */
function activeOverlaps(trace) {
  if (!trace) return { count: -1, speaks: [] };
  const windows = trace.windows.filter((w) => w.kind === 'voice' || w.kind === 'bubble');
  const speaks = trace.speaks.filter((s) => windows.some((w) => s.at >= w.from && s.at < w.to));
  return { count: speaks.length, speaks };
}

async function runBot(name, scenario, script = botScript, opts = {}) {
  const overrides = opts.cfg || {};
  const mockCfg = {
    ...cfg,
    ...overrides,
    selectors: { ...cfg.selectors, ...(overrides.selectors || {}) },
    timing: { ...cfg.timing, ...(overrides.timing || {}) },
  };
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ permissions: ['microphone', 'camera'], viewport: { width: 1280, height: 720 } });
  await installVoice(context); await installMonitor(context);
  await installChatCapture(context, mockCfg.selectors.question, { settleMs: opts.settleMs === undefined ? 2000 : opts.settleMs });
  await context.addInitScript(`window.__mock = ${JSON.stringify(scenario)};`);
  await context.route('https://mock.local/**', (r) => r.fulfill({ body: HTML, contentType: 'text/html' }));
  const page = await context.newPage();
  await page.goto('https://mock.local/');
  await page.getByRole('button', { name: /start interview/i }).click();
  const runLog = await runInterviewBot(page, mockCfg, script, {
    answersDir: path.join(__dirname, '../fixtures/answers'),
    checkAudioHashes: false, // synthetic selftest reuses a few real recordings for many different texts
    log: (m) => console.log(`  [${name}] ${m}`),
    persona: opts.persona || null,
    gateBeforeSpeaking: opts.gateBeforeSpeaking || undefined,
    discardOnContinue: !!opts.discardOnContinue,
  });
  const uiTrace = await page.evaluate(() => (window.__mockTrace ? window.__mockTrace() : null)).catch(() => null);
  Object.defineProperty(runLog, 'uiTrace', { value: uiTrace, enumerable: false });
  await browser.close();
  return runLog;
}

function verifyAndWrite(name, runLog, script = scenarioScript) {
  const result = verifyRun({ expected: script.items, run: runLog, stored: null, thresholds: cfg.thresholds, cfg });
  const dir = path.join(__dirname, '../reports/selftest-bot', name);
  const file = writeQaReport(dir, {
    run: runLog, result, expected: script.items,
    meta: { origin: 'https://mock.local (mock interview)', script, scriptPath: '(selftest in-memory)', thresholds: cfg.thresholds },
  });
  return { name, result, file, run: runLog };
}

/** Build a synthetic run for verifier edge cases the frozen bot does not emit yet. */
function makeRun({ asked, transcripts = {}, answerIds = null, answerSources = null, ended = 'done', transcriptSource = 'ui', prelude = [] }) {
  const t0 = 0;
  const runAsked = asked.map((a, i) => ({
    index: i,
    text: a.text || a.item.question,
    raw: a.raw || a.text || a.item.question,
    at: a.at === undefined ? 10 + i * 10 : a.at,
    matchedExpected: a.item ? scenarioScript.items.indexOf(a.item) : -1,
    similarity: a.item ? 1 : 0,
  }));
  const answerable = asked.filter((a) => a.item);
  const turns = answerable.map((a, i) => {
    const text = Object.prototype.hasOwnProperty.call(transcripts, a.item.id) ? transcripts[a.item.id] : a.item.answer;
    return {
      index: i,
      question: a.text || a.item.question,
      answerId: answerIds ? answerIds[i] : a.item.id,
      answerText: a.item.answer,
      answerSource: answerSources ? answerSources[i] : undefined,
      answerDurationMs: 4000,
      transcriptText: text,
      aiWaitMs: 1200,
      aiAudioDetected: true,
      speakStartedAt: t0 + 10 + i * 10,
      speakEndedAt: t0 + 14 + i * 10,
      nextQuestionLatencyMs: 3000,
      timedOut: false,
    };
  });
  return { ended, durationSec: 120, asked: runAsked, turns, events: [], fullTranscript: [], transcriptSource, prelude };
}

const item = (id) => scenarioScript.items.find((i) => i.id === id);

function scenarios() {
  const mains = ['q1', 'q2', 'q3', 'q4'];
  const normal = mains.map((id) => ({ item: item(id) }));

  // (a) No transcript source at all -> answers SKIP, verdict INCONCLUSIVE.
  const noTranscript = makeRun({
    asked: normal,
    transcripts: Object.fromEntries(mains.map((id) => [id, ''])),
    transcriptSource: 'none',
  });

  // (b) A merged/longer AI prompt covers a main question -> WARN, not FAIL.
  const mergedText = `Before we begin, I would like to start with a broad question: ${item('q1').question} Also, ${item('q1-f1').question}`;
  const merged = makeRun({
    asked: [{ item: item('q1'), text: mergedText, raw: `${mergedText} ▍` }, { item: item('q2') }, { item: item('q3') }, { item: item('q4') }],
    prelude: [
      { at: 1, answerId: 'intro', raw: 'Hello. I am {{agent_name}}, your AI interviewer. How are you today?' },
      { at: 5, answerId: 'intro2', raw: "Perfect. I'm excited to learn about your experience and background. Just speak naturally at your own pace. We'll chat for about ten to fifteen minutes. Sounds good?" },
    ],
  });

  // (c) Q1, Q3, Q2, Q4 -> Q2 is warned (asked after Q3); Q3 is not blamed.
  const outOfOrder = makeRun({
    asked: [
      { item: item('q1'), at: 10 },
      { item: item('q3'), at: 20 },
      { item: item('q2'), at: 30 },
      { item: item('q4'), at: 40 },
    ],
  });

  // (d) The same scripted answer is spoken twice -> duplicate-answers WARN.
  const duplicate = makeRun({
    asked: normal,
    answerIds: ['q1', 'q1', 'q3', 'q4'],
  });

  // (e) A time warning is a reminder, not an unknown/dynamic question -> extra PASS.
  const reminder = makeRun({
    asked: [
      ...normal,
      { item: null, text: 'Just a reminder, we are nearing the end of the interview with approximately 5 minutes remaining, I will ask one more question.' },
    ],
  });

  // (f) Intent-only answers are informational, not a warning.
  const relevanceInfo = makeRun({
    asked: normal,
    answerSources: ['intent', 'intent', 'intent', 'intent'],
  });

  // (g) Generic/reuse answers are warned.
  const relevanceWarn = makeRun({
    asked: normal,
    answerSources: ['generic', 'reuse', 'matched', 'matched'],
  });

  // (h) Reuse/prelude turns are ignored by duplicate-answers.
  const duplicateReuse = makeRun({
    asked: normal,
    answerIds: ['q1', 'q1', 'q3', 'q4'],
    answerSources: ['reuse', 'prelude', 'matched', 'matched'],
  });

  return { noTranscript, merged, outOfOrder, duplicate, reminder, relevanceInfo, relevanceWarn, duplicateReuse };
}

function checkLengthBudget() {
  const script = JSON.parse(fs.readFileSync(path.join(__dirname, '../interview-script.json'), 'utf8'));
  const words = (t) => String(t || '').trim().split(/\s+/).filter(Boolean).length;
  const bad = [];
  (script.items || []).forEach((it) => {
    const cap = String(it.type || 'main').toLowerCase() === 'followup' ? 38 : 75;
    const n = words(it.answer);
    if (n > cap) bad.push(`${it.id}: ${n} words > ${cap}`);
  });
  (script.bank || []).forEach((it) => {
    const n = words(it.answer);
    if (n > 38) bad.push(`${it.id}: ${n} words > 38`);
  });
  const happyWords = [...(script.prelude || []), ...(script.items || [])].reduce((sum, it) => sum + words(it.answer), 0);
  const happySec = happyWords / 2.5;
  console.log(`\n== length budget`);
  console.log(`  happy-path audio estimate: ${happyWords} words / 2.5 per second = ${happySec.toFixed(1)}s (${(happySec / 60).toFixed(1)} min)`);
  bad.forEach((b) => console.log(`  FAIL ${b}`));
  if (!bad.length) console.log('  ok   every main/follow-up/bank answer is within its word cap');
  return { ok: bad.length === 0, bad, happyWords, happySec };
}

(async () => {
  const budget = checkLengthBudget();
  const good = verifyAndWrite('good', await runBot('good', SCENARIOS.good), botScript);
  const bad = verifyAndWrite('bad', await runBot('bad', SCENARIOS.bad), botScript);
  const ackRun = await runBot('acks', SCENARIOS.acks);
  const acks = verifyAndWrite('acks', ackRun, botScript);
  const segmentRun = await runBot('segments', SCENARIOS.segments, botScript);
  const fragmentRun = await runBot('fragment', SCENARIOS.fragment, botScript);
  const bigRun = await runBot('selection', selectionScenario, selectionScript);
  fs.mkdirSync(path.join(__dirname, '../reports/selftest-bot/selection'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '../reports/selftest-bot/selection/run.json'), JSON.stringify(bigRun, null, 2));
  const big = verifyAndWrite('selection', bigRun, selectionScript);
  const bubbleRun = await runBot('bubble', bubbleScenario, selectionScript);
  const bubble = verifyAndWrite('bubble', bubbleRun, selectionScript);
  const noneRun = await runBot('noCandidate', noCandidateScenario, selectionScript);
  const none = verifyAndWrite('noCandidate', noneRun, selectionScript);
  // Gate scenarios: short settle so the finished message is committed while the voice still lingers.
  const gateTiming = { aiSilenceMs: 300, aiMaxWaitMs: 8000, questionTimeoutMs: 10000 };
  const gateWaitRun = BREAK_GATE
    ? await runBot('gate-broken', gateWaitScenario, selectionScript, { settleMs: 200, gateBeforeSpeaking: noGate, cfg: { timing: gateTiming } })
    : await runBot('gate-wait', gateWaitScenario, selectionScript, { settleMs: 200, cfg: { timing: gateTiming } });
  const gateContinueRun = await runBot('gate-continue', gateContinueScenario, selectionScript, { settleMs: 200, cfg: { timing: gateTiming }, persona: personaStub(700) });
  const ackFallbackRun = await runBot('gate-ack-fallback', ackFallbackScenario, selectionScript, { settleMs: 200, cfg: { timing: { ...gateTiming, ackFallbackMs: 1500 } } });
  const gateDisabledRun = await runBot('gate-disabled', gateWaitScenario, selectionScript, { settleMs: 200, gateBeforeSpeaking: noGate, cfg: { timing: gateTiming } });
  const repeatRun = await runBot('repeat-keepalive', repeatKeepAliveScenario, repeatScript, { settleMs: 200, cfg: { timing: { ...gateTiming, ackFallbackMs: 1500 } } });
  const keepAliveCalls = [];
  const keepAliveRun = await runBot('keepalive-during-prep', keepAliveKeepScenario, repeatScript, { settleMs: 200, cfg: { timing: gateTiming }, persona: personaStub(700, keepAliveCalls) });
  const keepAliveDiscardRun = await runBot('keepalive-negative-control', keepAliveKeepScenario, repeatScript, { settleMs: 200, cfg: { timing: gateTiming }, persona: personaStub(700), discardOnContinue: true });
  const cacheCalls = [];
  const cacheRun = await runBot('cache-reask', cacheReaskScenario, repeatScript, { settleMs: 200, cfg: { timing: gateTiming }, persona: personaStub(700, cacheCalls) });
  const transcriptVanishRun = await runBot('transcript-vanish', transcriptVanishScenario, selectionScript, { settleMs: 200, cfg: { timing: gateTiming } });
  const energyHealthyRun = await runBot('energy-healthy', energyHealthyScenario, selectionScript, { settleMs: 200, cfg: { timing: gateTiming } });
  const gateWaitTurn = gateWaitRun.turns[0];
  const continueTexts = gateContinueRun.asked.map((a) => a.text);
  const continueEvent = gateContinueRun.events.find((e) => e.type === 'ai-continued');
  const waitOverlap = activeOverlaps(gateWaitRun.uiTrace);
  const continueOverlap = activeOverlaps(gateContinueRun.uiTrace);
  const ackOverlap = activeOverlaps(ackFallbackRun.uiTrace);
  const disabledOverlap = activeOverlaps(gateDisabledRun.uiTrace);
  const edge = Object.entries(scenarios()).map(([name, runLog]) => verifyAndWrite(name, runLog));
  const all = [good, bad, acks, big, bubble, none, ...edge];
  for (const r of all) {
    console.log(`\n== ${r.name} -> ${r.result.verdict.toUpperCase()}   (${r.file})`);
    r.result.checks.forEach((c) => console.log(`  [${c.status.padEnd(4)}] ${c.title}: ${c.detail}`));
  }

  const st = (r, id) => {
    const c = r.result.checks.find((x) => x.id === id);
    return c ? c.status : 'missing';
  };
  const byName = Object.fromEntries(all.map((r) => [r.name, r]));
  const row = (r, id) => r.result.questions.rows.find((q) => q.id === id);
  const turnFor = (run, text) => run.turns.find((t) => t.question === text);
  const noticeTurns = bigRun.turns.filter((t) => t.question === 'What is your notice period?');
  const paraphrase = turnFor(bigRun, 'Could you explain what causes unstable Playwright tests in your experience?');
  const waitTurn = turnFor(bigRun, 'How do you handle waits and retries in your tests?');
  const unknownTurn = turnFor(bigRun, 'What is your favourite programming language and why?');
  const teamTurn = turnFor(bigRun, 'Describe a time you collaborated with developers on a release.');
  const hmmTurn = turnFor(bigRun, 'Hmm?');
  const splitTurn = turnFor(bigRun, 'What is your greatest strength?');
  const reminderTurn = bigRun.turns.find((t) => /minutes remaining|nearing the end/i.test(t.question));
  const messagesSeen = bigRun.asked.length + bigRun.events.filter((e) => e.type === 'reminder' || e.type === 'outro').length;
  const familyFile = writeQaReport(path.join(__dirname, '../reports/selftest-bot/model-family'), {
    run: good.run, result: good.result, expected: botScript.items,
    meta: {
      origin: 'https://mock.local (mock interview)', script: botScript, scriptPath: '(selftest in-memory)', thresholds: cfg.thresholds,
      persona: { model: 'openai/gpt-4o-mini' },
      eval: { status: 'pass', judge: { model: 'openai/gpt-4o' } },
    },
  });
  const familyHtml = fs.readFileSync(familyFile, 'utf8');
  console.log('\n== pre-speak gate (mock audio)');
  if (BREAK_GATE) console.log('  !! SELFTEST_BREAK_GATE=1: gate disabled for the gate-wait scenario (negative control)');
  console.log(`  gate-wait: turn=${gateWaitTurn ? gateWaitTurn.question : 'none'} reason=${gateWaitTurn && gateWaitTurn.gate.reason} waitedMs=${gateWaitTurn && gateWaitTurn.gate.waitedMs} captureToSpeakMs=${gateWaitTurn && gateWaitTurn.captureToSpeakMs}`);
  console.log(`  gate-continue: asked=${JSON.stringify(continueTexts)} turns=${gateContinueRun.turns.length} speaks=${gateContinueRun.uiTrace ? gateContinueRun.uiTrace.speaks.length : 'no-trace'} ai-continued=${continueEvent ? continueEvent.question : 'none'}`);
  console.log(`  gate-ack-fallback: turns=${ackFallbackRun.turns.length} fromAckFallback=${ackFallbackRun.turns[0] && ackFallbackRun.turns[0].fromAckFallback} ended=${ackFallbackRun.ended}`);
  const repeatPrelude = repeatRun.prelude.filter((p) => p.answerId === 'still-there');
  const repeatAskedTexts = repeatRun.asked.map((a) => a.text);
  console.log(`  repeat-keepalive: still-there preludes=${repeatPrelude.length} asked=${JSON.stringify(repeatAskedTexts)} turns=${repeatRun.turns.length} ended=${repeatRun.ended}`);
  const keepAlivePrelude = keepAliveRun.prelude.filter((p) => p.answerId === 'still-there');
  const keepAliveTurn = keepAliveRun.turns[0];
  const keepAliveBefore = keepAlivePrelude.length === 1 && !!keepAliveTurn
    && keepAlivePrelude[0].speakStartedAt <= keepAliveTurn.speakStartedAt;
  const keepAliveSpeaks = keepAliveRun.uiTrace ? keepAliveRun.uiTrace.speaks.length : -1;
  console.log(`  keepalive-during-prep: preludes=${keepAlivePrelude.length} turns=${keepAliveRun.turns.length} speaks=${keepAliveSpeaks} personaCalls=${keepAliveCalls.length} preludeBeforeAnswer=${keepAliveBefore} ended=${keepAliveRun.ended}`);
  console.log(`  keepalive-negative-control: turns=${keepAliveDiscardRun.turns.length} preludes=${keepAliveDiscardRun.prelude.length} ended=${keepAliveDiscardRun.ended}`);
  const cacheTurns = cacheRun.personaTurns || [];
  console.log(`  cache-reask: asked=${JSON.stringify(cacheRun.asked.map((a) => a.text))} turns=${cacheRun.turns.length} personaCalls=${cacheCalls.length} cached=${JSON.stringify(cacheTurns.map((p) => !!p.cached))}`);
  console.log(`  transcript-vanish: source=${transcriptVanishRun.transcriptSource} turns=${transcriptVanishRun.turns.length} texts=${transcriptVanishRun.turns.map((t) => (t.transcriptText || '').slice(0, 28)).join(' | ')}`);
  console.log(`  energy-healthy: heard=${energyHealthyRun.inboundEnergy.heard}/${energyHealthyRun.inboundEnergy.messages} changed=${energyHealthyRun.inboundEnergy.changed} flat=${!!energyHealthyRun.events.find((e) => e.type === 'audio-probe-flat')}`);
  console.log(`  overlaps (${BREAK_GATE ? 'BROKEN gate' : 'real gates'}) wait=${waitOverlap.count} continue=${continueOverlap.count} ack=${ackOverlap.count}`);
  console.log(`  overlaps (gate disabled) ${disabledOverlap.count}`);

  const checks = [
    ['length budget', budget.ok],
    ['good PASS', good.result.verdict === 'pass'],
    ['bad FAIL', bad.result.verdict === 'fail'],
    ['bad questions FAIL', st(bad, 'questions') === 'fail'],
    ['bad answers FAIL', st(bad, 'answers') === 'fail'],
    ['bad coverage FAIL', st(bad, 'coverage') === 'fail'],
    ['acknowledgements ignored (not answered)', ackRun.turns.length === 4 && ackRun.asked.length === 4 && ackRun.events.filter((e) => e.type === 'ack').length >= 3 && acks.result.verdict === 'pass'],
    ['segmented long message captured whole (one turn)', segmentRun.turns.length === 2 && segmentRun.asked.length === 2
      && segmentRun.asked[1].text === 'Can you tell me more about the reusable helpers you built and what specific problems they solved?'],
    ['short incomplete fragment is not answered', fragmentRun.turns.length === 1 && fragmentRun.asked.length === 1
      && fragmentRun.asked[0].text === botScript.items[0].question],
    ['no-transcript answers SKIP', st(byName.noTranscript, 'answers') === 'skip'],
    ['no-transcript verdict INCONCLUSIVE', byName.noTranscript.result.verdict === 'inconclusive'],
    ['merged question WARN (not FAIL)', st(byName.merged, 'questions') === 'warn' && row(byName.merged, 'q1').status === 'warn'],
    ['out-of-order warns Q2', row(byName.outOfOrder, 'q2').status === 'warn'],
    ['out-of-order does not blame Q3', row(byName.outOfOrder, 'q3').status === 'pass'],
    ['out-of-order note names both', /Q2 asked at .*Q3 \(configured later\) was asked earlier/.test(row(byName.outOfOrder, 'q2').note)],
    ['duplicate-answers WARN', st(byName.duplicate, 'duplicate-answers') === 'warn'],
    ['duplicate-answers ignores reuse/prelude', st(byName.duplicateReuse, 'duplicate-answers') === 'pass'],
    ['reminder extra PASS', st(byName.reminder, 'extra') === 'pass'],
    ['reminder classified', byName.reminder.result.questions.unexpected.some((u) => u.kind === 'reminder')],
    ['relevance SKIP when no answerSource', st(byName.noTranscript, 'relevance') === 'skip'],
    ['relevance info on intent', st(byName.relevanceInfo, 'relevance') === 'info'],
    ['relevance WARN on generic/reuse', st(byName.relevanceWarn, 'relevance') === 'warn'],
    ['paraphrased question -> right scripted answer', paraphrase && paraphrase.answerId === 'flaky' && paraphrase.answerSource === 'matched'],
    ['wait/retry -> wait-strategies', waitTurn && waitTurn.answerId === 'wait-strategies' && waitTurn.answerSource === 'intent'],
    ['unknown question -> generic', unknownTurn && unknownTurn.answerSource === 'generic' && unknownTurn.answerId === 'generic-1'],
    ['re-ask -> reuse', noticeTurns[1] && noticeTurns[1].answerSource === 'reuse' && noticeTurns[1].answerId === 'notice'],
    ['second re-ask -> as-mentioned', noticeTurns[2] && noticeTurns[2].answerId === 'as-mentioned'],
    ['different question never reuses', teamTurn && teamTurn.answerSource !== 'reuse' && teamTurn.answerId === 'team'],
    ['reminder not answered', !!bigRun.events.find((e) => e.type === 'reminder') && !reminderTurn],
    ['re-ask regex: bare "again" not matched', !/circle back|let me ask (more )?directly|refocus|once more|repeat (that|the question)/i.test('Could you prevent it from happening again?')],
    ['12-message interview processed', messagesSeen === 12],
    ['bubble removal ends a turn', bubbleRun.ended === 'done' && bubbleRun.turns.length === 1 && bubbleRun.turns[0].question === 'What is your notice period?'],
    ['prelude recorded', bubbleRun.prelude.length === 1 && bubbleRun.prelude[0].answerId === 'intro'],
    ['gate trace fields present on turns', good.run.turns.every((t) => t.gate && typeof t.gate.reason === 'string' && typeof t.captureToSpeakMs === 'number' && typeof t.finalTextRefreshed === 'boolean')],
    ['gate reason is gates-passed on a settled mock', good.run.turns.every((t) => t.gate.reason === 'gates-passed')],
    ['gate: waits out a 1s voice that lingers after the bubble is gone', !!gateWaitTurn && gateWaitTurn.gate.reason === 'gates-passed' && gateWaitTurn.gate.waitedMs >= 800 && gateWaitTurn.captureToSpeakMs >= 800],
    ['gate: ai-continued discards the prepared answer (nothing spoken, question not marked answered)', gateContinueRun.asked.length === 1 && gateContinueRun.turns.length === 1 && continueTexts[0] === 'What is your greatest strength?' && !!continueEvent && !!gateContinueRun.uiTrace && gateContinueRun.uiTrace.speaks.length === 1],
    ['gate: ignored acknowledgement answered via ack fallback', ackFallbackRun.turns.length === 1 && ackFallbackRun.turns[0].fromAckFallback === true && ackFallbackRun.asked[0].fromAckFallback === true && ackFallbackRun.ended === 'done'],
    ['gate: never speaks while AI audio or bubble is active', waitOverlap.count === 0 && continueOverlap.count === 0 && ackOverlap.count === 0],
    ['gate: negative control (gate disabled) does overlap, so the assertion can fail', disabledOverlap.count > 0],
    ['keep-alive: repeated "Are you still there?" spoken as the prelude each time, never answered', repeatPrelude.length === 2 && repeatRun.asked.length === 1 && repeatAskedTexts[0] === 'What is your notice period?' && repeatRun.turns.length === 1],
    ['outro: ends the run instead of ack-fallback answering it', repeatRun.ended === 'done' && !repeatAskedTexts.some((t) => /reached the end|hiring team|participation/i.test(t))],
    ['keep-alive while preparing: prelude spoken first, then the same answer exactly once', !!keepAliveTurn && keepAliveTurn.question === gateQuestion && keepAliveRun.turns.length === 1 && keepAlivePrelude.length === 1 && keepAliveBefore && keepAliveCalls.length === 1 && keepAliveSpeaks === 2],
    ['keep-alive while preparing: negative control (discardOnContinue) drops the answer, so the assertion can fail', keepAliveDiscardRun.turns.length === 0],
    ['one model call per question: re-ask of a discarded question reuses the prepared answer', cacheCalls.length === 2 && cacheRun.turns.length === 2 && cacheTurns.length === 2 && cacheTurns[1].cached === true],
    ['inbound energy audit: flat probe becomes a run-level warning', !!good.run.inboundEnergy && good.run.inboundEnergy.changed === false && good.run.events.some((e) => e.type === 'audio-probe-flat')],
    ['inbound energy audit: real probe change is reported', !!gateWaitRun.inboundEnergy && gateWaitRun.inboundEnergy.changed === true && gateWaitRun.inboundEnergy.heard >= 1],
    ['transcript panel vanishing at done still yields transcriptSource ui', transcriptVanishRun.transcriptSource === 'ui' && transcriptVanishRun.turns.length === 3 && transcriptVanishRun.turns.every((t) => t.transcriptText && t.transcriptText.length > 0)],
    ['healthy probe that heard AI voice does not warn flat', energyHealthyRun.inboundEnergy.heard === 3 && energyHealthyRun.inboundEnergy.changed === true && !energyHealthyRun.events.some((e) => e.type === 'audio-probe-flat')],
    ['one-word AI reply', hmmTurn && hmmTurn.answerId === 'hmm'],
    ['split candidate lines joined', splitTurn && /careful and persistent/.test(splitTurn.transcriptText) && /check evidence/.test(splitTurn.transcriptText)],
    ['transcriptSource ui with candidate lines', bigRun.transcriptSource === 'ui'],
    ['transcriptSource none without candidate lines', noneRun.transcriptSource === 'none'],
    ['asked entries keep raw text', bigRun.asked.every((a) => a.raw)],
    ['cleanQuestion strips em-dash preamble', base.cleanQuestion("Got it, thanks for that. Next question — are you able to work onsite in Asia, or willing to relocate?") === 'are you able to work onsite in Asia, or willing to relocate?'],
    ['cleanQuestion keeps a multi-sentence question', base.cleanQuestion("Excellent. That works perfectly for this role. Now, I'd like to hear about your technical experience. Can you describe a recent project where you used Java? What challenges did you face?") === 'Can you describe a recent project where you used Java? What challenges did you face?'],
    ['cleanQuestion strips an And connector', base.cleanQuestion('Understood. And how did you ensure code quality?') === 'how did you ensure code quality?'],
    ['cleanQuestion keeps the intro prelude', base.cleanQuestion("Perfect. I'm excited to learn about your experience and background. Just speak naturally at your own pace. We'll chat for about ten to fifteen minutes. Sounds good?") === 'Sounds good?'],
    ['cleanQuestion strips a comma lead-in', base.cleanQuestion('For this role, what is your notice period?') === 'what is your notice period?'],
    ['model family parsed from vendor', modelFamily('openai/gpt-4o-mini') === 'openai' && modelFamily('anthropic/claude-3.5') === 'anthropic'],
    ['same-family persona/judge warns', !!personaJudgeWarning('openai/gpt-4o-mini', 'openai/gpt-4o')],
    ['different-family persona/judge does not warn', personaJudgeWarning('openai/gpt-4o-mini', 'anthropic/claude-3.5') === null],
    ['combined report warns on same model family', /blind spots/i.test(familyHtml)],
  ];
  let ok = true;
  checks.forEach(([label, pass]) => { if (!pass) ok = false; console.log(`  ${pass ? 'ok  ' : 'FAIL'} ${label}`); });
  console.log(ok
    ? '\nBOT SELFTEST OK: passes a correct interview, ignores acknowledgements, catches wrong/missing question and a garbled answer, selects answers by meaning, and covers re-asks, reminders, transcript capture, no-transcript, merged, out-of-order and duplicate cases.'
    : '\nBOT SELFTEST FAILED');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
