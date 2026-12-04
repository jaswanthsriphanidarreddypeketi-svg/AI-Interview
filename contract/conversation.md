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
| `i` | integer >= 0 | yes | Stable turn id, unique and strictly increasing in array order. Booleans are rejected. Usually 0-based; gaps are allowed. |
| `speaker` | string | yes | `"interviewer"` or `"candidate"`. |
| `kind` | string | yes | `greeting`, `question`, `ack`, `reminder`, `outro`, `answer`, or `unknown`. |
| `text` | string | yes | What the evaluator reads for this turn. Non-empty. |
| `t` | number >= 0 | yes | Transcript clock, in seconds. Finite. Must not decrease in array order. |
| `ackText` | string | no | Acknowledgement part when the raw bubble contains an ack plus a question. |
| `questionText` | string | no | Question part when the raw bubble contains an ack plus a question. |
| `wer` | number >= 0 | no | Word error rate of what the interviewer heard vs what the candidate intended. Finite and may exceed 1. |
| `textSource` | string | no | `"heard"` or `"intended"`. Omitted means `"heard"` for candidate turns. |

Unknown turn keys are rejected. `i` values must be unique and strictly increasing; array order is the
conversation order. `t` may stay equal between consecutive turns, but it must not go backwards.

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

### Clock and capture lag

`t` is the platform transcript clock, in seconds. The candidate UI commits a finished AI bubble
about **2 seconds** after the AI stops speaking, so a turn's `t` can be ~2 s later than the real
event. This is a producer-side measurement limit, not a schema error. Consumers that check reminder
timing must use a tolerance of at least 2 s (recommended 3 s). The producer never mixes the
transcript clock with the bot's internal run clock.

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

`speaker` and `kind` must be consistent. The evaluator uses "turns after a candidate answer" to
locate the next question, so an interviewer turn must never carry `answer` and a candidate turn must
never carry an interviewer-only kind.

| Speaker | Allowed kinds |
|---|---|
| `interviewer` | `greeting`, `question`, `ack`, `reminder`, `outro`, `unknown` |
| `candidate` | `answer`, `unknown` |

## Validation

Hand-written validators exist on both sides:

- Node: `src/persona/contract.js`
- Python: `eval/contract.py`

Both reject:

- unknown top-level or turn keys;
- any `schema` other than `1` (including `"1"` and `true`);
- wrong types, missing required keys, empty `text`, negative `t` or `wer`;
- `i` or `t` supplied as a boolean, and non-finite `t` or `wer` (`NaN`, `Infinity`);
- unknown `speaker`, `kind`, or `textSource` values;
- an inconsistent `speaker`/`kind` pair;
- duplicate `i`;
- an `i` that does not increase in array order;
- a `t` that decreases in array order;
- duplicate keys inside a JSON object, detected when loading a file.

Neither validator treats the word `resume` specially. The interviewer may legitimately say it.

### Error codes

Errors are `{ "code", "message" }` objects. The code is stable; the message is for humans.

| Code | Meaning |
|---|---|
| `not_object` | The whole document is not a JSON object. |
| `unknown_key` | An unknown top-level or turn key. |
| `bad_schema` | `schema` is missing or not `1`. |
| `turns_not_array` | `turns` is not an array. |
| `turn_not_object` | A turn is not an object. |
| `bad_index` | `i` is not a non-negative integer (booleans rejected). |
| `duplicate_index` | Two turns share an `i`. |
| `bad_index_order` | `i` does not increase in array order. |
| `bad_speaker` | Unknown `speaker`. |
| `bad_kind` | Unknown `kind`. |
| `bad_speaker_kind` | `speaker` and `kind` are inconsistent. |
| `bad_text` | Missing or blank `text`. |
| `bad_time` | `t` is not a finite number `>= 0`. |
| `bad_optional_text` | Present `ackText` or `questionText` is blank. |
| `bad_wer` | Present `wer` is not a finite number `>= 0`. |
| `bad_text_source` | Unknown `textSource`. |
| `bad_time_order` | `t` decreases in array order. |
| `duplicate_key` | A JSON object repeats a key (file load only). |
| `url_leak` | A text field contains the invite URL or a token (Python only). |
| `invalid_json` | The file is not valid JSON (CLI only). |

### Shared fixtures

The positive fixtures are `contract/fixtures/*.json`. The negative cases are
`contract/fixtures/invalid/*.json`, listed with their expected code in
`contract/fixtures/invalid/cases.json`. Both `scripts/selftest-contract.js` and
`eval/tests/test_contract.py` read that manifest, so the two validators cannot drift apart
without a test failing. A case with `"mode": "load"` is exercised through `loadConversation` /
`load_conversation`; every other case is exercised through `validateConversation` /
`validate_conversation`.

### Duplicate JSON keys

`JSON.parse` and Python's `json.loads` both keep the last value of a duplicated key. Both loaders
detect duplicates instead: Node scans the valid JSON text, and Python uses `object_pairs_hook`.
A hand-edited file with two `text` keys is rejected with `duplicate_key`.

### Python-only privacy checks

When `INTERVIEW_URL` is set (or `--interview-url` is passed), the Python validator rejects any
`text`, `ackText`, or `questionText` containing:

- the full URL;
- the value of a token-like query parameter (`invite`, `token`, `key`, `code`, `secret`, `access`,
  `auth`, or any value of 12+ characters);
- a token-like path segment (16+ characters of `[A-Za-z0-9_-]`).

It also emits a warning (not an error) for any URL in those text fields.

Error messages never echo the `INTERVIEW_URL` value, the query value, or the path segment.

## Privacy

The file must never contain:

- persona names, resumes, skills, or any candidate-module data beyond the spoken answer text;
- the interview invite URL or token;
- API keys.

The producer writes only `new URL(url).origin` in metadata, never the invite URL. The evaluator is
blind to the persona: it sees only this conversation file and the interviewer's own prompt.

`candidate-log.json` is a separate internal tuning file, not evaluator input. It may contain the
persona `id`, model, and per-turn latency, but never the persona name or the invite URL/token.

## Example

See `contract/conversation.example.json` and the fixtures in `contract/fixtures/`.
