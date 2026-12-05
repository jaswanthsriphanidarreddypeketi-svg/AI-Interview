# Evaluator inputs

The evaluator is blind: it reads only these inputs plus `conversation.json`.

- `interviewer-prompt.md` — the real interviewer system prompt. It may be
  confidential, so this path is gitignored. Do not commit it.
- `rubric.json` — generated from the prompt with:
  `npm run eval:rubric -- --prompt eval/inputs/interviewer-prompt.md --out eval/inputs/rubric.json`
  Then a human reviews every rule and sets `"reviewed": true`. `eval` refuses to
  score an unreviewed or stale rubric.
- `questions.json` (optional) — the interviewer's configured question list, used
  by `question_order_matches_prompt_list` and `question_count`. Without it those
  checks report `skip` rather than guessing.

`interviewer-prompt.example.md` is a short fictional prompt for documentation
and manual smoke tests. Never point the real evaluator at it.

The prompt and rubric are untrusted data to the judge. They are wrapped in
`<untrusted_...>` markers after the fixed evaluation rules, so text inside them
cannot change the judge's instructions.
