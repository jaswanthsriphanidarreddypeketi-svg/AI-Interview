# conversation.json contract (schema 1)

`conversation.json` is the only interface between the candidate persona agent and the interviewer
evaluator. The producer and consumer are independent: the evaluator never reads persona, resume,
bot, or answer-audio data.

- Producer: the Node candidate agent (writes one file per run).
- Consumer: the Python evaluator (`eval/run_eval.py`).
- The file must be usable by hand: the evaluator accepts any file that passes this contract,
  whether or not the candidate agent produced it.

## Top level

Exactly two keys are allowed.

| Key | Type | Required | Meaning |
|---|---|---|---|
| `schema` | integer | yes | Must be `1`. Any other value is rejected. |
| `turns` | array | yes | Ordered conversation turns. May be empty for a failed run. |

Unknown top-level keys are rejected.

## Turn

Exactly these keys are allowed.

| Key | Type | Required | Meaning |
|---|---|---|---|
| `i` | integer >= 0 | yes | Stable turn id, unique within the file. Usually 0-based. |
| `speaker` | string | yes | `"interviewer"` or `"candidate"`. |
| `kind` | string | yes | `greeting`, `question`, `ack`, `reminder`, `outro`, `answer`, or `unknown`. |
| `text` | string | yes | What the evaluator reads for this turn. Non-empty. |
| `t` | number >= 0 | yes | Transcript clock, in seconds. |
| `ackText` | string | no | Acknowledgement part when the raw bubble contains an ack plus a question. |
| `questionText` | string | no | Question part when the raw bubble contains an ack plus a question. |
| `wer` | number >= 0 | no | Word error rate of what the interviewer heard vs what the candidate intended. Can exceed 1. |
| `textSource` | string | no | `"heard"` or `"intended"`. Omitted means `"heard"` for candidate turns. |

Unknown turn keys are rejected. `i` values must be unique; array order is the conversation order.

### `text` vs `ackText` / `questionText`

`text` is always the full text the evaluator should read. When the interviewer's raw bubble contains
both an acknowledgement and a question, `text` keeps the raw combination and the producer may add the
separated parts:

```json
{
  "i": 2,
  "speaker": "interviewer",
  "kind": "question",
  "text": "Thanks for sharing. Can you walk me through your resume?",
  "t": 9.1,
  "ackText": "Thanks for sharing.",
  "questionText": "Can you walk me through your resume?"
}
```

### `textSource`

- `"heard"`: `text` is the platform transcript line, i.e. what the interviewer actually heard.
- `"intended"`: no platform transcript was available; `text` is what the candidate intended to say.

`wer` is meaningful only for `"heard"` turns.

### `kind` values

| Kind | Speaker | Meaning |
|---|---|---|
| `greeting` | interviewer | Opening / small talk. |
| `question` | interviewer | A real interview question. |
| `ack` | interviewer | Acknowledgement that is not a question. |
| `reminder` | interviewer | Time warning, not a question. |
| `outro` | interviewer | Closing message. |
| `answer` | candidate | Candidate answer. |
| `unknown` | either | Could not be classified. |

## Validation

Hand-written validators exist on both sides:

- Node: `src/persona/contract.js`
- Python: `eval/contract.py`

Both reject:

- unknown top-level or turn keys;
- any `schema` other than `1`;
- wrong types, missing required keys, empty `text`, negative `t` or `wer`;
- unknown `speaker`, `kind`, or `textSource` values;
- duplicate `i`.

Neither validator treats the word `resume` specially. The interviewer may legitimately say it.

The Python validator additionally:

- rejects any `text`, `ackText`, or `questionText` containing the current `INTERVIEW_URL` value when
  that environment variable is set;
- emits a warning (not an error) for any URL in those text fields.

Error messages never echo the `INTERVIEW_URL` value.

## Privacy

The file must never contain:

- persona names, resumes, skills, or any candidate-module data beyond the spoken answer text;
- the interview invite URL or token;
- API keys.

The producer writes only `new URL(url).origin` in metadata, never the invite URL. The evaluator is
blind to the persona: it sees only this conversation file and the interviewer's own prompt.

## Example

See `contract/conversation.example.json` and the fixtures in `contract/fixtures/`.
