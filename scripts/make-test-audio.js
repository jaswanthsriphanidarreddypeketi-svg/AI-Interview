// Generate short synthetic recordings used only by the mock/selftest bot.
const fs = require('fs');
const path = require('path');

function wav(seconds, freq, amp) {
  const rate = 48000;
  const n = Math.floor(rate * seconds);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    const s = Math.sin((2 * Math.PI * freq * i) / rate) * amp;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const dir = path.join(__dirname, '..', 'fixtures', 'answers');
[['test-q1.wav', 440], ['test-q2.wav', 494], ['test-q3.wav', 523], ['test-q4.wav', 587]].forEach(([name, freq], i) => {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, wav(0.6, freq, 0.2));
  console.log(file);
});
