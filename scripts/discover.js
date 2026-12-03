// Finds the selectors the bot needs. Opens the interview in a visible browser; YOU click through it
// like a candidate (or run a normal interview). Press ENTER in this terminal when finished.
//   INTERVIEW_URL="..." node scripts/discover.js
// Writes reports/discovery.json (contains on-screen text from your TEST interview; keep it private).
const fs = require('fs');
const path = require('path');
const readline = require('readline');
let chromium;
try { ({ chromium } = require('@playwright/test')); } catch { ({ chromium } = require('playwright')); }
const { installVoice, speak } = require('../src/voice');

const SCRIPT = path.resolve(process.env.INTERVIEW_SCRIPT || 'interview-script.json');
const ANSWERS_DIR = path.resolve(process.env.ANSWERS_DIR || 'fixtures/answers');
const script = fs.existsSync(SCRIPT) ? JSON.parse(fs.readFileSync(SCRIPT, 'utf8')) : { items: [] };

const OBSERVER = `(() => {
  if (window.__disc) return; const t0 = Date.now(); window.__disc = [];
  const sel = (el) => { if (!el || !el.tagName) return ''; const a = el.getAttribute.bind(el);
    const id = a('data-testid') ? '[data-testid="' + a('data-testid') + '"]' : (el.id ? '#' + el.id : '');
    const cls = (el.className && el.className.toString ? el.className.toString().trim().split(/\\s+/).slice(0, 3).join('.') : '');
    return el.tagName.toLowerCase() + id + (!id && cls ? '.' + cls : '') + (a('data-speaker') ? '[data-speaker="' + a('data-speaker') + '"]' : '') + (a('role') ? '[role="' + a('role') + '"]' : ''); };
  const push = (el, why) => { if (!el || (el.closest && el.closest('#__discover_answers'))) return;
    const text = (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 140);
    if (text) window.__disc.push({ t: Math.round((Date.now() - t0) / 100) / 10, sel: sel(el), parent: sel(el.parentElement), why, text }); };
  new MutationObserver((ms) => { for (const m of ms) {
    if (m.type === 'characterData') push(m.target.parentElement, 'text');
    m.addedNodes.forEach((n) => { if (n.nodeType === 1) push(n, 'added'); else if (n.nodeType === 3) push(n.parentElement, 'text'); }); } })
    .observe(document, { subtree: true, childList: true, characterData: true });
})();`;

(async () => {
  const url = process.env.INTERVIEW_URL; if (!url) { console.error('Set INTERVIEW_URL'); process.exit(1); }
  const browser = await chromium.launch({ headless: false, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  await installVoice(context);
  await context.addInitScript({ content: OBSERVER });
  const page = await context.newPage();
  if (script.items.length) {
    await context.exposeBinding('__discoverSpeak', async ({ page: p }, i) => {
      const item = script.items[i]; if (!item) return;
      try { await speak(p, path.join(ANSWERS_DIR, item.audio)); }
      catch (e) { console.error(`could not play ${item.audio}: ${e.message}`); }
    });
    await context.addInitScript((items) => {
      if (window.top !== window.self) return; // top page only, not iframes
      const add = () => {
        if (document.getElementById('__discover_answers')) return;
        const box = document.createElement('div');
        box.id = '__discover_answers';
        box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;background:#111;color:#fff;padding:8px;border-radius:6px;font:12px sans-serif;max-height:55vh;overflow:auto;opacity:.94;max-width:420px';
        const title = document.createElement('div');
        title.textContent = 'Bot answers (drag to move · click to speak)';
        title.style.cssText = 'font-weight:bold;margin-bottom:4px;cursor:move;user-select:none;touch-action:none;padding-right:24px';
        let drag = null;
        title.addEventListener('pointerdown', (e) => {
          if (e.target && e.target.tagName === 'BUTTON') return;
          const r = box.getBoundingClientRect();
          drag = { x: e.clientX - r.left, y: e.clientY - r.top };
          box.style.left = r.left + 'px';
          box.style.top = r.top + 'px';
          box.style.bottom = 'auto';
          title.setPointerCapture(e.pointerId);
        });
        title.addEventListener('pointermove', (e) => {
          if (!drag) return;
          const r = box.getBoundingClientRect();
          const x = Math.max(0, Math.min(window.innerWidth - r.width, e.clientX - drag.x));
          const y = Math.max(0, Math.min(window.innerHeight - r.height, e.clientY - drag.y));
          box.style.left = x + 'px';
          box.style.top = y + 'px';
        });
        const stopDrag = () => { drag = null; };
        title.addEventListener('pointerup', stopDrag);
        title.addEventListener('pointercancel', stopDrag);
        box.appendChild(title);
        const list = document.createElement('div');
        const min = document.createElement('button');
        min.textContent = '–';
        min.title = 'Minimize / expand';
        min.style.cssText = 'position:absolute;right:6px;top:6px;font:14px sans-serif;cursor:pointer;padding:0 5px';
        min.onpointerdown = (e) => e.stopPropagation();
        min.onclick = (e) => {
          e.stopPropagation();
          list.style.display = list.style.display === 'none' ? '' : 'none';
          min.textContent = list.style.display === 'none' ? '+' : '–';
        };
        title.appendChild(min);
        items.forEach((it, i) => {
          const b = document.createElement('button');
          b.textContent = `${i + 1}. ${it.question}`;
          b.title = it.answer;
          b.style.cssText = 'display:block;width:100%;margin:2px 0;text-align:left;font:11px sans-serif;cursor:pointer;padding:3px';
          b.onclick = async () => {
            const buttons = box.querySelectorAll('button');
            const old = b.textContent;
            buttons.forEach((x) => { x.disabled = true; });
            b.textContent = 'Speaking...';
            try { await window.__discoverSpeak(i); } catch (e) { console.error(e); }
            b.textContent = old;
            buttons.forEach((x) => { x.disabled = false; });
          };
          list.appendChild(b);
        });
        box.appendChild(list);
        document.documentElement.appendChild(box);
      };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add);
      else add();
      setInterval(() => { if (!document.getElementById('__discover_answers')) add(); }, 2000);
    }, script.items.map((i) => ({ question: i.question, answer: i.answer })));
  }
  await page.goto(url);
  console.log(script.items.length
    ? '\nBrowser open. Click a "Bot answers" button to speak the matching answer. Press ENTER here when done.\n'
    : '\nBrowser open. Take the interview normally (speak or stay silent). Press ENTER here when done.\n');
  await new Promise((r) => readline.createInterface({ input: process.stdin }).once('line', r));
  const logs = await Promise.all(context.pages().map((p) => p.evaluate(() => window.__disc || []).catch(() => [])));
  const log = logs.flat();
  const groups = {};
  log.forEach((e) => { const g = (groups[e.sel] = groups[e.sel] || { sel: e.sel, parent: e.parent, count: 0, samples: [] }); g.count += 1; if (g.samples.length < 3) g.samples.push(e.text); });
  const top = Object.values(groups).filter((g) => g.count >= 2).sort((a, b) => b.count - a.count).slice(0, 15);
  fs.mkdirSync('reports', { recursive: true });
  fs.writeFileSync('reports/discovery.json', JSON.stringify({ groups: top, log }, null, 2));
  console.log('\nElements whose text changed most (likely question / transcript / AI-state):');
  top.forEach((g) => console.log(`  ${String(g.count).padStart(3)}x  ${g.sel}   e.g. "${g.samples[0].slice(0, 70)}"`));
  console.log('\nFull log: reports/discovery.json  -> send me this (or the top lines) and I will fill in the selectors.');
  await browser.close(); process.exit(0);
})();
