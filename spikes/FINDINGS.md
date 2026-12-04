# Phase 0 findings

Date: 2026-12-04
Branch: `feature/persona-eval`

## 0a. Regression baseline

- `npm run selftest:bot` passes (44 assertions).
- Snapshot: `tests/baseline/selftest-baseline.json`
  - 14 scenarios: `acks, bad, bubble, duplicate, duplicateReuse, good, merged, noCandidate, noTranscript, outOfOrder, relevanceInfo, relevanceWarn, reminder, selection`
  - Per scenario: verdict, every check id -> status, and the bot's chosen answer ids.
  - Timings are deliberately excluded, so the snapshot is deterministic.
- Full output: `tests/baseline/selftest-baseline.log`
- Re-run/diff: `node scripts/check-baseline.js` (use `--update` only for an intentional change)
- Result of the diff run: `BASELINE OK: 14 scenario(s) match tests/baseline/selftest-baseline.json (125818ms)`

The checker deletes `reports/selftest-bot` before re-running, so stale scenario folders cannot leak into the comparison.

## 0b. `run1-console.log`

Scanned locally with `spikes/scan-log.js` (reports counts only, never prints values):

```json
{
  "bytes": 22792,
  "lines": 189,
  "urlCount": 0,
  "origins": [],
  "hasInviteParam": false,
  "inviteUrlCount": 0,
  "uniqueInviteTokens": 0,
  "keyLikeStrings": 0
}
```

- It contains **no invite URL, no token, no key-like string**.
- No token rotation is needed for this file.
- Added `run1-console.log` to `.gitignore` and removed it from the index (`git rm --cached`), keeping the local file. Git history was not rewritten.

### Git history check

The file is reachable from two commits (`f4416b1` added it, `6524fbc` deleted it). A full object
enumeration found exactly **one blob**:

```
git rev-list --all --objects | Select-String 'run1-console\.log$'
2fc2bdd32f51566633702696b8fccdb4a009e780 run1-console.log
```

`git cat-file -s` reports 22,792 bytes, and `git hash-object run1-console.log` returns the same
`2fc2bdd...` hash, so the working copy is byte-identical to the only committed revision. Raw-byte
extraction (`cmd /c "git cat-file blob <hash> > <tmp>"`) scanned clean:

```json
{
  "bytes": 22792,
  "lines": 189,
  "urlCount": 0,
  "origins": [],
  "hasInviteParam": false,
  "inviteUrlCount": 0,
  "uniqueInviteTokens": 0,
  "keyLikeStrings": 0
}
```

No reachable revision of `run1-console.log` contains an invite URL, token, or key.

## 0c. Voice spike

Scripts: `spikes/tts.js`, `spikes/voice-spike.js`, `spikes/live-probe.js`
Output: `spikes/out/voice-spike-results.json`, `spikes/out/voice-spike.log`

### TTS command

The machine had no real Python (only the Windows Store alias) and no `edge-tts`. I installed:

- Python 3.12.10 (winget, user scope)
- `edge-tts` 7.4.2 (`pip install --user edge-tts`)

Working command:

```
<LOCALAPPDATA>\Programs\Python\Python312\python.exe -m edge_tts \
  --text "<text>" --voice en-US-AriaNeural --rate=-5% \
  --write-media <file>.mp3 --no-progress
```

Note: `--rate -5%` is rejected by argparse; it must be `--rate=-5%`.

### Mock trial (one hard-coded answer)

Answer: 30 words, generated at runtime as MP3, spoken through the existing `speak(page, file)` path into `fixtures/mock-interview.html`.

| trial | think time | TTS | question -> speech start | speech duration | transcript | WER | idle prompt |
|---|---|---|---|---|---|---|---|
| no-think | 0 s | 2488 ms | 2490 ms | 12384 ms | `ui` | 0.00 | none |
| think-4s | 4 s | 2611 ms | 6621 ms | 12384 ms | `ui` | 0.00 | none |

Interpretation:

- TTS is ~2.5 s for a 30-word answer. Persona end-to-end latency will be **LLM time + ~2.5 s TTS + speak() overhead**.
- `speak()` accepts MP3 and plays it correctly; the hook and `speak()` were not modified.
- The mock transcript is configured, not speech-to-text, so `WER = 0` here proves plumbing only, not STT accuracy.
- The mock tolerated a 4 s think time with no idle prompt.

### Live probe (2026-12-04)

One fresh invite was used. Only `new URL(url).origin` (`https://test.hellonova.io`) is recorded; the
invite URL and token were not printed or written.

Flow:

- Preflight reached the interview.
- Greeting `"How are you today?"` answered with `intro.wav`; `"Sounds good?"` answered with
  `intro2.wav`.
- First real question: `"What is your notice period?"`
- Held silence for 8 s after the question was committed, polling for a new AI message.
- **No idle prompt appeared.** Spoke `generic-1.wav` (13.7 s).

| Metric | Value |
|---|---|
| Question (committed) -> speech start | **8155 ms** |
| Estimated silence from the AI's last word | **~10,155 ms** |
| Idle prompt | **none within 8 s** |
| Speech duration | 13,685 ms |
| Transcript source | `ui` |
| Speaker labels | `Neha`, `You` |
| Answer transcript | "I have around 2 years of QA experience, ... solid evidence." |
| Answer-only WER | **0.04** |

Notes:

- The capture commits a finished bubble about 2 s after it clears, so the true silence from the AI's
  last word is about 2 s longer than the measured question -> speech-start value. The 8 s wait
  therefore tested roughly **10 s of silence**.
- The first live run concatenated the two prelude answers with the job answer, so the initial
  all-lines WER was 0.73. Isolating the new candidate lines gives WER **0.04**.
  `spikes/live-probe.js` now waits for a new candidate line and saves the transcript lines.
- This is a lower bound, not a measured threshold: the probe tolerated roughly 10 s of silence on
  one question. The exact idle-prompt threshold remains **unknown**; a longer deliberate wait
  (e.g., 15 s) would be needed to find it, and that was not worth risking the invite.
- `transcriptSource` is `ui` with candidate lines, so the evaluator can see what the interviewer
  heard.

### Earlier live run (historical)

Evidence from the last captured full run (`reports/interview-2026-12-04T09-08-31-164Z/interview-data.json`):

- `transcriptSource: "ui"` with **24 candidate transcript lines** (49 total lines). The evaluator can see what the interviewer heard.
- **No "Are you still there?"** event in 18 turns / 10.2 minutes.
- The bot started speaking ~0 s after each question because audio was pre-generated, so that run did **not** prove tolerance of a think time.
- The site did tolerate long answers (10-32 s each) and gaps of up to ~33 s before the next AI line.

### OpenRouter TTS

Confirmed available: `POST https://openrouter.ai/api/v1/audio/speech` with 44 speech models at the time of writing (examples: `google/gemini-2.5-flash-tts`, `qwen/qwen3-tts-1.7b`, `mistralai/voxtral-mini-tts-2603`). No `OPENROUTER_API_KEY` is set, so no paid call was made. Edge TTS remains the default for the spike; the Phase 1 TTS engine is pluggable, so OpenRouter TTS can be added without changing `speak()`.

## Risks / assumptions to confirm

1. The live probe is a **single data point**: one question tolerated roughly 10 s of silence with no idle prompt. This is a lower bound, not a measured idle-prompt threshold. The threshold remains unknown; a longer deliberate wait (15 s+) would be needed to find it.
2. Edge TTS sends answer text to Microsoft's online service. Persona text will also go to OpenRouter and the chosen model's provider. This must be documented in the README.
3. Python/edge-tts was installed on this machine. CI/another machine needs the same, or the pluggable TTS fallback.
4. The exact idle-prompt threshold remains unknown. Phase 1 uses a configurable hard budget (default 9 s) rather than claiming a measured threshold.

## Environment changes

- Python 3.12.10 installed (user scope) and `edge-tts` 7.4.2 installed with pip.
- No new Node dependencies.
- No product code was changed in Phase 0.
