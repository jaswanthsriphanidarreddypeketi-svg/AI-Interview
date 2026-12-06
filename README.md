# HelloNova – automated AI interview (bot candidate) + verification

A Playwright bot takes the whole AI interview, speaking a different scripted answer on every turn, then verifies:
1. **Questions asked vs expected** (job setup list): missing, reworded, out of order, unexpected extras.
2. **Answers recorded vs answers spoken**: word-error-rate between what the bot said and the transcript.
3. Optional: **stored/processed result** (LiveKit -> LLM -> score) via `cfg.fetchStoredResult`.
Also records WebRTC health during the run (`webrtc-report.html`) and how long the AI takes to move on after each answer.

> Full end-to-end architecture, communication flow, and unknown-question policy: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Setup (once)
```bash
npm install && npx playwright install chromium
npm run selftest:bot        # proves the bot + verifier on a MOCK interview (no HelloNova needed)
```

## Point it at HelloNova
1. `npm run discover` (with INTERVIEW_URL set): take the interview yourself; it prints which page elements
   change (question text, transcript lines, AI-speaking indicator). Put them in `src/config/interview.config.js`.
2. `copy interview-script.example.json interview-script.json`, then fill in the EXACT job questions and the answers.
3. `npm run answers` (Windows built-in voice) -> `fixtures/answers/*.wav`.
   Nicer voice: `pip install edge-tts` then `python scripts/make_answers_edge.py` (use .mp3 names in the script).
4. Run:
```powershell
$env:INTERVIEW_URL="https://test.hellonova.io/<dedicated-test-invite>"
npm run interview
```
Report: `reports/interview-<time>/interview-report.html` (+ `webrtc-report.html`, JSON).

## Tuning
`src/config/interview.config.js`: selectors, timings (AI silence, per-question timeout, 25 min cap), thresholds
(question match 90%, answer WER warn 15% / fail 30%). `aiEnergyRate` matters only if there is no AI-speaking
indicator on screen: calibrate it from one real run.

## Opt-in LLM persona (Phase 1)
The default bot is deterministic and unchanged. To use a fictional, LLM-driven candidate instead of
scripted job answers, set `PERSONA_ENABLED=1` plus a test-only OpenRouter key:

```powershell
$env:PERSONA_ENABLED="1"
$env:PERSONA_OPENROUTER_API_KEY="<candidate test key>"  # or OPENROUTER_API_KEY as a shared fallback
$env:PERSONA_MODEL="particle-ai/particle-1:free"   # free model; paid models return 402 on zero-credit keys
$env:INTERVIEW_URL="<dedicated test invite>"
npm run interview
```

- Persona data lives in `personas/` (fictional only; see `personas/README.md`).
- Budget: `PERSONA_THINK_SOFT_MS` (default 6000) only logs an overrun; `PERSONA_THINK_HARD_MS`
  (default 9000) switches to the scripted `generic-N` fallback (or `no-answer`). There is **no filler
  audio**, because extra audio would be transcribed as candidate speech.
- The one retry is deadline-aware: it runs only if time remains before the hard deadline.
- `reports/interview-*/conversation.json` is the evaluator input. `candidate-log.json` records per-turn
  LLM/TTS/total latency, overruns, and fallback decisions.
- `PERSONA_REPLAY=1` reads cached answers and never calls OpenRouter. Cache hits have no artificial
  delay, but replay timing is not representative of the live site.
- Privacy: persona facts and interviewer text go to OpenRouter and the selected model provider; answer
  text goes to Microsoft's edge-tts service. The invite URL/token is never sent to either. See
  [`docs/PERSONA.md`](docs/PERSONA.md).
- `npm run selftest:persona` proves the plumbing with a local mock OpenRouter server and a mock
  interview (no key, no invite).

## Blind evaluator (Phase 3)
A separate Python side-car scores the **interviewer** from `conversation.json`. It shares no code with
the bot and never reads persona, resume, audio, or `candidate-log.json`.

```powershell
$env:EVAL_OPENROUTER_API_KEY="<eval test key>"  # or OPENROUTER_API_KEY as a shared fallback
# 1. Draft a rubric from the real interviewer prompt, then review it and set "reviewed": true.
npm run eval:rubric -- --prompt eval/inputs/interviewer-prompt.md --out eval/inputs/rubric.json
# 2. Score a run (deterministic checks always run; LLM checks need the key).
npm run eval -- --in reports/interview-<time>/conversation.json `
  --prompt eval/inputs/interviewer-prompt.md --rubric eval/inputs/rubric.json `
  --out reports/interview-<time>/eval.json --repeat 2 --cache
```

- The rubric is data, not code. Stale prompt hashes and unreviewed rubrics are rejected.
- LLM output is `warn` at most; `--strict` (off by default) makes hard violations exit non-zero.
- Unknown `wer` means "unknown": it is neither tainted nor clean.
- DeepEval telemetry is disabled and its cache stays in the gitignored `eval/.cache/`.
- Tests (no network): `npm run eval:contract:test`. Full design and privacy notes:
  [`docs/EVALUATOR.md`](docs/EVALUATOR.md).
- Local runs load a gitignored `.env` when present (`scripts/load-env.js`); real environment
  variables win. Put `EVAL_OPENROUTER_API_KEY=...` and `PERSONA_OPENROUTER_API_KEY=...` there
  instead of exporting them every session.

## Known limits
- Selectors in the config are placeholders until `discover` is run.
- "Recorded" = the transcript visible to the candidate. The recording file and the LLM/score output need `fetchStoredResult`.
- Windows voice is robotic; if the app's speech-to-text struggles, use the edge-tts voice or record yourself.
- Use dedicated test invites; reports keep only the URL origin.
- Persona latency is unverified without a real OpenRouter key. A slow or free model can exceed the
  hard budget and trigger the scripted fallback.
- Evaluator LLM quality and latency are unverified without a real OpenRouter key; only the deterministic
  checks and the offline plumbing tests have run.
