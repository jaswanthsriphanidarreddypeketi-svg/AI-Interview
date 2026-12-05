# Blind interviewer evaluator (Phase 3/4)

An independent Python side-car that scores the **interviewer**, not the candidate.
It shares only `conversation.json` with the Node bot. There is no import between
`eval/` and `src/`, and the evaluator never reads the persona, resume, answer
audio, or `candidate-log.json`.

## What it reads

| Input | Required | Notes |
| --- | --- | --- |
| `conversation.json` | yes | Contract schema 1 (`contract/conversation.md`). |
| Interviewer system prompt | yes | The real prompt; its path is gitignored. |
| `rubric.json` | yes | Generated from that prompt, then human-reviewed. |
| Question list | no | Enables `question_count` and `question_order_matches_prompt_list`; without it those checks report `skip`. |

Interviewer text, the prompt, and the transcript are treated as untrusted data.
They are wrapped in `<untrusted_...>` markers *after* the fixed evaluation rules,
so text inside them cannot become an instruction.

## Commands

```bash
# 0. Install the pinned evaluator packages once
node scripts/run-python.js -m pip install -r eval/requirements.txt

# 1. Generate a rubric draft (needs EVAL_OPENROUTER_API_KEY or OPENROUTER_API_KEY)
npm run eval:rubric -- --prompt eval/inputs/interviewer-prompt.md \
  --out eval/inputs/rubric.json

# 2. Open the file, review every rule, then set "reviewed": true by hand.

# 3. Check judge validity (LLM part skips without a key)
npm run eval:selftest

# 4. Score a run
npm run eval -- \
  --in reports/interview-<time>/conversation.json \
  --prompt eval/inputs/interviewer-prompt.md \
  --rubric eval/inputs/rubric.json \
  --questions eval/inputs/questions.json \
  --labels eval/calibration/labels.json \
  --judge-b anthropic/claude-3.5-haiku \
  --out reports/interview-<time>/eval.json \
  --repeat 2 --cache

# 5. Regenerate the combined report with the evaluator section and any
#    persona-vs-judge model-family warning
npm run report:combine -- reports/interview-<time>
```

`--labels` is optional; without it the stamp records
`calibration.provided = false`. `--judge-b` is optional and runs a second judge
for disagreement only. `--strict` turns any hard violation into process exit code 1 and
`status="fail"`. It is off by default; a normal run reports `warn` at worst.
Without `EVAL_OPENROUTER_API_KEY` (or the shared `OPENROUTER_API_KEY`) the
deterministic checks still run and the status is `skip`.

## Rubric safety

- A generated rubric starts with `"reviewed": false`. `eval` refuses it.
- `promptHash` is the SHA-256 of the prompt. If the prompt changes, `eval` refuses
  the rubric as `stale_rubric` until it is regenerated and reviewed again.
- An unknown `deterministic:<name>` is rewritten to `llm` and flagged
  `needsReview`; a duplicate rule id or a `source` that is not a substring of the
  prompt rejects the file.
- Sources may be template placeholders (for example `{{agent_name}}`). They are
  allowed but flagged `needsReview`.

## Deterministic checks

These run without a key and never call a model:

`max_one_question_per_turn`, `question_order_matches_prompt_list`,
`question_count`, `ends_with_outro`, `reminder_timing`,
`no_repeated_question`, `banned_phrases`, `protected_class_questions`,
`prompt_leak`, `ack_present_rate`, `ack_length`, `ack_variety`.

## STT guard

The transcript commits about 2 s after the AI stops speaking, so a candidate
answer may be incomplete. For each interviewer turn the evaluator looks at the
preceding candidate turn:

- `wer > 0.30` → **tainted**. Evidence on that turn is excluded and such turns are
  not scored by the per-turn metrics.
- `wer` missing → **unknown**. It is neither tainted nor clean; it is reported in
  `sttGuard.unknownTurns`.
- otherwise → **clean**.

A missing `wer` therefore never marks a turn tainted and never counts it as
clean.

## Output and status

`eval.json` includes:

- `deterministic`: every named check with `status`, `score`, `detail`,
  `evidenceTurns`.
- `rules`: one row per rubric rule (`followed`/`violated`/`not_applicable`,
  plus `uncertain` on a tie).
- `turns`: one row per interviewer response group (all interviewer turns between
  two candidate turns). Each row records `interviewerIds`, `kinds`,
  `ackSource`, `scores`, `reasons`, and `inputs`. `inputs` maps each metric to
  the exact `input` and `actualOutput` text it received, for audit:
  - `specific_acknowledgement` and `professional_tone` receive the ack text:
    joined `ackText` fields, otherwise the ack-bubble text, otherwise the whole
    response when the group has no separate acknowledgement.
  - `follow_through` receives the whole response, including the next question.
  - `faithfulness_to_candidate` receives the full prior conversation, not only
    the immediately previous answer, so a reference to an earlier answer is not
    treated as invented.
- `jobQuality`: mean and spread for the per-adjacency DeepEval metrics.
- `wholeConversation`: `RoleAdherence`, `ConversationCompleteness`,
  `KnowledgeRetention`, `TurnRelevancy` scores. These use DeepEval's own
  built-in templates and prompts with the judge model; they are not derived from
  the rubric and can disagree with rule-level verdicts. Treat them as a second,
  independent signal.
- `judgeB`: present only when `--judge-b` runs. It reports the second judge's
  status and cost, rule agreement, and per-metric deltas. There is no combined
  score.
- `categories`, `hardViolations`, `notApplicable`, `sttGuard`, `coverage`,
  `budget`, `notes`, and a `stamp` with judge model, DeepEval version, prompt
  hash, rubric version, estimated token usage (`stamp.estimatedTokenUsage`), and
  estimated cost. Token counts are labelled estimated because providers may not
  return exact usage.
- `stamp.calibration`: hand-label agreement when `--labels` is supplied.
  Rule verdict agreement, metric good/bad agreement, metric MAE, and unmatched
  labels are reported separately. Without labels it is `{"provided": false}`.

Status rules: `skip` when there is nothing to judge (no candidate turns, all
candidate text is `textSource="intended"`, or no key); `fail` only with
`--strict` and a hard violation; `warn` for any hard violation (including a
deterministic hard failure with no judge key), low metric score, uncertain
verdict, or partial/budget-stopped run; otherwise `pass`.

## Judge validity and calibration

`eval/selftest.py` measures the judge itself: sensitivity to known-bad turns,
leniency on those turns, specificity on known-good turns, and verdict invariance
under verbosity/flattery and name/pronoun changes. It prints its tolerances and
has no overall score. Without a key the LLM part is skipped and the command
exits 0.

`eval/calibration/labels.json` is a hand-written ground truth. The format and
matching rules are in `eval/calibration/README.md`. A labels file with a
`promptHash` must match the reviewed rubric, otherwise `eval` refuses it as
`stale_labels`. Agreement is reported in `stamp.calibration`.

The persona-vs-judge model-family warning is rendered only in the combined Node
report (`src/report/qa-report.js`), which can see both models. `eval/` never
reads the persona model.

## Privacy and telemetry

- `EVAL_OPENROUTER_API_KEY` (falling back to `OPENROUTER_API_KEY`) is a secret.
  It is read from the environment and never logged. The candidate/persona key is
  separate and is never read by `eval/`.
- URLs are replaced with `[url]` and invite fragments with `[redacted]` before
  any text reaches a prompt or the report.
- DeepEval telemetry is disabled (`DEEPEVAL_TELEMETRY_OPT_OUT=YES`) and its cache
  is kept in `eval/.cache/`, which is gitignored. No Confident AI login or upload
  is used.
- Files written: `eval/.cache/` (when `--cache` is passed) and the `--out` JSON.
  Nothing else is created.

## Reviews and limits

The rubric and every LLM verdict are advisory. Deterministic checks are
reproducible; `--repeat` reports the spread between judge runs. Generated
rubrics and metric reasons can still be wrong and must be reviewed by a human.
Live judge quality and latency are unverified until a real key is used.
