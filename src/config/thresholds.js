// STARTING POINTS ONLY. Run the suite a few times on your own test environment first,
// look at the numbers in the report, then tighten these to match your product's SLA.
module.exports = {
  setupMs:      { warn: 3000, fail: 10000 }, // peer connection created -> connected
  rttMs:        { warn: 300,  fail: 800 },   // p95 round-trip time
  jitterMs:     { warn: 30,   fail: 100 },   // p95 inbound audio jitter
  lossPct:      { warn: 2,    fail: 5 },     // p95 packet loss per interval (in + remote feedback)
  outFps:       { warn: 15,   fail: 8 },     // p50 outbound video frames/sec (lower is worse)
  concealedPct: { warn: 5,    fail: 15 },    // mean % of inbound audio samples that were concealed
  limitedRatio: { warn: 0.3 },               // share of intervals where cpu/bandwidth limited video
  // What this product is SUPPOSED to do. Flip to match your design.
  expect: { audioOut: true, videoOut: true, aiAudioIn: true, videoIn: false },
};
