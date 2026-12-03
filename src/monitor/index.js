const fs = require('fs');
const path = require('path');

const HOOK = fs.readFileSync(path.join(__dirname, 'page-hook.js'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Call BEFORE the first page.goto so the hook exists when the app builds its peer connection. */
async function installMonitor(context) {
  await context.addInitScript({ content: HOOK });
}

/** Resolves with ms waited, or null on timeout. Survives page navigations. */
async function waitForConnected(page, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await page.evaluate(() => !!(window.__nova && window.__nova.connected())).catch(() => false);
    if (ok) return Date.now() - start;
    await sleep(250);
  }
  return null;
}

/** Take a stats snapshot every intervalMs for durationMs. */
async function sampleFor(page, durationMs, intervalMs, onSample) {
  const t0 = Date.now();
  const samples = [];
  while (true) {
    const s = await page.evaluate(() => window.__nova.stats());
    s.t = Date.now() - t0; // node-side clock, ms since sampling began
    samples.push(s);
    if (onSample) onSample(s);
    if (Date.now() - t0 >= durationMs) break;
    await sleep(intervalMs);
  }
  return samples;
}

/** Background sampler for long runs: call stop() to get the samples. */
function startSampler(page, intervalMs) {
  const t0 = Date.now(); const samples = []; let running = true;
  const loop = (async () => {
    while (running) {
      const s = await page.evaluate(() => window.__nova && window.__nova.stats()).catch(() => null);
      if (s) { s.t = Date.now() - t0; samples.push(s); }
      await sleep(intervalMs);
    }
  })();
  return { async stop() { running = false; await loop; return samples; } };
}

async function collectFinal(page) {
  return page.evaluate(() => ({
    events: window.__nova.events(),
    tracks: window.__nova.tracks(),
    recorders: window.__nova.recorders(),
    pcStates: window.__nova.pcStates(),
  }));
}

module.exports = { installMonitor, waitForConnected, sampleFor, startSampler, collectFinal, sleep };
