/* Runs in the page BEFORE app code. Replaces the microphone with a WebAudio destination so the test
 * can "speak" a different recorded answer on every turn. Camera (if requested) still comes from the
 * browser's fake video device. Install this BEFORE the WebRTC monitor. */
(() => {
  if (window.__voice) return;
  let ctx = null; let dest = null; let speaking = false;
  const ensure = () => {
    if (!ctx) { ctx = new AudioContext({ sampleRate: 48000 }); dest = ctx.createMediaStreamDestination(); }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  };
  const md = navigator.mediaDevices;
  const orig = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    if (!c || !c.audio) return orig(c);
    ensure();
    const vid = c.video ? await orig({ video: c.video }) : null;
    const tracks = [
      ...(vid ? vid.getVideoTracks() : []),
      ...dest.stream.getAudioTracks().map((t) => t.clone()), // clone: app stopping its copy must not kill our source
    ];
    return new MediaStream(tracks);
  };
  const b64ToBuf = (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i += 1) u[i] = bin.charCodeAt(i); return u.buffer; };
  window.__voice = {
    async speak(b64) {
      ensure();
      const buf = await ctx.decodeAudioData(b64ToBuf(b64)); // wav or mp3
      const src = ctx.createBufferSource();
      src.buffer = buf; src.connect(dest);
      const ended = new Promise((r) => { src.onended = r; });
      speaking = true; src.start(); await ended; speaking = false;
      return Math.round(buf.duration * 1000);
    },
    isSpeaking: () => speaking,
  };
})();
