// Captures the AI's chat text from the page itself.
//
// This UI renders the AI message in a bubble ONLY while Neha is speaking, then removes it.
// Polling from Node (Playwright locators) sometimes misses the end of the stream, which used to
// leave the bot with a partial question ("How are"). A MutationObserver in the page sees every
// update, so the longest text of the finished bubble is always available.
//
// Long messages are streamed in segments and the bubble is briefly cleared between segments.
// A finished message is therefore committed only after the bubble has stayed empty for
// `settleMs`; a continuation cancels the pending commit.

function captureScript(selector, settleMs) {
  return `(() => {
  const SEL = ${JSON.stringify(selector)};
  const SETTLE = ${Number(settleMs) > 0 ? Number(settleMs) : 2000};
  const norm = (s) => String(s || '')
    .replace(/\\s+/g, ' ')
    .replace(/[\\u2500-\\u259f|]+$/u, '')
    .trim();
  let cur = '';
  const streams = [];
  let last = '';
  let seq = 0;
  let total = 0; // number of finished messages ever seen (streams itself is capped)
  let commitTimer = null;
  const bump = () => { seq += 1; };
  const push = (t) => { if (t) { streams.push(t); if (streams.length > 40) streams.shift(); total += 1; bump(); } };
  const cancelCommit = () => { if (commitTimer) { clearTimeout(commitTimer); commitTimer = null; } };
  // A tiny fragment ("Can you", "Got it") is not a finished message; the AI sometimes pauses
  // in the middle of a sentence and restarts. Real questions/acks end with punctuation.
  const looksFinished = (t) => {
    const s = String(t || '').trim();
    if (!s) return false;
    return /[?!.…]["'”’)\\]]?$/.test(s) || s.length >= 40;
  };
  const commitCur = () => {
    const t = cur;
    cur = '';
    if (t && looksFinished(t)) push(t);
  };
  const readText = () => {
    const els = document.querySelectorAll(SEL);
    let text = '';
    for (let i = els.length - 1; i >= 0 && !text; i -= 1) text = norm(els[i].innerText);
    return text;
  };
  const scan = () => {
    const text = readText();
    if (text === last) return;
    last = text;
    if (!text) {
      // The bubble clears for a moment between streamed segments. Do not commit yet.
      if (cur && !commitTimer) {
        commitTimer = setTimeout(() => {
          commitTimer = null;
          if (readText()) return; // text came back: still the same message
          commitCur();
        }, SETTLE);
      }
      return;
    }
    cancelCommit();
    if (cur && !text.startsWith(cur) && !cur.startsWith(text)) {
      commitCur(); // a genuinely new message replaced the old one
    }
    if (!cur) { cur = text; bump(); return; }
    if (text.length > cur.length) { cur = text; bump(); } // same message, still growing
  };
  const start = () => {
    scan();
    new MutationObserver(scan).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  window.__qaChat = {
    snapshot: () => ({ cur, streams: streams.slice(-10), seq, total }),
    reset: () => { cancelCommit(); cur = ''; streams.length = 0; last = ''; total = 0; bump(); },
  };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})();`;
}

/** Install BEFORE page.goto (addInitScript). */
async function installChatCapture(context, selector, { settleMs = 2000 } = {}) {
  await context.addInitScript({ content: captureScript(selector, settleMs) });
}

module.exports = { installChatCapture };
