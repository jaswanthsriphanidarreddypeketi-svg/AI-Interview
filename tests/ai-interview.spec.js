// Takes a full AI interview as a bot candidate, then verifies questions + recorded answers.
//   INTERVIEW_URL="https://test.hellonova.io/<test-invite>" npm run interview
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { installVoice, speak } = require('../src/voice');
const { installMonitor, startSampler, collectFinal, waitForConnected } = require('../src/monitor');
const { advanceToInterview, FULLSCREEN_SHIM } = require('../src/flow/advance');
const { installChatCapture } = require('../src/qa/chat-capture');
const { runInterviewBot } = require('../src/qa/bot');
const { verifyRun } = require('../src/qa/verify');
const { analyze } = require('../src/analysis/analyze');
const { writeReport } = require('../src/report/html');
const { writeQaReport } = require('../src/report/qa-report');
const { createPersonaAgent, personaApiKey, loadPersona, buildConversation, writeConversation, writeCandidateLog } = require('../src/persona');
const cfg = require('../src/config/interview.config');

const URL_ = process.env.INTERVIEW_URL;
const SCRIPT = path.resolve(process.env.INTERVIEW_SCRIPT || 'interview-script.json');

test('bot candidate completes the AI interview and answers are verified', async ({ browser }, testInfo) => {
  test.setTimeout(30 * 60 * 1000);
  test.skip(!URL_, 'Set INTERVIEW_URL to a dedicated test invite.');
  test.skip(!fs.existsSync(SCRIPT), `Create ${SCRIPT} (copy interview-script.example.json) and generate the answer audio.`);
  const script = JSON.parse(fs.readFileSync(SCRIPT, 'utf8'));
  const answersDir = path.resolve(process.env.ANSWERS_DIR || 'fixtures/answers');

  // Opt-in only. With PERSONA_ENABLED unset the bot path and reports are unchanged.
  const personaEnabled = process.env.PERSONA_ENABLED === '1';
  const personaReplay = process.env.PERSONA_REPLAY === '1';
  if (personaEnabled && !personaReplay && !personaApiKey()) {
    test.skip(true, 'PERSONA_ENABLED=1 needs PERSONA_OPENROUTER_API_KEY (or OPENROUTER_API_KEY), or PERSONA_REPLAY=1 with a populated cache.');
  }
  let personaAgent = null;
  if (personaEnabled) {
    const persona = loadPersona(process.env.PERSONA_FILE || process.env.PERSONA_ID || 'riley-chen');
    personaAgent = createPersonaAgent({ persona, replay: personaReplay, log: (m) => console.log(`[persona] ${m}`) });
    console.log(`[persona] id=${persona.id} model=${personaAgent.meta().model} replay=${personaReplay}`);
  }

  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 720 } });
  await context.addInitScript({ content: FULLSCREEN_SHIM }); // the site waits for fullscreen before joining
  await installVoice(context);    // 1st: replaces the mic so we can speak per turn
  await installMonitor(context);  // 2nd: WebRTC health sidecar
  await installChatCapture(context, cfg.selectors.question); // 3rd: read the AI bubble while it is on screen
  const page = await context.newPage();
  await page.goto(URL_, { waitUntil: 'domcontentloaded' });

  if (cfg.beforeStart) await cfg.beforeStart({ page, speak: (f) => speak(page, path.join(answersDir, f)) });
  const started = Date.now();
  const reached = await advanceToInterview(page, { timeoutMs: 120000, log: (m) => console.log(`[flow] ${m}`) });
  console.log(`[flow] preflight ${reached ? 'reached the interview' : 'did not reach the interview'}`);
  const connected = await Promise.race([
    waitForConnected(page, 2000),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15000)),
  ]);
  const connectedWithinMs = typeof connected === 'number' ? Date.now() - started : null;
  console.log(`[flow] connected: ${connectedWithinMs === null ? 'no' : `yes (${Math.round(connectedWithinMs / 1000)}s)`}`);
  if (connectedWithinMs === null) await page.screenshot({ path: testInfo.outputPath('stuck-before-interview.png') });
  expect(connectedWithinMs, advanceToInterview.lastError() || 'never reached the interview (see screenshot + selectors in src/flow/advance.js)').not.toBeNull();

  const sampler = startSampler(page, 5000);
  const run = await runInterviewBot(page, cfg, script, {
    answersDir, screenshot: (n) => page.screenshot({ path: testInfo.outputPath(`${n}.png`) }).catch(() => {}),
    ...(personaAgent ? { persona: personaAgent } : {}),
  });

  let stored = null;
  if (cfg.fetchStoredResult) { try { stored = await cfg.fetchStoredResult({ page, context, run }); } catch (e) { console.log('fetchStoredResult failed:', e.message); } }

  const samples = await sampler.stop();
  const final = await collectFinal(page).catch(() => ({ events: [], tracks: [], recorders: [], pcStates: [] }));
  const version = browser.version();
  await context.close();

  const dir = path.join(process.cwd(), 'reports', `interview-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const origin = new URL(URL_).origin; // never write the invite token
  let personaFiles = null;
  if (personaAgent) {
    const personaMeta = personaAgent.meta();
    personaFiles = {
      conversation: writeConversation(path.join(dir, 'conversation.json'), buildConversation({ run, script, cfg })),
      candidateLog: writeCandidateLog(path.join(dir, 'candidate-log.json'), {
        run,
        personaId: personaMeta.id,
        model: personaMeta.model,
        softMs: personaMeta.softMs,
        hardMs: personaMeta.hardMs,
        replay: personaMeta.replay,
        origin,
        startedAt: new Date(started).toISOString(),
      }),
    };
    console.log(`Persona conversation: ${personaFiles.conversation}`);
    console.log(`Persona log:          ${personaFiles.candidateLog}`);
  }
  const perf = analyze(samples.length > 1 ? samples : [{ t: 0, pcs: [] }, { t: 1, pcs: [] }], final, { connectedWithinMs }, { expect: { videoOut: false } });
  writeReport(dir, [{ candidate: 'bot-candidate', analysis: perf, final, browser: version, origin }], { title: 'WebRTC health during the interview', durationSec: run.durationSec });
  fs.renameSync(path.join(dir, 'report.html'), path.join(dir, 'webrtc-report.html'));
  const result = verifyRun({ expected: script.items, run, stored, thresholds: cfg.thresholds, cfg });
  let evalData = null;
  try {
    evalData = JSON.parse(fs.readFileSync(path.join(dir, 'eval.json'), 'utf8'));
  } catch { /* no eval.json yet */ }
  const file = writeQaReport(dir, {
    run, result, expected: script.items,
    meta: { origin, perfReport: 'webrtc-report.html', script, scriptPath: SCRIPT, thresholds: cfg.thresholds, ...(personaAgent ? { persona: personaAgent.meta(), eval: evalData } : { eval: evalData }) },
  });
  await testInfo.attach('interview-report', { path: file, contentType: 'text/html' });
  const evalFile = path.join(dir, 'eval-report.html');
  if (fs.existsSync(evalFile)) {
    await testInfo.attach('eval-report', { path: evalFile, contentType: 'text/html' });
  }
  console.log(`\nVerdict: ${result.verdict.toUpperCase()}\nReport:  ${file}${evalData ? `\nEval report: ${evalFile}` : ''}`);

  const failing = result.checks.filter((c) => c.status === 'fail').map((c) => `${c.title} – ${c.detail}`);
  if (result.verdict === 'inconclusive' && process.env.ALLOW_INCONCLUSIVE !== '1') {
    failing.push('Verdict is inconclusive: the run did not verify answer fidelity. Set ALLOW_INCONCLUSIVE=1 to allow this.');
  }
  expect.soft(failing, failing.join('\n')).toEqual([]);
});
