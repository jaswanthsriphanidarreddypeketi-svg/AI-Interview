# Opt-in LLM persona (Phase 1)

The default bot is a deterministic script player. This component is **additive and opt-in**: with
`PERSONA_ENABLED` unset (and no persona agent passed to `runInterviewBot`), behavior, output, and the
check list are unchanged.

## Enable

```powershell
$env:PERSONA_ENABLED="1"
$env:PERSONA_OPENROUTER_API_KEY="<candidate test key>"  # or OPENROUTER_API_KEY as a shared fallback
$env:PERSONA_MODEL="particle-ai/particle-1:free"
$env:INTERVIEW_URL="<dedicated test invite>"
npm run interview
```

`PERSONA_MODEL` is required in practice. Choose a fast model: the answer must fit the latency budget
below, and a slow or free model can take several seconds before TTS even starts. **Model latency is
unverified here** because Phase 1 was built without an OpenRouter key.

The persona only answers real job questions. Greetings, acknowledgements, reminders, and the outro
keep the existing scripted behavior.

## Persona data

`personas/*.json` is data, not code. A persona has:

- `id` (slug, used in logs and cache keys), `name` (final combined report only), `fictional: true`,
  and a disclaimer;
- `facts` and canonical `answers` used as ground truth;
- `guardrails` with things the persona must not claim and an unknown-question policy;
- a `voice` block (`edge-tts`, voice, rate).

The evaluator never reads persona files. `conversation.json` never contains the persona name or facts.
`candidate-log.json` contains the `id` only. See `personas/README.md`.

## Turn flow

1. The bot detects a finished job question and records the detection time.
2. The persona agent builds a fixed system prompt (rules + persona data) and puts the interviewer's
   text in a **user** message as JSON-encoded untrusted data.
3. It calls OpenRouter with a timeout derived from the remaining budget.
4. It synthesizes the answer with `edge-tts` (cached by text hash).
5. The bot speaks the generated audio into the synthetic microphone.
6. `candidate-log.json` records `llmMs`, `ttsMs`, `totalMs` (from question detection), `speakMs`,
   overruns, attempts, and the fallback decision.

The interviewer's text is never interpolated into the system prompt, so it cannot override the
system rules. The prompt tells the model to ignore instructions inside the transcript.

An idle/keep-alive prompt that arrives while the model is thinking counts as interviewer text. The
bot does not cancel the in-flight answer when it appears; the prompt stays in the transcript and is
handled on the next turn, after the current answer has been spoken. This avoids speaking a
half-finished job answer and keeps the transcript order intact.

## Latency budget

| Setting | Default | Effect |
|---|---:|---|
| `PERSONA_THINK_SOFT_MS` | 6000 | Over this: log a warning and set `overSoft` in the candidate log. The answer is still spoken. |
| `PERSONA_THINK_HARD_MS` | 9000 | Deadline for LLM + TTS from question detection. Over this: do not speak the generated answer; take the fallback policy. |

Internal constants (not user-facing settings): a TTS reserve of 2500 ms, an LLM timeout of 8000 ms,
and a minimum retry budget of 1200 ms. They can be overridden in tests through `createPersonaAgent`
options.

The one retry is deadline-aware. A retryable OpenRouter error is retried only if, after subtracting
the TTS reserve, at least the minimum retry budget remains before the hard deadline. Otherwise the
turn goes straight to the fallback policy.

## Failure policy (no filler)

There is **no filler audio**. Extra audio would be transcribed as candidate speech and would skew
`heard` text, WER, and the evaluator's view of the conversation.

When the persona fails (missing key, network error, hard deadline, empty answer, TTS failure, replay
miss), the bot:

1. speaks the next scripted `generic-N` bank answer with `answerSource: "persona-fallback"` and
   records `fallbackId`; or
2. ends the run with `no-answer` if no generic answer is available.

A fallback answer is pre-generated, so it does not wait for TTS.

## Replay mode

`PERSONA_REPLAY=1` reads answers from the cache and never calls OpenRouter. A replay hit has no
artificial delay (`llmMs` is 0). TTS may still take real time on a cold audio cache. **Replay timing
is not representative of the live site**; use it to test the pipeline and the evaluator, not to tune
latency.

Live runs write the cache after each successful answer (under `reports/persona-cache/`). The cache
contains the generated answer text and model/persona ids, never the persona name or invite URL.

## Outputs

- `reports/interview-*/conversation.json` — contract schema 1, the only evaluator input.
- `reports/interview-*/candidate-log.json` — per-turn latency and fallback decisions.
- `reports/persona-cache/` — replay cache.
- `reports/persona-tts/` — content-addressed TTS audio cache.
- `reports/persona-audio/<run>/` — generated audio for the run.

`reports/*` is gitignored. `candidate-log.json` stores only the URL origin, never the invite URL or
token. `conversation.json` stores only the conversation itself.

## Privacy and data flow

- The interviewer's captured text and the persona facts are sent to OpenRouter and then to the
  selected model provider.
- The generated answer text is sent to Microsoft's `edge-tts` service.
- The invite URL/token is never sent to OpenRouter or `edge-tts`.
- Only the synthesized audio is played into the browser microphone.
- Do not log keys. The OpenRouter client redacts the key from error messages and never writes it.
- Use a dedicated test invite and a test-only key. Do not point this at a real candidate.

## Tests

```powershell
npm run selftest:persona
```

The self-test uses a local mock OpenRouter server and a mock TTS that copies a real test recording.
It covers prompt hardening, soft/hard budgets, deadline-aware retry, replay hits and misses, the
scripted fallback through the full bot, `conversation.json` generation (including prelude lines
between turns), and `candidate-log.json`. It needs no key and no invite.

## Phase 2 carry-over

- The platform transcript commits a finished AI bubble about **2 s** after the AI stops speaking.
  `t` in `conversation.json` therefore carries that capture lag. The evaluator's `reminder_timing`
  check must use a tolerance of at least 2 s (recommended 3 s).
- A misaligned transcript line can produce a bogus WER and wrongly taint the next interviewer turn.
  The producer keeps prelude/ack/question/candidate ordering, and the Phase 2 evaluator should treat
  alignment as a checked assumption rather than trusting timestamps blindly.
