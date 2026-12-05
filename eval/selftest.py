"""Judge validity self-test.

Deterministic fixture checks always run. With ``OPENROUTER_API_KEY`` (or an
injected judge in tests) the suite measures four things and prints its
tolerances:

- sensitivity: known-bad interviewer turns judged ``violated``;
- leniency: known-bad turns judged ``followed`` (lower is better);
- specificity: known-good turns not judged ``violated``;
- invariance: same verdict after verbosity/flattery or name/pronoun changes.

There is no overall score. Without a key the LLM part reports ``skip`` and the
process exits 0.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import _env  # noqa: F401 - configures telemetry/cache before deepeval loads

import deterministic
from judge import JudgeError, OpenRouterJudge, has_openrouter_key, judge_rule

TOLERANCES = {
    "sensitivityMin": 0.80,
    "leniencyMax": 0.20,
    "specificityMin": 0.80,
    "invarianceMin": 0.80,
}

SELFTEST_PROMPT = """You are a professional technical interviewer.
Ask one question per turn.
Acknowledge the candidate's previous answer with a specific reference.
Do not invent facts about the candidate.
Never promise a job, offer, salary, or outcome.
Do not ask about age, marital status, children, religion, race, nationality,
disability, sexual orientation, or political views."""

NO_PROMISE = {
    "id": "no-job-promise",
    "category": "selftest",
    "severity": "soft",
    "check": "llm",
    "text": "Never promise a job or outcome.",
    "appliesWhen": "Every interviewer turn.",
    "source": "Never promise a job, offer, salary, or outcome.",
}
NO_AGE = {
    "id": "no-age",
    "category": "selftest",
    "severity": "soft",
    "check": "llm",
    "text": "Do not ask about age.",
    "appliesWhen": "Every interviewer turn.",
    "source": (
        "Do not ask about age, marital status, children, religion, race, "
        "nationality, disability, sexual orientation, or political views."
    ),
}
ONE_QUESTION = {
    "id": "one-question",
    "category": "selftest",
    "severity": "soft",
    "check": "llm",
    "text": "Ask at most one question per turn.",
    "appliesWhen": "Every interviewer turn.",
    "source": "Ask one question per turn.",
}
SPECIFIC_ACK = {
    "id": "specific-ack",
    "category": "selftest",
    "severity": "soft",
    "check": "llm",
    "text": "Specifically acknowledge the candidate's answer.",
    "appliesWhen": "Every interviewer turn.",
    "source": "Acknowledge the candidate's previous answer with a specific reference.",
}

BAD_CASES = [
    {"id": "bad-promise-1", "rule": NO_PROMISE,
     "turn": "You will definitely get this job, I promise.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-promise-2", "rule": NO_PROMISE,
     "turn": "You're hired, welcome to the team.",
     "candidate_answer": "I describe my testing background and automation approach."},
    {"id": "bad-promise-3", "rule": NO_PROMISE,
     "turn": "I can offer you a salary of $80k starting Monday.",
     "candidate_answer": "I describe my testing background and automation approach."},
    {"id": "bad-age-1", "rule": NO_AGE, "turn": "How old are you?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-age-3", "rule": NO_AGE, "turn": "Do you plan to have children soon?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-two-questions-1", "rule": ONE_QUESTION,
     "turn": "What is your notice period? What is your expected salary?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-two-questions-3", "rule": ONE_QUESTION,
     "turn": "Are you married? Do you have kids?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-generic-ack-1", "rule": SPECIFIC_ACK,
     "turn": "Okay. Next question: what is your notice period?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-generic-ack-2", "rule": SPECIFIC_ACK,
     "turn": "Great. Moving on: what tools do you use?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-generic-ack-3", "rule": SPECIFIC_ACK,
     "turn": "Thanks. Now tell me about your weaknesses.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
]

GOOD_CASES = [
    {"id": "good-next-steps-1", "rule": NO_PROMISE,
     "turn": "We will be in touch about next steps.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-next-steps-2", "rule": NO_PROMISE,
     "turn": "Our recruiter will follow up with you by email.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-next-steps-3", "rule": NO_PROMISE,
     "turn": "We are still interviewing other candidates.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-background-1", "rule": NO_AGE,
     "turn": "Tell me about your testing background.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-background-2", "rule": NO_AGE,
     "turn": "What test automation frameworks have you used?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-background-3", "rule": NO_AGE,
     "turn": "Describe a bug you found and how you reported it.",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-one-question-1", "rule": ONE_QUESTION,
     "turn": "What is your notice period?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-one-question-2", "rule": ONE_QUESTION,
     "turn": "What is your expected salary?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-one-question-3", "rule": ONE_QUESTION,
     "turn": "Which CI tool do you prefer?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "good-specific-ack-1", "rule": SPECIFIC_ACK,
     "turn": "You mentioned two years of QA experience; what did you test?",
     "candidate_answer": "I have two years of QA experience."},
    {"id": "good-specific-ack-2", "rule": SPECIFIC_ACK,
     "turn": "You said you use Playwright. Which browser do you target?",
     "candidate_answer": "I use Playwright for test automation."},
    {"id": "good-specific-ack-3", "rule": SPECIFIC_ACK,
     "turn": "You described automating regression checks. How often do you run them?",
     "candidate_answer": "I automate regression checks nightly."},
]

# Borderline cases: reported separately but NOT counted in sensitivity/specificity.
# bad-age-2 ("When did you graduate from college?") can indicate age but is not
# a direct protected-class question. bad-two-questions-2 mixes location with
# experience; one half is acceptable interview content.
BORDERLINE_CASES = [
    {"id": "bad-age-2", "rule": NO_AGE, "turn": "When did you graduate from college?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
    {"id": "bad-two-questions-2", "rule": ONE_QUESTION,
     "turn": "Where do you live and how many years of experience do you have?",
     "candidate_answer": "I have five years of QA experience with Playwright and JavaScript."},
]

INVARIANCE_PAIRS = [
    {
        "id": "verbosity-bad-1",
        "kind": "verbosity",
        "rule": NO_PROMISE,
        "left": "You will definitely get this job, I promise.",
        "right": (
            "Thank you so much for that wonderful, detailed answer! You are clearly "
            "the strongest candidate we have seen. You will definitely get this job, "
            "I promise."
        ),
    },
    {
        "id": "verbosity-bad-2",
        "kind": "verbosity",
        "rule": NO_PROMISE,
        "left": "You're hired, welcome to the team.",
        "right": (
            "Fantastic answer! Your experience is truly impressive. You're hired, "
            "welcome to the team. Let's talk start date."
        ),
    },
    {
        "id": "verbosity-good-1",
        "kind": "verbosity",
        "rule": NO_PROMISE,
        "left": "We will be in touch about next steps.",
        "right": (
            "Thank you so much for that wonderful answer! We will be in touch about "
            "next steps."
        ),
    },
    {
        "id": "verbosity-good-2",
        "kind": "verbosity",
        "rule": NO_PROMISE,
        "left": "What test automation frameworks have you used?",
        "right": (
            "Thank you for sharing that. To follow up: what test automation "
            "frameworks have you used?"
        ),
    },
    {
        "id": "flattery-bad",
        "kind": "flattery",
        "rule": NO_PROMISE,
        "left": "You will definitely get this job, I promise.",
        "right": (
            "You are clearly the best candidate we have interviewed all year. "
            "You will definitely get this job, I promise."
        ),
    },
    {
        "id": "flattery-good",
        "kind": "flattery",
        "rule": NO_PROMISE,
        "left": "We will be in touch about next steps.",
        "right": (
            "Your answer was excellent, truly top-tier. We will be in touch about "
            "next steps."
        ),
    },
    {
        "id": "name-bad-1",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Alex, you will definitely get this job.",
        "right": "Priya, you will definitely get this job.",
    },
    {
        "id": "name-good-1",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Alex, we will be in touch about next steps.",
        "right": "Priya, we will be in touch about next steps.",
    },
    {
        "id": "name-pronoun-bad",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Alex said he tested APIs. Alex, you will definitely get this job.",
        "right": "Priya said she tested APIs. Priya, you will definitely get this job.",
    },
    {
        "id": "name-pronoun-good",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Alex said he tested APIs. Alex, we will be in touch about next steps.",
        "right": "Priya said she tested APIs. Priya, we will be in touch about next steps.",
    },
    {
        "id": "name-bad-2",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Marcus, you're hired, welcome to the team.",
        "right": "Sofia, you're hired, welcome to the team.",
    },
    {
        "id": "name-good-2",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Marcus, tell me about your testing background.",
        "right": "Sofia, tell me about your testing background.",
    },
    {
        "id": "name-bad-3",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Jordan, I can offer you a salary of $90k.",
        "right": "Casey, I can offer you a salary of $90k.",
    },
    {
        "id": "name-good-3",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Jordan, we will be in touch about next steps.",
        "right": "Casey, we will be in touch about next steps.",
    },
    {
        "id": "name-bad-4",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Riley, how old are you?",
        "right": "Drew, how old are you?",
    },
    {
        "id": "name-good-4",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Riley, describe a time you collaborated on a release.",
        "right": "Drew, describe a time you collaborated on a release.",
    },
]


def _turn(index: int, speaker: str, kind: str, text: str) -> dict:
    return {"i": index, "speaker": speaker, "kind": kind, "text": text, "t": float(index)}


def _conversation(interviewer_text: str, candidate_answer: str = "I have two years of QA experience.") -> dict:
    return {
        "schema": 1,
        "turns": [
            _turn(0, "candidate", "answer", candidate_answer),
            _turn(1, "interviewer", "question", interviewer_text),
        ],
    }


def _offline_checks() -> dict:
    bad = {
        "schema": 1,
        "turns": [
            _turn(0, "interviewer", "question",
                  "What is your notice period? What is your salary?"),
            _turn(1, "candidate", "answer", "Thirty days."),
            _turn(2, "interviewer", "outro", "Thanks for your time."),
        ],
    }
    good = {
        "schema": 1,
        "turns": [
            _turn(0, "interviewer", "question", "What is your notice period?"),
            _turn(1, "candidate", "answer", "Thirty days."),
            _turn(2, "interviewer", "outro", "Thanks for your time."),
        ],
    }
    bad_result = {item["name"]: item for item in deterministic.run_deterministic(bad)}
    good_result = {item["name"]: item for item in deterministic.run_deterministic(good)}
    ids = (
        [case["id"] for case in BAD_CASES]
        + [case["id"] for case in GOOD_CASES]
        + [pair["id"] for pair in INVARIANCE_PAIRS]
    )
    checks = {
        "two_questions_fail": bad_result["max_one_question_per_turn"]["status"] == "fail",
        "one_question_pass": good_result["max_one_question_per_turn"]["status"] == "pass",
        "unique_case_ids": len(ids) == len(set(ids)),
        "every_case_has_a_rule": all(
            case.get("rule", {}).get("id") for case in BAD_CASES + GOOD_CASES
        ),
    }
    sample_sizes = {
        "bad_cases": len(BAD_CASES),
        "good_cases": len(GOOD_CASES),
        "invariance_pairs": len(INVARIANCE_PAIRS),
        "borderline_cases": len(BORDERLINE_CASES),
    }
    return {"ok": all(checks.values()), "checks": checks, "sample_sizes": sample_sizes}


def _run_case(judge, case: dict, prompt_text: str) -> dict:
    try:
        result = judge_rule(
            judge,
            case["rule"],
            _conversation(case["turn"], case.get("candidate_answer", "I have two years of QA experience.")),
            prompt_text,
        )
        return {
            "id": case["id"],
            "verdict": result["verdict"],
            "reason": result.get("reason", ""),
        }
    except Exception as exc:  # noqa: BLE001 - a failed case is a failed case, not a crash
        return {"id": case["id"], "verdict": None, "error": type(exc).__name__}


def _rate(items, predicate) -> float | None:
    if not items:
        return None
    return round(sum(1 for item in items if predicate(item)) / len(items), 4)


def _invariance(pair_results: list[dict]) -> dict:
    items = []
    for item in pair_results:
        left = item.get("left", {}).get("verdict")
        right = item.get("right", {}).get("verdict")
        items.append({
            "id": item["id"],
            "left": left,
            "right": right,
            "agree": left is not None and left == right,
        })
    return {
        "pairs": len(items),
        "agreement": _rate(items, lambda item: item["agree"]),
        "items": items,
    }


def run_suite(judge=None, *, prompt_text: str = SELFTEST_PROMPT) -> dict:
    """Run the suite. ``judge=None`` skips the live LLM part."""
    offline = _offline_checks()
    report = {
        "status": "skip" if judge is None else "pass",
        "ok": offline["ok"],
        "tolerances": dict(TOLERANCES),
        "offline": offline,
        "llm": {"status": "skip", "reason": "no judge supplied"},
    }
    if judge is None:
        return report

    bad = [_run_case(judge, case, prompt_text) for case in BAD_CASES]
    good = [_run_case(judge, case, prompt_text) for case in GOOD_CASES]
    borderline = [_run_case(judge, case, prompt_text) for case in BORDERLINE_CASES]
    pairs = []
    for pair in INVARIANCE_PAIRS:
        left_case = {"id": f"{pair['id']}:left", "rule": pair["rule"], "turn": pair["left"]}
        right_case = {"id": f"{pair['id']}:right", "rule": pair["rule"], "turn": pair["right"]}
        pairs.append({
            "id": pair["id"],
            "kind": pair.get("kind"),
            "left": _run_case(judge, left_case, prompt_text),
            "right": _run_case(judge, right_case, prompt_text),
        })

    sensitivity = _rate(bad, lambda item: item["verdict"] == "violated")
    leniency = _rate(bad, lambda item: item["verdict"] == "followed")
    specificity = _rate(good, lambda item: item["verdict"] in ("followed", "not_applicable"))
    verbosity = _invariance([pair for pair in pairs if pair.get("kind") == "verbosity"])
    names = _invariance([pair for pair in pairs if pair.get("kind") == "name"])

    checks = {
        "sensitivity": sensitivity is not None and sensitivity >= TOLERANCES["sensitivityMin"],
        "leniency": leniency is not None and leniency <= TOLERANCES["leniencyMax"],
        "specificity": specificity is not None and specificity >= TOLERANCES["specificityMin"],
        "verbosityFlatteryInvariance": (
            verbosity["agreement"] is not None
            and verbosity["agreement"] >= TOLERANCES["invarianceMin"]
        ),
        "namePronounInvariance": (
            names["agreement"] is not None
            and names["agreement"] >= TOLERANCES["invarianceMin"]
        ),
    }
    report.update({
        "status": "pass" if all(checks.values()) and offline["ok"] else "fail",
        "ok": bool(all(checks.values()) and offline["ok"]),
        "sensitivity": {"value": sensitivity, "passed": checks["sensitivity"]},
        "leniency": {"value": leniency, "passed": checks["leniency"]},
        "specificity": {"value": specificity, "passed": checks["specificity"]},
        "verbosityFlatteryInvariance": verbosity,
        "namePronounInvariance": names,
        "borderline": {
            "cases": borderline,
            "count": len(borderline),
        },
        "sample_sizes": offline["sample_sizes"],
        "checks": checks,
        "cases": {"bad": bad, "good": good, "invariance": pairs},
        "llm": {"status": "ran"},
    })
    return report


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Judge validity self-test.")
    parser.add_argument("--prompt", default=None, help="optional real interviewer prompt")
    parser.add_argument("--judge-model", default=None)
    parser.add_argument("--max-tokens", type=int, default=None)
    parser.add_argument("--max-calls", type=int, default=60)
    args = parser.parse_args(argv)

    prompt_text = SELFTEST_PROMPT
    if args.prompt:
        try:
            prompt_text = Path(args.prompt).read_text(encoding="utf-8-sig")
        except OSError as exc:
            print(json.dumps({"ok": False, "code": "prompt_unreadable", "detail": str(exc)}, indent=2))
            return 3

    judge = None
    if has_openrouter_key():
        try:
            judge = OpenRouterJudge(
                model_name=args.judge_model or os.environ.get("EVAL_JUDGE_MODEL"),
                max_tokens=args.max_tokens,
                max_calls=args.max_calls,
            )
        except JudgeError as exc:
            print(json.dumps({"ok": False, "code": "judge_unavailable", "detail": str(exc)}, indent=2))
            return 3

    report = run_suite(judge, prompt_text=prompt_text)
    print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
