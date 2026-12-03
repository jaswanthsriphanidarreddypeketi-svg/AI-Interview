// Captures the AI's chat text from the page itself.
//
// This UI renders the AI message in a bubble ONLY while Neha is speaking, then removes it.
// Polling from Node (Playwright locators) sometimes misses the end of the stream, which used to
// leave the bot with a partial question ("How are"). A MutationObserver in the page sees every
// update, so the longest text of the finished bubble is always available.

function captureScript(selector) {
  return `(() => {
  const SEL = ${JSON.stringify(selector)};
  const norm = (s) => String(s || '')
    .replace(/\\s+/g, ' ')
    .replace(/[\\u2500-\\u259f|]+$/u, '')
    .trim();
  let cur = '';
  const streams = [];
  let last = '';
  let seq = 0;
  const bump = () => { seq += 1; };
  const push = (t) => { if (t) { streams.push(t); if (streams.length > 40) streams.shift(); bump(); } };
  const scan = () => {
    const els = document.querySelectorAll(SEL);
    let text = '';
    for (let i = els.length - 1; i >= 0 && !text; i -= 1) text = norm(els[i].innerText);
    if (text === last) return;
    last = text;
    if (!text) { if (cur) { push(cur); cur = ''; } return; }
    if (cur && !text.startsWith(cur) && !cur.startsWith(text)) { push(cur); cur = text; return; } // new message
    if (text.length > cur.length) { cur = text; bump(); } // same message, still streaming
  };
  const start = () => {
    scan();
    new MutationObserver(scan).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  window.__qaChat = {
    snapshot: () => ({ cur, streams: streams.slice(-10), seq }),
    reset: () => { cur = ''; streams.length = 0; last = ''; bump(); },
  };
  if (document.documentElement) start(); else document.addEventListener('DOMContentLoaded', start);
})();`;
}

/** Install BEFORE page.goto (addInitScript). */
async function installChatCapture(context, selector) {
  await context.addInitScript({ content: captureScript(selector) });
}

module.exports = { installChatCapture };
