// Proves the monitor + analysis work WITHOUT touching your app: a local loopback WebRTC call.
//   node scripts/selftest.js
const fs = require('fs');
const path = require('path');
let chromium;
try { ({ chromium } = require('@playwright/test')); } catch { ({ chromium } = require('playwright')); }
const { installMonitor, waitForConnected, sampleFor, collectFinal, sleep } = require('../src/monitor');
const { analyze } = require('../src/analysis/analyze');
const { writeReport } = require('../src/report/html');

const HTML = fs.readFileSync(path.join(__dirname, '../fixtures/loopback.html'), 'utf8');
const ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--disable-features=WebRtcHideLocalIpsWithMdns'];

async function run(name, query, seconds) {
  const browser = await chromium.launch({ args: ARGS });
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  await installMonitor(context);
  await context.route('https://selftest.local/**', (r) => r.fulfill({ body: HTML, contentType: 'text/html' }));
  const page = await context.newPage();
  await page.goto(`https://selftest.local/${query}`);
  const connectedWithinMs = await waitForConnected(page, 15000);
  const samples = await sampleFor(page, seconds * 1000, 1000);
  await page.evaluate(() => window.__leave());
  await sleep(500);
  const final = await collectFinal(page);
  const version = browser.version();
  await browser.close();
  const analysis = analyze(samples, final, { connectedWithinMs, cleanup: true });
  return { candidate: name, analysis, final, browser: version, origin: 'https://selftest.local (loopback)' };
}

(async () => {
  const good = await run('loopback-audio+video', '', 12);
  const noVideo = await run('loopback-audio-only (expected to FAIL video)', '?novideo=1', 8);
  for (const r of [good, noVideo]) {
    console.log(`\n== ${r.candidate} -> ${r.analysis.verdict.toUpperCase()}`);
    r.analysis.checks.forEach((c) => console.log(`  [${c.status.padEnd(4)}] ${c.title}: ${c.detail}`));
  }
  const out = writeReport(path.join(__dirname, '../reports/selftest'), [good, noVideo], { title: 'Self-test (local loopback)', durationSec: 12 });
  console.log('\nReport:', out);
  const ok = good.analysis.checks.find((c) => c.id === 'videoOut').status === 'pass'
    && noVideo.analysis.checks.find((c) => c.id === 'videoOut').status === 'fail'
    && good.analysis.checks.find((c) => c.id === 'cleanup').status === 'pass';
  console.log(ok ? '\nSELFTEST OK: detects flowing media, detects missing video, detects clean teardown.' : '\nSELFTEST FAILED');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
