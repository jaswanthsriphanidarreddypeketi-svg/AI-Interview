const fs = require('fs');
const path = require('path');
const HOOK = fs.readFileSync(path.join(__dirname, 'voice-hook.js'), 'utf8');

/** Install BEFORE installMonitor and before page.goto. */
async function installVoice(context) { await context.addInitScript({ content: HOOK }); }

/** Plays an audio file (wav/mp3) into the fake microphone. Resolves with its duration in ms. */
async function speak(page, file) {
  const b64 = fs.readFileSync(file).toString('base64');
  return page.evaluate((b) => window.__voice.speak(b), b64);
}
module.exports = { installVoice, speak };
