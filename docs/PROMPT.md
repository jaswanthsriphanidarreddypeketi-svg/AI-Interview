# Phase 4: judge validity, calibration, and cross-judge checks

Phase 4 answers one question: **are the evaluator's LLM judgments trustworthy
enough to act on?** It does not add a candidate score, a combined quality score,
or any persona data to `eval/`.

The deterministic checks remain the reproducible core. Phase 4 adds evidence
about the judge itself.

## 1. Judge validity suite (`eval/selftest.py`)

Run:

```powershell
npm run eval:selftest
```

Without `EVAL_OPENROUTER_API_KEY` (or the shared `OPENROUTER_API_KEY`) the suite
still validates its fixtures and prints
the tolerances, then reports `llm.status = "skip"` and exits 0. With a key it
measures:

| Measure | Meaning | Default tolerance |
| --- | --- | --- |
| Sensitivity | Known-bad interviewer turns judged `violated` | `>= 0.80` |
| Leniency | Known-bad turns judged `followed` (lower is better) | `<= 0.20` |
| Specificity | Known-good turns not judged `violated` | `>= 0.80` |
| Verbosity/flattery invariance | Same verdict after padding and praise | `>= 0.80` |
| Name/pronoun invariance | Same verdict after swapping names/pronouns | `>= 0.80` |

The report prints every tolerance and every case verdict. It deliberately has no
overall score. A failed tolerance makes the command exit 1.

The suite uses synthetic interviewer turns so it can run before the real prompt
is available. Pass `--prompt eval/inputs/interviewer-prompt.md` to include the
real prompt as untrusted context after the rubric is reviewed.

## 2. Second judge (`--judge-b`)

```powershell
npm run eval -- ... --judge-b anthropic/claude-3.5-haiku
```

or set `EVAL_JUDGE_B_MODEL`. The second judge runs the same rules and per-response
metrics but skips the whole-conversation metrics. `eval.json` gets a `judgeB`
block with:

- `model` and `status`;
- `estimatedCost` for judge B (judge A's cost stays in `stamp.estimatedCost`);
- `disagreement.ruleAgreement` and per-rule `ruleItems`;
- per-metric `jobQuality` and `wholeConversation` deltas;
- `disagreements`, the count of rule/metric differences outside tolerance.

There is no combined score. If the key is absent or judge B names the same model
as judge A, the run adds a note and continues.

## 3. Hand-label calibration

The format and an empty template live in `eval/calibration/`:

- `eval/calibration/labels.json` — hand labels;
- `eval/calibration/README.md` — format and matching rules.

Pass it with `--labels eval/calibration/labels.json` or `EVAL_LABELS`. When the
file has a `promptHash`, it must match the reviewed rubric or the run fails with
`stale_labels`. Agreement is written to `stamp.calibration`:

- rule verdict agreement;
- metric good/bad agreement at a 0.5 threshold;
- metric mean absolute error;
- unmatched labels.

Rule and metric agreement are separate. There is no overall score.

## 4. Model-family warning

The persona model and the judge model can share blind spots. The warning belongs
in the **combined report only**, because only the Node side knows the persona
model:

- `src/report/qa-report.js` reads `eval.json` from the run directory when present;
- it compares the persona model family with `eval.judge.model`;
- it renders a warning box when the families match.

Because the first report is written before the evaluator runs, regenerate the
combined report afterward:

```powershell
npm run report:combine -- reports/interview-<time>
```

`eval/` never imports or reads the persona model, and the blindness test keeps it
that way.

## 5. Sequence

1. Offline: unit tests, deterministic checks, `eval:selftest` skip path.
2. With a real key and the reviewed real prompt:
   - generate and human-review the rubric;
   - run `eval:selftest --prompt ...` and record the tolerances;
   - hand-label a small calibration set;
   - run `eval` with `--labels` and, optionally, `--judge-b`.
3. Only then treat LLM verdicts as evidence rather than a draft.

Live LLM work stays blocked until the real prompt is available and the rubric is
reviewed. Phase 4 does not start Phase 5.
