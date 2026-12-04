# End-to-end architecture — bot candidate + AI interview verification

This document explains what this repository does, how the bot talks to the AI interviewer, how it decides what to answer when a question is unknown, and what is / is not verified. It is written as a meeting handout.

---

## 0. TL;DR

- The repo is a **black-box E2E harness**. It joins a real HelloNova interview link as a candidate in Chromium, speaks pre-recorded answers into a synthetic microphone, reads the AI's on-screen question bubbles, and records WebRTC health.
- By default it does **not** call an LLM or the HelloNova API. There is no "AI agent" in the conversational sense; it is a **deterministic script player** with fuzzy question matching. An opt-in persona mode (`PERSONA_ENABLED=1`, see `docs/PERSONA.md`) adds an LLM answer generator and writes `conversation.json`.
- Communication is through the browser only:
  - **Bot → AI:** audio injected as the candidate microphone track (WebRTC).
  - **AI → bot:** audio over WebRTC (used for speaking detection) and **text from the chat bubble DOM** (used for semantics).
- Unknown questions are handled in three tiers: **prelude match → fuzzy match → positional fallback**, then **stop** if there is no answer left.
- Verification is split into independent checks: completion, questions, unexpected questions, recorded-answer WER, coverage, latency, optional stored result. The overall verdict is **FAIL if any check fails**.

---

## 1. What this repo is, and what it is not

**Is:**
- A Playwright test suite that takes a complete AI interview unattended.
- A repeatable "robot candidate" for testing interview flow, question delivery, speech-to-text, and WebRTC quality.
- A verifier that compares what was configured in the job setup with what was actually asked, and what the bot said with what the candidate UI transcript shows.

**Is not:**
- An LLM-powered conversational agent by default. The default bot cannot compose new answers; the opt-in persona mode adds one without changing the default path.
- A recruiter-dashboard test. It runs on the candidate side only.
- A server-side recording or scoring validator. `fetchStoredResult` is the (currently unwired) hook for that.
- A load test. Multiple candidates are possible, but each needs its own invite and the default run is sequential.

---

## 2. Big picture

```
┌────────────────────────────── Playwright test process ──────────────────────────────┐
│ tests/ai-interview.spec.js                                                          │
│                                                                                     │
│   interview-script.json ──► runInterviewBot ──► verifyRun ──► writeQaReport          │
│   interview.config.js  ──►        │                 ▲                                │
│                                   │                 │ run log                        │
│                                   └── page.evaluate │ (asked, turns, events, WER)     │
└───────────────────────────────────┬─────────────────────────────────────────────────┘
                                    │ Playwright / CDP
┌───────────────────────────────────▼──────────── Chromium page ─────────────────────┐
│ Init scripts (run before app code):                                                 │
│   FULLSCREEN_SHIM  ·  voice-hook  ·  monitor/page-hook  ·  qa/chat-capture          │
│                                                                                     │
│  HelloNova candidate app                                                            │
│    mic track    ◄── WebAudio MediaStreamDestination (per-turn WAV/MP3)              │
│    AI audio     ──► WebRTC inbound ──► __nova.inboundEnergy()  (audio-energy probe) │
│    AI text      ──► chat bubble   ──► MutationObserver ──► __qaChat.snapshot()      │
│    RTCPeerConnection ──► __nova.stats()   (read-only getStats, IPs stripped)        │
└───────────────────────────────────┬─────────────────────────────────────────────────┘
                                    │ WebRTC media + app's own signaling
┌───────────────────────────────────▼──────── HelloNova backend (NOT in this repo) ───┐
│ LiveKit room  ·  AI agent (STT → LLM → TTS)  ·  transcript / recording / scoring     │
│                                                                                     │
│  The pipeline above is inferred from observed behavior. It is not implemented here.  │
└─────────────────────────────────────────────────────────────────────────────────────┘
```

The important boundary: **everything this repo controls is inside Chromium**. Signaling, server STT, the LLM, TTS, recording, and scoring all belong to HelloNova.

---

## 3. Component map

| Path | Role |
|---|---|
| `tests/ai-interview.spec.js` | Main E2E test: install hooks → preflight → run bot → collect perf → verify → write reports. Sets a 30 min test timeout. |
| `tests/interview-perf.spec.js` | Perf-only probe: connect, sample for `DURATION_SEC`, optional end. No bot, no QA. |
| `src/config/interview.config.js` | All site-specific settings: selectors, timings, matching thresholds, `cleanQuestion`, `doneText`, optional `fetchStoredResult`. |
| `src/config/thresholds.js` | Starting WebRTC SLA thresholds (connection, RTT, jitter, loss, FPS, concealment). |
| `src/flow/advance.js` | Generic preflight walker + fullscreen shim + optional end-interview helper. |
| `src/voice/voice-hook.js` | In-page microphone replacement. `window.__voice.speak(base64)` plays a file into the mic track. |
| `src/voice/index.js` | Node-side wrapper: `installVoice(context)` and `speak(page, file)`. |
| `src/monitor/page-hook.js` | Read-only WebRTC instrumentation: wraps `RTCPeerConnection`, `getUserMedia`, `MediaStreamTrack.stop`, `MediaRecorder`; exposes `window.__nova`. |
| `src/monitor/index.js` | Node-side monitor API: install, wait for connected, sample, collect final state. |
| `src/qa/chat-capture.js` | In-page `MutationObserver` that keeps the AI bubble text while it streams, then archives it. Exposes `window.__qaChat`. |
| `src/qa/bot.js` | The candidate bot loop: read question → decide answer → speak → wait for next question → log turn. |
| `src/persona/*` | Opt-in LLM persona: data loader, OpenRouter client, hardened prompt, edge-tts wrapper, latency budget, replay cache, `conversation.json` / `candidate-log.json` writers. |
| `personas/*.json` | Fictional persona data (opt-in; never read by the evaluator). |
| `src/qa/text.js` | Text normalization, word edit distance, WER, similarity. |
| `src/qa/verify.js` | Pure verification logic: question matching, answer WER, checks, verdict. |
| `src/report/qa-report.js` | QA HTML report + `interview-data.json`. |
| `src/report/html.js` | WebRTC/perf HTML report + `data.json`. |
| `src/analysis/analyze.js` | Turns raw `getStats()` samples into metrics and pass/warn/fail checks. |
| `scripts/selftest.js` | Proves the monitor/analysis on a local loopback call. |
| `scripts/selftest-bot.js` | Proves bot + verifier against a mock interview: a "good" scenario must PASS, a "bad" scenario must FAIL. |
| `scripts/discover.js` | Interactive selector discovery; writes `reports/discovery.json` (private). |
| `scripts/make-answers.ps1` | Windows SAPI TTS → 48 kHz mono WAV per script item. |
| `scripts/make_answers_edge.py` | Optional neural TTS (edge-tts) → MP3. |
| `interview-script.json` | 3 prelude lines + 17 job questions, each with expected question, spoken answer, audio file. |
| `fixtures/mock-interview.html` | Fake AI interviewer used by `selftest-bot` (question, AI-speaking indicator, transcript, done). |
| `fixtures/loopback.html` | Local WebRTC call used by `selftest`. |

---

## 4. Startup order (and why it matters)

`tests/ai-interview.spec.js` installs the in-page hooks **before** the first `page.goto`, in this order:

1. **`FULLSCREEN_SHIM`** — headless Chromium cannot really go fullscreen, and the site waits for it before joining. The shim makes `requestFullscreen()` succeed and fires `fullscreenchange`.
2. **`installVoice`** — replaces `navigator.mediaDevices.getUserMedia` so the app receives a synthetic audio track. Must exist before the app asks for the mic.
3. **`installMonitor`** — wraps `RTCPeerConnection`, `getUserMedia`, track lifecycle, and `MediaRecorder`. Must exist before the app constructs its peer connection.
4. **`installChatCapture`** — MutationObserver on the chat bubble selector. Must exist before the first AI message.

Then:

5. `page.goto(inviteUrl)`.
6. Optional `cfg.beforeStart` hook.
7. `advanceToInterview()` — generic preflight.
8. Wait until `__nova.connected()` is true.
9. Start the background WebRTC sampler.
10. Run the bot loop.
11. Collect final WebRTC state, close the context.
12. Analyze perf → write perf report; verify run → write QA report.

The invite URL is used only to open the page. Reports store only `new URL(URL_).origin`, never the token.

---

## 5. End-to-end sequence

```
Playwright test
  │
  ├─ 1. Load interview-script.json + config
  ├─ 2. Create browser context (camera + mic permissions, 1280×720)
  ├─ 3. Install FULLSCREEN_SHIM, voice hook, WebRTC monitor, chat capture
  ├─ 4. Open the invite URL
  ├─ 5. Preflight: click fullscreen, play test audio, tick consent, start interview
  ├─ 6. Wait for RTCPeerConnection.state === "connected"
  ├─ 7. Start 5 s WebRTC sampler
  ├─ 8. Bot loop:
  │       read AI text → classify (done / prelude / job question / unknown)
  │       → choose scripted answer → speak into synthetic mic
  │       → wait for next question or done → log latency + turn
  ├─ 9. Stop sampler; collect final tracks / PCs / recorder info
  ├─ 10. analyze() → WebRTC pass/warn/fail + time series
  ├─ 11. verifyRun() → QA pass/warn/fail
  └─ 12. Write reports; test fails if any QA check is FAIL
```

Preflight is deliberately generic (`advanceToInterview`): it repeatedly looks for a fullscreen prompt, a disabled consent checkbox that needs the "play test audio" button first, unchecked checkboxes, and buttons matching start/continue/join. It stops as soon as the peer connection is connected. For a production suite this is the part to replace with stable page objects.

---

## 6. How communication with the AI actually works

| Direction | Channel | Implementation | Used for |
|---|---|---|---|
| Bot → AI | **Audio** (candidate mic track) | `voice-hook.js` intercepts `getUserMedia({audio:true})`, returns a cloned track from a WebAudio `MediaStreamDestination`; `window.__voice.speak(b64)` decodes a WAV/MP3 and plays it into that destination | The bot's spoken answer |
| AI → bot | **Audio** (inbound RTP) | `monitor/page-hook.js` sums `totalAudioEnergy` of inbound audio; `__nova.inboundEnergy()` | Detecting whether the AI is talking (probe exists; see gap in §8) |
| AI → bot | **Text** (DOM) | `qa/chat-capture.js` observes the question bubble; `__qaChat.snapshot()` returns `{ cur, streams }` | Reading the question, detecting the outro |
| Bot → app | **Clicks** (Playwright) | `flow/advance.js` | Preflight only; there is no "submit answer" button |
| Observation | **WebRTC stats** | `__nova.stats()`, `collectFinal()` | RTT, jitter, loss, bitrates, FPS, track lifecycle, connection state |
| Bot → server | **None by default** | No API/WebSocket/LLM client in the default path; the opt-in persona mode calls OpenRouter for answers | — |
| Server → bot | **None directly** | No recruiter API; `fetchStoredResult` is a stub for later | — |

Key consequences:

- **The AI cannot tell the voice is synthetic at the application layer.** It receives a normal WebRTC audio track. Chromium is launched with fake media flags, so the video is a test pattern and the audio device is virtual.
- **The bot never types.** It speaks. The site's STT is the only path from the bot's answer to text.
- **We do not read the DataChannel or signaling.** `page-hook.js` only observes connection/data-channel open/close events, never payloads.
- **The bot cannot hear words.** It only knows the AI's text from the DOM; it uses audio energy solely as a "is anyone talking?" signal.
- **The server-side pipeline is opaque.** What LiveKit/STT/LLM/TTS do is inferred from the product behavior; none of that code is here.

### Why pre-generated audio in the default mode?

`scripts/make-answers.ps1` turns each `answer` string in `interview-script.json` into a 48 kHz mono WAV. That gives:

- deterministic, repeatable input;
- known ground-truth text for WER;
- no dependency on a cloud TTS at run time.

`make_answers_edge.py` is an optional nicer voice. The opt-in persona mode instead synthesizes each answer with `edge-tts` at run time, inside a hard latency budget (see `docs/PERSONA.md`).

---

## 7. Turn lifecycle inside the bot

`src/qa/bot.js` main loop, per turn:

1. **Is the interview done?**
   - `cfg.selectors.done` visible → `ended = 'done'`.
2. **Read the current AI text** (`readQuestion`)
   - Preferred: `window.__qaChat.snapshot().cur` (the bubble while it streams).
   - Fallback: newest non-empty bubble matching `cfg.selectors.question`.
   - `cfg.cleanQuestion` strips typewriter caret glyphs and acknowledgement prefixes such as "Got it. Thanks for sharing that. Now, …", keeping the actual question.
3. **Wait for the turn to be captured** (`captureTurn`)
   - Polls the observer every 150 ms.
   - A message is considered complete when the text **ends with `?`** or is a ≥ 90% match to a configured question, **and** has not changed for 1.5 s.
   - If the bubble is removed (this UI removes it when Neha finishes), the archived longest text is used.
   - Timeout: `aiMaxWaitMs` (90 s).
4. **Classify the text** (in this order):
   - `cfg.doneText` match (outro) → `ended = 'done'`, stop.
   - Prelude match (greeting / "Sounds good?" / "Are you still there?") → play that prelude audio once.
   - Job question → choose an answer (see §8).
5. **Speak** the chosen audio file via `speak(page, file)`.
   - Resolves when playback ends; returns duration.
   - Optional `selectors.submitAnswer` click if the app ever needs one (currently `null`).
6. **Wait for the interview to move on**
   - Next question text differs from `lastQ`, or the done selector becomes visible.
   - Timeout: `questionTimeoutMs` (180 s); on timeout → screenshot + `timeout` event + stop.
7. **Record the turn**
   - question, answer id, spoken text, audio duration, AI wait time, speak start/end offsets, next-question latency, timeout flag.
8. **Read the candidate transcript** after a short settle window.
   - Uses `cfg.selectors.transcriptLine`; on this UI it matches **nothing**, so `transcriptText` is empty. This is the main observability gap.

The loop is capped by `interviewMaxMs` (25 min). A separate 30 min Playwright timeout protects the test.

### Timing settings

| Setting | Value | Meaning |
|---|---:|---|
| `aiStartGraceMs` | 2500 | Wait for AI audio to start before assuming silence |
| `aiSilenceMs` | 3000 | AI must be quiet this long before answering |
| `aiMaxWaitMs` | 90000 | Give up waiting for an AI turn |
| `transcriptSettleMs` | 2500 | Let the transcript update before reading |
| `questionTimeoutMs` | 180000 | Wait for the next question after an answer |
| `interviewMaxMs` | 1500000 | Hard stop (25 min) |
| `aiEnergyRate` | 0.0005 | Inbound audio energy/sec considered "speaking" |

**Important:** `aiStartGraceMs` / `aiSilenceMs` are used by `waitForAiTurnEnd()` and `makeAiSpeakingProbe()`, but that path is **not called** by the current bot loop. Turn end is driven by the text bubble, not by audio silence. This is the main reason the bot can start answering while TTS is still finishing (see §14).

---

## 8. How the "agent" handles unknown questions

In the default mode there is no generative agent. In the opt-in persona mode, job questions go to the LLM; preludes, acknowledgements, reminders, and the outro keep this deterministic path, and a persona failure falls back to `generic-N` (or `no-answer`). The decision tree below is the default:

```
AI text captured
   │
   ├─ matches doneText / done selector? ──────────────► ended = done, stop
   │
   ├─ matches an unused prelude? ─────────────────────► play prelude audio (once)
   │     (fuzzy ≥ 0.60, or text starts with the prelude's question)
   │
   ├─ best similarity to a configured question ≥ 0.60? ► use expected[best].answer
   │
   ├─ turn index < number of configured items? ───────► use expected[turnIndex].answer
   │
   └─ otherwise ──────────────────────────────────────► event "no-answer-available"
                                                         ended = "no-answer", stop
```

### The three tiers

1. **Prelude (small talk)**
   - `interview-script.json` has three prelude entries: greeting, "Sounds good?", "Are you still there?".
   - Each can be used once (`usedPrelude` set).
   - Matching is fuzzy (`similarity ≥ sameQuestion = 0.6`) or prefix-based, so "Are you still there? Take your time…" still matches.
   - Prelude answers are spoken but are **not** counted as job-question turns.
2. **Fuzzy job-question match**
   - Compute word-level similarity between the captured question and every configured `question`.
   - If the best score is ≥ `sameQuestion` (0.6), use that question's scripted answer.
   - This is why paraphrased questions still get an answer.
   - There is **no used-answer tracking**, so the same scripted answer can be reused on a later turn if it is the best match. In the last run, two answers were reused (`q7` on turn 15, `q5` on turn 17).
3. **Positional fallback**
   - If no configured question is ≥ 0.6, use `expected[turnIndex]` — the Nth AI turn gets the Nth answer.
   - This keeps the interview moving when the AI rewords heavily, but the answer may be **off-topic** because matching failed.
4. **Stop**
   - If the turn index is already past the configured list (extra follow-up, outro, reminder), there is no answer: log `no-answer-available`, set `ended = 'no-answer'`, break.

### What this means in practice

- "Unknown question" does **not** mean "ask for clarification" or "generate an answer." It means "use the positional answer, or stop."
- A follow-up question (e.g., "what wait strategies did you use?") is unknown if it is not in the 17 configured questions. It will receive the answer for that turn index, which may be about a completely different topic.
- The "5 minutes remaining" reminder is treated as a question if captured, and gets the positional answer.
- The outro is not a question; before the `doneText` fix it hit the "no positional answer" branch and ended the run as `no-answer`.
- If you want robust handling of arbitrary questions, that is a **new capability** (answer bank by intent, LLM generation, or a "please repeat/clarify" policy), not a config tweak.

### Why the bot does not hang on an unknown question

It always makes progress: prelude → fuzzy → positional → stop. It never waits forever for a "correct" answer, and every step is bounded by a timeout.

---

## 9. Verification model

`src/qa/verify.js` produces independent checks. It does not hide failures behind an overall score.

### 9.1 Question matching

For every configured question:

- Compare it with every question the bot actually saw.
- Take the best word-level similarity.
- If best < `sameQuestion` (0.6): **FAIL — never asked**.
- If 0.6 ≤ best < `questionMatch` (0.9): **FAIL — asked but reworded** (the strict product requirement).
- If best ≥ 0.9:
  - asked out of order → **WARN**
  - matched an already-used question → **WARN**
  - otherwise → **PASS**

Additionally, any asked text that was not used by an expected question and had `matchedExpected < 0` becomes an **unexpected question** (WARN), e.g., follow-ups and reminders.

Thresholds are intentionally strict and are **not** relaxed to make a run pass.

### 9.2 Answer verification (WER)

For each bot turn:

- Reference = the scripted `answer` text (what the bot intended to say).
- Hypothesis = the candidate transcript captured after speaking (what the site's STT shows).
- `WER = word_edit_distance(reference, hypothesis) / len(reference)`.
- No transcript text → **FAIL** ("no transcript text captured").
- WER > 30% → **FAIL**; > 15% → **WARN**; otherwise **PASS**.

WER tests **speech-to-text fidelity**, not whether the answer was relevant to the question. A perfectly transcribed off-topic answer passes this check.

### 9.3 Checks and verdict

| Check id | What it asserts | Pass condition |
|---|---|---|
| `completed` | Interview reached the configured end | `ended === 'done'` |
| `questions` | Every expected question asked as configured | no FAIL rows (≥ 90% similarity) |
| `extra` | No unexpected questions | no unmatched asked text |
| `answers` | Recorded answers match spoken answers | every turn within WER tolerance |
| `coverage` | Every expected question got an answer | `turns >= expected.length` |
| `latency` | AI moves on promptly | max next-question gap ≤ 30 s |
| `stored` | Server-side processed result matches | only if `fetchStoredResult` is wired; otherwise SKIP |

Verdict:

- any **FAIL** → `fail`
- else any **WARN** → `warn`
- else `pass`

The test uses `expect.soft(...)`, so it still writes the report and shows every failing check before failing the test at the end.

### 9.4 Text normalization

`src/qa/text.js`:

- lowercase;
- normalize curly quotes;
- strip everything except letters, digits, apostrophes, whitespace;
- remove fillers `um`, `uh`, `umm`, `uhh`, `erm`, `hmm`;
- similarity = `1 - word_edit_distance / max(len(a), len(b))`;
- WER = `word_edit_distance / len(reference)` (can exceed 1).

---

## 10. Outputs / artifacts

Every run creates `reports/interview-<ISO timestamp>/`:

| File | Contents |
|---|---|
| `interview-report.html` | Self-contained QA report: verdict, checks, question table, answer/WER table, full transcript, timeline/events. |
| `interview-data.json` | `{ run, result }` — raw turns, asked questions, checks, answer WER. |
| `webrtc-report.html` | WebRTC health report: verdict, checks, time-series charts. |
| `data.json` | Raw perf samples + analysis summary. |

Other outputs:

- `reports/selftest/` — loopback monitor test (kept in git).
- `reports/selftest-bot/{good,bad}/` — mock interview bot/verifier test.
- `reports/discovery.json` — selector discovery dump (private; contains on-screen text).

**Privacy:** reports contain the URL origin only, never the invite token. `.env`, `reports/*`, `test-results`, `playwright-report` are gitignored.

---

## 11. Safety and privacy by design

- `page-hook.js` never records media and never reads DataChannel payloads.
- `getStats()` output is filtered: address, IP, port, related address/port, ICE username fragment, URL, track identifier, mid/rid, certificate IDs are dropped.
- Only the origin is written to reports.
- The voice hook injects audio locally; it does not upload anything itself.
- The harness ticks consent checkboxes and accepts media permissions. Use a dedicated test invite and make sure the test candidate's consent is covered. Do not point it at real candidates.

---

## 12. How the harness tests itself

1. **`npm run selftest`** — local loopback WebRTC page, no HelloNova:
   - audio + video call must PASS;
   - audio-only call must FAIL the video check;
   - teardown must PASS.
2. **`npm run selftest:bot`** — mock interview page, no HelloNova:
   - "good" scenario (correct questions, realistic transcript noise) must PASS;
   - "bad" scenario (wrong question, missing question, garbled transcript) must FAIL the question and answer checks.
   - This proves the verifier is not simply returning PASS.
3. **`npm run discover`** — interactive selector discovery against the real UI.

Run the self-tests after changing bot/verify logic. They are the guardrail against silently weakening checks.

---

## 13. Commands and environment

```powershell
npm install
npx playwright install chromium

npm run selftest         # monitor + analysis, local loopback
npm run selftest:bot     # bot + verifier, mock interview
npm run discover         # find selectors (needs INTERVIEW_URL)
npm run answers          # generate WAVs from interview-script.json
npm run interview        # full bot run (headed)
npm run perf             # perf-only probe
```

Environment:

| Variable | Purpose |
|---|---|
| `INTERVIEW_URL` | One dedicated test invite |
| `INTERVIEW_URLS` | Comma-separated invites for multiple candidates |
| `CANDIDATES` | Number of candidates (defaults to number of URLs) |
| `INTERVIEW_SCRIPT` | Script JSON path (default `interview-script.json`) |
| `ANSWERS_DIR` | Audio directory (default `fixtures/answers`) |
| `DURATION_SEC` / `INTERVAL_SEC` | Perf sampling window / interval |
| `SETUP_TIMEOUT_SEC` | Preflight timeout |
| `END_BUTTON_REGEX` | Optional: click "end interview" to test cleanup |

Script shape:

```json
{
  "prelude": [
    { "id": "intro", "question": "How are you today?", "answer": "...", "audio": "intro.wav" }
  ],
  "items": [
    { "id": "q1", "question": "EXACT job-setup question", "answer": "spoken answer", "audio": "q1.wav" }
  ]
}
```

`question` is the ground truth used for matching/verification. `answer` is the ground truth used for WER. They are independent.

---

## 14. What the last live run actually showed

This is useful context, not a claim that the product is broken.

| Area | Result |
|---|---|
| Duration | ~905 s (~15 min); preflight ~8 s; WebRTC connected in 381 ms |
| Turns answered | 17 / 17 |
| Questions matched exactly (≥ 90%) | 5 / 17 (`q1`, `q2`, `q3`, `q14`, `q17`) |
| Reworded questions (60–89%) | 12 / 17 → check FAIL (strict 90% rule) |
| Unexpected prompts | 13, including the "5 minutes remaining" reminder |
| Ended state | `no-answer` at ~902.7 s; the outro was not classified as done **before** the `doneText` fix |
| Recorded-answer WER | 0–9% per turn (17/17 within tolerance) — **using the transcript pasted from the candidate UI**, not a bot capture |
| Next-question latency | median 3.6 s, slowest 6.8 s |
| WebRTC | PASS: RTT p95 22 ms, jitter p95 4 ms, loss p95 1.95%, 20 fps @ 1280×720, audio in/out healthy, no disconnects |
| AI transcript cut-offs | 4 AI messages end mid-sentence in the UI transcript |

Interpretation:

- The interview **did** run to the end. The `no-answer` label is a detection artifact of the pre-fix run; the fix now checks `doneText` before looking for a positional answer.
- The **questions FAIL** is real under the configured 90% rule; the AI paraphrases heavily.
- The **answers PASS** means STT fidelity was good, not that the answers were relevant. Because 12 questions were answered by position, several answers were off-topic (e.g., a wait-strategy question answered with an authentication-migration story).
- The **4 cut-offs** are consistent with the bot starting to answer before the AI's TTS finished. The text-completion heuristic returns as soon as the bubble looks complete; audio silence is not currently gating the turn.

---

## 15. Known limitations and gaps (ranked)

1. **Candidate transcript is not readable by the bot.** `selectors.transcriptLine` matches 0 elements on this UI. WER is therefore only possible if a human supplies the transcript (as in the last run) or `fetchStoredResult` is wired. The report should always state the transcript provenance.
2. **Turn end is text-driven, not audio-driven.** `waitForAiTurnEnd()` exists but is unused. This can cause early answers / perceived interruptions, and probably explains the 4 cut-off AI messages.
3. **Outro detection was fixed after the run.** `doneText` now catches "Thanks so much for your time…" even after the bubble is removed. Historical reports stay `no-answer`.
4. **No relevance check.** WER only compares words. An off-topic answer can score 0% WER.
5. **Unknown questions fall back to position.** This is by design for a scripted bot, but it means the run is not a true conversational test.
6. **No used-answer tracking.** The same scripted answer can be reused.
7. **Strict 90% question matching.** Real paraphrasing will fail the question check; this is intentional and should not be relaxed to force a pass.
8. **Server-side recording/scoring is not verified.** `fetchStoredResult` is `null`; the "stored" check is SKIP.
9. **Single browser, sequential by default.** `CANDIDATES` / `INTERVIEW_URLS` exist, but each concurrent candidate needs a unique invite; this is not a load test.
10. **The preflight is generic.** It clicks by role/name and can be confused by UI changes; production suites should use page objects.
11. **Fake media flags.** Chromium uses fake camera and virtual mic. This is intentional for repeatability, but it is not a real device/codec/network matrix.

---

## 16. Meeting talking points / likely questions

**"Is this an AI agent?"**
By default, no. It is a deterministic bot candidate: it speaks pre-generated answers and selects them by fuzzy text matching. The "intelligence" is a similarity score plus a positional fallback. The real AI is HelloNova's interviewer. An opt-in persona mode adds an LLM answer generator for job questions; see `docs/PERSONA.md`.

**"How does it talk to the AI?"**
Through the browser's media stack. The bot replaces the microphone with a WebAudio destination and plays a WAV/MP3 into it. The app publishes that track over WebRTC. The bot reads the AI's questions from the chat bubble DOM. In the default mode there is no direct API or LLM call; the opt-in persona mode calls OpenRouter only to compose answers, never to talk to HelloNova.

**"How does it know the AI stopped talking?"**
Today: the text bubble stops growing, ends with `?` or is a 90% match, and is stable for 1.5 s; or the bubble is removed. Audio-energy silence detection exists in code (`inboundEnergy`, `waitForAiTurnEnd`) but is not wired into the loop. That is the top robustness improvement.

**"What happens when the AI asks something not in the script?"**
Tier 1: prelude match. Tier 2: fuzzy match ≥ 0.6. Tier 3: answer by position. Tier 4: no answer left → `no-answer` and stop. It never invents an answer.

**"Why did the last run fail if all 17 answers were recorded?"**
Because the verdict is the AND of independent checks. The answers check passed (WER 0–9%), but completion failed (`ended=no-answer`, pre-fix outro detection) and questions failed (12/17 below the 90% wording threshold). Those are different properties.

**"Can it test follow-up questions?"**
Only if they are added to the script as items or preludes. Otherwise they get the positional answer. To handle arbitrary follow-ups you need a new answer-selection strategy.

**"Does it verify the recruiter dashboard / score / recording?"**
No. It verifies the candidate experience. `fetchStoredResult` is the extension point for a recruiter API or exported transcript/recording.

**"Can we run many candidates?"**
Yes, with `INTERVIEW_URLS` and `CANDIDATES`, one valid invite per concurrent candidate. Default `workers: 1`, so runs are sequential unless configured otherwise.

**"What is safe to share from a run?"**
The HTML/JSON reports contain only the origin, no invite token. They do contain the interview text/answers; keep them internal. `.env` and reports are gitignored.

**"What should we fix next?"**
1. Wire audio-silence gating into the turn end (reduce early answers).
2. Wire `fetchStoredResult` to the recruiter/transcript source so WER is automated and server-side processing is covered.
3. Add a transcript source or a stable selector for candidate STT lines.
4. Add relevance checks (expected answer topic vs question intent) if that matters.
5. Consider an answer bank / intent mapping if arbitrary follow-ups must be handled.

---

## 17. Where to change what

| Need | File |
|---|---|
| Question selector, done text, timings, thresholds | `src/config/interview.config.js` |
| Persona data | `personas/*.json` |
| Persona prompt, OpenRouter client, budget, replay | `src/persona/` |
| WebRTC SLA numbers | `src/config/thresholds.js` |
| Bot turn logic / unknown-question policy | `src/qa/bot.js` |
| Question & answer verification rules | `src/qa/verify.js` |
| Text normalization / WER / similarity | `src/qa/text.js` |
| Chat bubble capture | `src/qa/chat-capture.js` |
| Synthetic microphone | `src/voice/voice-hook.js` |
| WebRTC instrumentation | `src/monitor/page-hook.js` |
| Preflight clicks / fullscreen | `src/flow/advance.js` |
| Perf metrics / checks | `src/analysis/analyze.js` |
| QA report layout | `src/report/qa-report.js` |
| Perf report layout | `src/report/html.js` |
| Questions / answers / audio mapping | `interview-script.json` |
| Test orchestration | `tests/ai-interview.spec.js` |

---

## 18. One-sentence summary for the meeting

"We built a repeatable robot candidate that joins the real interview over WebRTC, speaks scripted answers through a synthetic microphone, reads the AI's questions from the page, and then verifies completion, question wording/order, transcript fidelity, latency, and WebRTC health — with no access to, or changes to, the HelloNova backend."
