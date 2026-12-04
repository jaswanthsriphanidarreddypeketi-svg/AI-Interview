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

Scripts: `spikes/tts.js`, `spikes/voice-spike.js`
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

### Live probe

**Skipped: `INTERVIEW_URL` is not set and no fresh invite is available.** `.env` contains an old `INTERVIEW_URL`; it was not read into the process, not used, and not printed. The spike prints an explicit skip.

Evidence from the last captured live run (`reports/interview-2026-12-04T09-08-31-164Z/interview-data.json`):

- `transcriptSource: "ui"` with **24 candidate transcript lines** (49 total lines). The evaluator can see what the interviewer heard.
- **No "Are you still there?"** event in 18 turns / 10.2 minutes.
- The bot started speaking ~0 s after each question because audio was pre-generated, so the live run does **not** prove tolerance of 2-6 s think time.
- The site did tolerate long answers (10-32 s each) and gaps of up to ~33 s before the next AI line.
- **Idle-prompt threshold is unknown** and needs one deliberate live probe.

### OpenRouter TTS

Confirmed available: `POST https://openrouter.ai/api/v1/audio/speech` with 44 speech models at the time of writing (examples: `google/gemini-2.5-flash-tts`, `qwen/qwen3-tts-1.7b`, `mistralai/voxtral-mini-tts-2603`). No `OPENROUTER_API_KEY` is set, so no paid call was made. Edge TTS remains the default for the spike; the Phase 1 TTS engine is pluggable, so OpenRouter TTS can be added without changing `speak()`.

## Risks / assumptions to confirm

1. Live tolerance of 2-6 s think time (LLM + TTS) is unverified. If the site emits an idle prompt, the persona needs a filler or must answer the prompt.
2. Edge TTS sends answer text to Microsoft's online service. Persona text will also go to OpenRouter and the chosen model's provider. This must be documented in the README.
3. Python/edge-tts was installed on this machine. CI/another machine needs the same, or the pluggable TTS fallback.
4. The live site's idle prompt timing can only be measured with a fresh invite.

## Environment changes

- Python 3.12.10 installed (user scope) and `edge-tts` 7.4.2 installed with pip.
- No new Node dependencies.
- No product code was changed in Phase 0.
