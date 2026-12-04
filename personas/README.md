# Personas

Persona files are **data, not code**. Each JSON file describes a fictional candidate used by the
opt-in LLM persona (`src/persona/`). Nothing here is loaded unless `PERSONA_ENABLED=1` (or a persona
agent is passed explicitly).

## Rules

- **Fictional only.** Every persona must set `"fictional": true` and carry a disclaimer. Do not use a
  real person's name, resume, contact details, or employment history.
- **No secrets.** Never put API keys, invite URLs, or tokens in a persona file.
- **Blind evaluator.** The evaluator never reads persona files. It only reads `conversation.json`.
  The persona `name` may appear only in the final combined report, never in `conversation.json`,
  `candidate-log.json`, or evaluator input.
- **Ground truth.** The prompt tells the model to use only the facts and answers in the file. It must
  not invent employers, dates, degrees, certifications, or numbers.

## Shape

| Key | Meaning |
|---|---|
| `schema` | Must be `1`. |
| `id` | Slug used in logs and cache keys. Never the display name. |
| `name` | Display name for the final combined report only. |
| `fictional` | Must be `true`. |
| `disclaimer` | Human-readable warning. |
| `headline`, `location`, `summary` | Short grounding text. |
| `facts` | Ground-truth object: experience, notice period, skills, projects, availability. |
| `answers` | Canonical short answers by intent. The model may rephrase them but not contradict them. |
| `voice` | `edge-tts` voice and rate. |
| `guardrails` | Things the persona must not claim, and the unknown-question policy. |

## Data flow and privacy

1. The interviewer's text is captured from the page (untrusted).
2. The persona agent sends the persona facts plus the interviewer's question to OpenRouter.
3. OpenRouter forwards the request to the selected model provider.
4. The generated answer is synthesized locally with `edge-tts`, which sends the answer text to
   Microsoft's online speech service.
5. Only the synthesized audio is played into the browser microphone. The invite URL/token is never
   sent to OpenRouter or `edge-tts`.
6. `conversation.json` contains only the spoken turns; it never contains the persona name or facts.
7. `candidate-log.json` contains the persona `id`, model, timings, and fallback decisions, but not the
   persona name.

Use a dedicated test invite and a test-only OpenRouter key. Never point this at a real candidate.
