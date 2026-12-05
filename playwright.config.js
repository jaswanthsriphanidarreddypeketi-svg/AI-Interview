const fs = require('fs');
const path = require('path');
const { defineConfig } = require('@playwright/test');

// Local runs: load .env when present (no-op in CI). Real environment variables win.
require('./scripts/load-env').loadEnv();

// Optional: a real speech recording the fake microphone will "speak" (so the AI hears an answer).
// 16-bit PCM WAV, 48 kHz, mono. See README.
const answer = path.join(__dirname, 'fixtures', 'answer.wav');
const audioArgs = fs.existsSync(answer) ? [`--use-file-for-fake-audio-capture=${answer}`] : [];

module.exports = defineConfig({
  testDir: './tests',
  timeout: 15 * 60 * 1000,
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    browserName: 'chromium',
    trace: 'retain-on-failure',
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream',      // auto-accept the permission prompt
        '--use-fake-device-for-media-stream',  // synthetic camera (repeatable, no hardware)
        '--autoplay-policy=no-user-gesture-required', // lets the bot's voice engine start
        ...audioArgs,
      ],
    },
  },
});
