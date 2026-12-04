// GENERIC preflight walker. It repeatedly clicks the first visible, enabled button that matches
// one of the patterns, until the WebRTC peer connection is connected (or time runs out).
// It exists so the sample runs out-of-the-box. For real suites, REPLACE it with your page objects
// from nova-automation-testing (consent -> mic check -> camera check -> start interview).
const { sleep } = require('../monitor');

const DEFAULT_BUTTONS = [/start interview|begin interview|join interview/i, /^(i agree|accept|allow)/i, /^(continue|next|proceed)/i, /^(start|begin|join)( the)?( ai)?( video| audio)?( interview)?/i];

// Headless Chromium cannot take the window fullscreen, and the interview waits for it.
// This shim makes requestFullscreen() succeed so the preflight can finish under automation.
const FULLSCREEN_SHIM = `(() => {
  let el = null;
  const fire = () => document.dispatchEvent(new Event('fullscreenchange'));
  Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => true, configurable: true });
  Object.defineProperty(Document.prototype, 'webkitFullscreenEnabled', { get: () => true, configurable: true });
  Object.defineProperty(Document.prototype, 'fullscreenElement', { get: () => el, configurable: true });
  Object.defineProperty(Document.prototype, 'webkitFullscreenElement', { get: () => el, configurable: true });
  Element.prototype.requestFullscreen = function () { el = this; fire(); return Promise.resolve(); };
  Element.prototype.webkitRequestFullscreen = Element.prototype.requestFullscreen;
  Document.prototype.exitFullscreen = function () { el = null; fire(); return Promise.resolve(); };
})();`;

/** Await a page call, but never let a stuck browser call freeze the preflight loop. */
function guard(promise, ms, label, log) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { log(`WARN: ${label} did not respond within ${ms}ms`); resolve(undefined); }, ms);
  });
  return Promise.race([promise.catch(() => undefined), timeout]).finally(() => clearTimeout(timer));
}

let lastError = '';

async function advanceToInterview(page, { timeoutMs = 90000, buttons = DEFAULT_BUTTONS, log = () => {} } = {}) {
  lastError = '';
  const start = Date.now();
  const fullscreen = /start fullscreen|enter fullscreen|go fullscreen|allow fullscreen/i;
  const playAudio = /play (the )?(test )?(audio|sound)|play audio/i;
  await guard(page.bringToFront(), 3000, 'bring to front', log); // fullscreen requests are refused when the window is in the background

  const connected = () => guard(page.evaluate(() => !!(window.__nova && window.__nova.connected())), 5000, 'connected check', log);
  let lastNote = 0;
  let startRejected = '';

  // A test invite can be consumed (the app keeps showing Start but silently rejects it).
  // Surface the API answer instead of clicking the same button for two minutes.
  page.on('response', async (res) => {
    if (!/\/interviews\/livekit\/start\b/.test(res.url())) return;
    try {
      const body = await res.json();
      if (body && body.status === 'limit_reached') {
        startRejected = body.message || 'interview limit reached';
      }
    } catch { /* not JSON */ }
  });

  while (Date.now() - start < timeoutMs) {
    if (startRejected) {
      lastError = `the app rejected start: ${startRejected}. Use a fresh/dedicated test invite.`;
      log(`ERROR: ${lastError}`);
      return false;
    }
    if (await connected()) return true;

    // Fullscreen prompt shown after Start Interview.
    const fsBtn = page.getByRole('button', { name: fullscreen }).first();
    if (await guard(fsBtn.isVisible(), 3000, 'fullscreen visible', log) && await guard(fsBtn.isEnabled(), 3000, 'fullscreen enabled', log)) {
      log('clicking fullscreen prompt');
      await guard(fsBtn.click({ timeout: 3000 }), 5000, 'fullscreen click', log);
      await sleep(1000);
      continue;
    }

    const boxes = [];
    for (const cb of (await guard(page.getByRole('checkbox').all(), 5000, 'checkbox list', log)) || []) {
      boxes.push({
        cb,
        visible: await guard(cb.isVisible(), 3000, 'checkbox visible', log),
        checked: await guard(cb.isChecked(), 3000, 'checkbox checked', log),
        disabled: await guard(cb.isDisabled(), 3000, 'checkbox disabled', log),
      });
    }
    const visible = boxes.filter((b) => b.visible);

    // The speaker confirmation stays disabled until the test sound is played.
    if (visible.some((b) => b.disabled)) {
      const play = page.getByRole('button', { name: playAudio }).first();
      if (await guard(play.isVisible(), 3000, 'play audio visible', log) && await guard(play.isEnabled(), 3000, 'play audio enabled', log)) {
        log('clicking play audio');
        await guard(play.click({ timeout: 3000 }), 5000, 'play audio click', log);
        await sleep(1500);
        continue;
      }
    }

    let ticked = false;
    for (const b of visible) {
      if (b.checked === false && b.disabled === false) {
        await guard(b.cb.click({ timeout: 2000 }), 5000, 'checkbox click', log);
        log('ticked a checkbox');
        ticked = true;
        await sleep(300);
      }
    }
    if (ticked) { await sleep(500); continue; }
    if (visible.some((b) => b.checked === false)) { await sleep(500); continue; }

    let clicked = false;
    for (const re of buttons) {
      const btn = page.getByRole('button', { name: re }).first();
      if (await guard(btn.isVisible(), 3000, `button ${re} visible`, log) && await guard(btn.isEnabled(), 3000, `button ${re} enabled`, log)) {
        log(`clicking button ${re}`);
        await guard(btn.click({ timeout: 3000 }), 5000, `button ${re} click`, log);
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      // Nothing actionable: say what is on screen (every ~5s) so a stuck preflight is diagnosable.
      if (Date.now() - lastNote > 5000) {
        lastNote = Date.now();
        const info = await guard(page.evaluate(() => ({
          connected: !!(window.__nova && window.__nova.connected()),
          fullscreen: !!document.fullscreenElement,
          buttons: [...document.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean).slice(0, 8),
          body: (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        })), 5000, 'page snapshot', log);
        log(`waiting: ${JSON.stringify(info)}`);
      }
    }
    await sleep(1000);
  }
  return false;
}

// Optional: leave the interview so the cleanup check can run. Set END_BUTTON_REGEX in .env.
async function endInterview(page, regexSource) {
  if (!regexSource) return false;
  const btn = page.getByRole('button', { name: new RegExp(regexSource, 'i') }).first();
  if (!(await btn.isVisible().catch(() => false))) return false;
  await btn.click({ timeout: 3000 }).catch(() => {});
  // some apps ask to confirm
  const confirm = page.getByRole('button', { name: /^(yes|confirm|end|leave|submit)/i }).first();
  if (await confirm.isVisible().catch(() => false)) await confirm.click().catch(() => {});
  await sleep(3000);
  return true;
}

advanceToInterview.lastError = () => lastError;

module.exports = { advanceToInterview, endInterview, FULLSCREEN_SHIM };
