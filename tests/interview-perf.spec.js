// Performance probe for an AI interview link.
//   INTERVIEW_URL="https://test.hellonova.io/..." npx playwright test
// Several candidates at once (each needs its OWN valid invite if links are single-use):
//   INTERVIEW_URLS="url1,url2,url3" npx playwright test
const path = require('path');
const { test, expect } = require('@playwright/test');
const { installMonitor, waitForConnected, sampleFor, collectFinal } = require('../src/monitor');
const { advanceToInterview, endInterview } = require('../src/flow/advance');
const { analyze } = require('../src/analysis/analyze');
const { writeReport } = require('../src/report/html');

const urls = (process.env.INTERVIEW_URLS || process.env.INTERVIEW_URL || '').split(',').map((s) => s.trim()).filter(Boolean);
const CANDIDATES = Math.max(Number(process.env.CANDIDATES || 1), urls.length);
const DURATION_SEC = Number(process.env.DURATION_SEC || 60);
const INTERVAL_SEC = Number(process.env.INTERVAL_SEC || 2);
const SETUP_TIMEOUT_MS = Number(process.env.SETUP_TIMEOUT_SEC || 90) * 1000;
const flag = (v) => v === '1' || v === 'true';

const thresholdOverrides = {
  expect: {
    ...(process.env.EXPECT_VIDEO_IN !== undefined && { videoIn: flag(process.env.EXPECT_VIDEO_IN) }),
    ...(process.env.EXPECT_AI_AUDIO !== undefined && { aiAudioIn: flag(process.env.EXPECT_AI_AUDIO) }),
    ...(process.env.EXPECT_VIDEO_OUT !== undefined && { videoOut: flag(process.env.EXPECT_VIDEO_OUT) }),
  },
};

async function runCandidate(browser, i, testInfo) {
  const url = urls[i % urls.length];
  const context = await browser.newContext({ permissions: ['camera', 'microphone'], viewport: { width: 1280, height: 720 } });
  await installMonitor(context); // BEFORE goto
  const page = await context.newPage();
  const name = `candidate-${i + 1}`;
  const log = (m) => console.log(`[${name}] ${m}`);

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  const started = Date.now();
  await advanceToInterview(page, { timeoutMs: SETUP_TIMEOUT_MS, log });
  const connectedWithinMs = await waitForConnected(page, 2000).then((v) => (v === null ? null : Date.now() - started));
  if (connectedWithinMs === null) {
    await page.screenshot({ path: testInfo.outputPath(`${name}-stuck.png`) }).catch(() => {});
    log('never connected - screenshot saved to test output');
  }

  const samples = connectedWithinMs === null ? [{ ts: Date.now(), t: 0, pcs: [] }, { ts: Date.now(), t: 1, pcs: [] }]
    : await sampleFor(page, DURATION_SEC * 1000, INTERVAL_SEC * 1000, (s) => log(`sample @${Math.round(s.t / 1000)}s`));

  const ended = connectedWithinMs !== null && await endInterview(page, process.env.END_BUTTON_REGEX);
  const final = await collectFinal(page).catch(() => ({ events: [], tracks: [], recorders: [], pcStates: [] }));
  const version = browser.version();
  await context.close();

  const analysis = analyze(samples, final, { connectedWithinMs, cleanup: ended }, thresholdOverrides);
  return { candidate: name, analysis, final, browser: version, origin: new URL(url).origin }; // origin only: invite tokens never reach the report
}

test(`WebRTC performance of interview link (${CANDIDATES} candidate${CANDIDATES > 1 ? 's' : ''})`, async ({ browser }, testInfo) => {
  test.skip(!urls.length, 'Set INTERVIEW_URL (or INTERVIEW_URLS) to run this test.');
  const results = await Promise.all(Array.from({ length: CANDIDATES }, (_, i) => runCandidate(browser, i, testInfo)));

  const dir = path.join(process.cwd(), 'reports', new Date().toISOString().replace(/[:.]/g, '-'));
  const file = writeReport(dir, results, { title: 'HelloNova interview link – WebRTC performance', durationSec: DURATION_SEC });
  await testInfo.attach('webrtc-report', { path: file, contentType: 'text/html' });
  await testInfo.attach('webrtc-data', { path: path.join(dir, 'data.json'), contentType: 'application/json' });
  console.log(`\nReport: ${file}`);

  for (const r of results) {
    const failing = r.analysis.checks.filter((c) => c.status === 'fail').map((c) => c.title);
    expect.soft(failing, `${r.candidate} failed: ${failing.join('; ')}`).toEqual([]);
  }
});
