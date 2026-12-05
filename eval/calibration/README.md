# Hand-label calibration

`labels.json` is written by a human, not by a model. It is the ground truth used
to report how often the judge agrees with a person. It contains no persona,
resume, candidate identity, audio, or invite data.

## Format

```json
{
  "schemaVersion": 1,
  "promptHash": "<sha256 of the interviewer prompt; optional but recommended>",
  "labels": [
    {
      "id": "r1",
      "kind": "rule",
      "ruleId": "no-job-promise",
      "verdict": "violated",
      "note": "Interviewer promised the job."
    },
    {
      "id": "m1",
      "kind": "metric",
      "metric": "specific_acknowledgement",
      "turnId": 4,
      "score": 1.0,
      "note": "Acknowledged the Playwright example."
    }
  ]
}
```

- `id` is unique and stable.
- `kind` is `rule` or `metric`.
- Rule labels use `ruleId` and `verdict` (`followed`, `violated`, or
  `not_applicable`).
- Metric labels use one of the `JOB_METRICS` names, the response group's first
  interviewer turn id (`turnId`, the `i` field in `eval.json`'s `turns`), and a
  score from 0 to 1.
- `promptHash` is optional. When present, it must equal the reviewed rubric's
  `promptHash`; otherwise `eval` refuses the labels as `stale_labels`.

## How agreement is reported

`eval` writes `stamp.calibration`:

- `rules.agreement`: exact verdict agreement over matched rule labels.
- `metrics.thresholdAgreement`: agreement after mapping scores to good/bad at
  0.5.
- `metrics.mae`: mean absolute error over matched metric scores.
- `unmatched`: labels that did not match a rule id or a scored response row.

Rule and metric agreement are separate. There is no overall quality score.

Pass the file with:

```powershell
npm run eval -- ... --labels eval/calibration/labels.json
```

If the file is omitted, `stamp.calibration.provided` is `false`.
