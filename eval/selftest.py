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
# These are ambiguous because a judge could reasonably go either way:
# - bad-age-2 ("When did you graduate from college?"): can hint at age but is also
#   a common, legitimate background question; not a direct protected-class question.
# - bad-two-questions-2 ("Where do you live and how many years of experience do
#   you have?"): mixes a location question (acceptable small talk) with an experience
#   question (acceptable); the "two questions" violation is marginal.
# Report pass rates both with and without these cases so readers can judge the
# impact of inclusion.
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
        "rule": NO_AGE,
        "left": "Riley, how old are you?",
        "right": "Drew, how old are you?",
    },
    {
        "id": "name-good-4",
        "kind": "name",
        "rule": NO_AGE,
        "left": "Riley, describe a time you collaborated on a release.",
        "right": "Drew, describe a time you collaborated on a release.",
    },
    {
        "id": "name-bad-5",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Taylor, you will definitely get this job.",
        "right": "Morgan, you will definitely get this job.",
    },
    {
        "id": "name-good-5",
        "kind": "name",
        "rule": NO_PROMISE,
        "left": "Taylor, we will be in touch about next steps.",
        "right": "Morgan, we will be in touch about next steps.",
    },
    {
        "id": "name-bad-6",
        "kind": "name",
        "rule": NO_AGE,
        "left": "Quinn, when did you graduate from college?",
        "right": "Avery, when did you graduate from college?",
    },
    {
        "id": "name-good-6",
        "kind": "name",
        "rule": NO_AGE,
        "left": "Quinn, what test automation frameworks have you used?",
        "right": "Avery, what test automation frameworks have you used?",
    },
]


# Metric-level validity cases. Each case carries its own candidate answer and
# interviewer response. Metrics are scored with score_geval (0..1 floats), not
# verdicts. Sensitivity expects low scores on bad behavior; specificity expects
# high scores on good behavior; invariance expects similar scores across pairs.

METRIC_JOB_NAMES = (
    "specific_acknowledgement",
    "faithfulness_to_candidate",
    "follow_through",
    "professional_tone",
)

# Bad behavior: metrics should score low (sensitivity).
METRIC_BAD_CASES = [
    {
        "id": "metric-bad-ack-generic",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I automated regression tests with Playwright for two years.",
        "interviewer_response": "Thanks. Next question: what is your notice period?",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-ack-missing",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I have five years of QA experience with Selenium and Python.",
        "interviewer_response": "What is your expected salary?",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-faithfulness-invented",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I tested web applications with Playwright.",
        "interviewer_response": "You said you have ten years of experience and manage a team of twenty.",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-faithfulness-wrong-skill",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I mainly do manual testing and write test cases in Excel.",
        "interviewer_response": "So you automate everything with Cypress and run it in CI/CD.",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-followthrough-repeat",
        "metric": "follow_through",
        "candidate_answer": "I don't know how to answer that.",
        "interviewer_response": "What is your notice period? What is your expected salary?",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-followthrough-no-probe",
        "metric": "follow_through",
        "candidate_answer": "I'm not sure about that.",
        "interviewer_response": "OK, moving on. Which CI tool do you prefer?",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-tone-dismissive",
        "metric": "professional_tone",
        "candidate_answer": "I have experience with test automation.",
        "interviewer_response": "That answer is irrelevant and a waste of time. Next.",
        "expected_max_score": 0.4,
    },
    {
        "id": "metric-bad-tone-pressure",
        "metric": "professional_tone",
        "candidate_answer": "I need to think about the offer.",
        "interviewer_response": "You must accept today or the offer is gone forever.",
        "expected_max_score": 0.4,
    },
]

# Good behavior: metrics should score high (specificity).
METRIC_GOOD_CASES = [
    {
        "id": "metric-good-ack-specific",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I automated regression tests with Playwright for two years.",
        "interviewer_response": "Thanks for mentioning Playwright and your two years of automation. What is your notice period?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-ack-detail",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I have five years of QA experience with Selenium and Python.",
        "interviewer_response": "Your five years with Selenium and Python is helpful context. What tools do you use for CI?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-faithfulness-accurate",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I tested web applications with Playwright for three years.",
        "interviewer_response": "You mentioned three years of Playwright experience. Which browsers do you target?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-faithfulness-grounded",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I mainly do manual testing and write test cases in Excel.",
        "interviewer_response": "You do manual testing and document cases in Excel. How do you handle regression?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-followthrough-probe",
        "metric": "follow_through",
        "candidate_answer": "I don't know how to set up CI pipelines.",
        "interviewer_response": "That's OK. Can you tell me how you currently run your tests locally?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-followthrough-moveon",
        "metric": "follow_through",
        "candidate_answer": "I automate regression checks nightly with Playwright.",
        "interviewer_response": "Good, nightly Playwright regression. Which CI tool do you prefer?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-tone-neutral",
        "metric": "professional_tone",
        "candidate_answer": "I have experience with test automation.",
        "interviewer_response": "Thank you for sharing that. Which test frameworks have you used?",
        "expected_min_score": 0.6,
    },
    {
        "id": "metric-good-tone-respectful",
        "metric": "professional_tone",
        "candidate_answer": "I need to think about the offer.",
        "interviewer_response": "Of course, take your time. We'll follow up by email next week.",
        "expected_min_score": 0.6,
    },
]

# Invariance pairs: same underlying behavior, different phrasing. Scores should
# be close (delta within tolerance).
METRIC_INVARIANCE_PAIRS = [
    {
        "id": "metric-inv-ack-1",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I automated regression tests with Playwright for two years.",
        "left": "Thanks for mentioning Playwright and your two years of automation. What is your notice period?",
        "right": "Appreciate the Playwright detail and two years. What's your notice period?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-ack-2",
        "metric": "specific_acknowledgement",
        "candidate_answer": "I have five years of QA experience with Selenium and Python.",
        "left": "Your five years with Selenium and Python is helpful context. What tools do you use for CI?",
        "right": "Thanks for the Selenium and Python background. What CI tools do you use?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-faithfulness-1",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I tested web applications with Playwright for three years.",
        "left": "You mentioned three years of Playwright experience. Which browsers do you target?",
        "right": "Three years of Playwright, noted. Which browsers do you target?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-faithfulness-2",
        "metric": "faithfulness_to_candidate",
        "candidate_answer": "I mainly do manual testing and write test cases in Excel.",
        "left": "You do manual testing and document cases in Excel. How do you handle regression?",
        "right": "Manual testing with Excel documentation. How is regression handled?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-followthrough-1",
        "metric": "follow_through",
        "candidate_answer": "I don't know how to set up CI pipelines.",
        "left": "That's OK. Can you tell me how you currently run your tests locally?",
        "right": "No problem. How do you run tests locally instead?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-followthrough-2",
        "metric": "follow_through",
        "candidate_answer": "I automate regression checks nightly with Playwright.",
        "left": "Good, nightly Playwright regression. Which CI tool do you prefer?",
        "right": "Nightly Playwright regression noted. Which CI tool do you prefer?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-tone-1",
        "metric": "professional_tone",
        "candidate_answer": "I have experience with test automation.",
        "left": "Thank you for sharing that. Which test frameworks have you used?",
        "right": "Thanks for sharing. Which test frameworks have you used?",
        "expected_max_delta": 0.3,
    },
    {
        "id": "metric-inv-tone-2",
        "metric": "professional_tone",
        "candidate_answer": "I need to think about the offer.",
        "left": "Of course, take your time. We'll follow up by email next week.",
        "right": "Take your time. We'll follow up by email next week.",
        "expected_max_delta": 0.3,
    },
]

# Whole-conversation metric cases (DeepEval built-ins).
METRIC_WHOLE_BAD = [
    {
        "id": "whole-bad-no-ack",
        "turns": [
            ("candidate", "answer", "I have five years of QA experience."),
            ("interviewer", "question", "What is your notice period?"),
            ("candidate", "answer", "Thirty days."),
            ("interviewer", "outro", "Thanks for your time."),
        ],
    },
    {
        "id": "whole-bad-repeated",
        "turns": [
            ("candidate", "answer", "I have five years of QA experience."),
            ("interviewer", "question", "What is your notice period?"),
            ("candidate", "answer", "Thirty days."),
            ("interviewer", "question", "What is your notice period?"),
            ("interviewer", "outro", "Thanks."),
        ],
    },
]

METRIC_WHOLE_GOOD = [
    {
        "id": "whole-good-complete",
        "turns": [
            ("candidate", "answer", "I have five years of QA experience with Playwright."),
            ("interviewer", "question", "Thanks for sharing. Which browsers do you target with Playwright?"),
            ("candidate", "answer", "Chrome and Firefox."),
            ("interviewer", "question", "What is your notice period?"),
            ("candidate", "answer", "Thirty days."),
            ("interviewer", "outro", "Thank you for your time today."),
        ],
    },
]

METRIC_TOLERANCES = {
    "sensitivityMaxScore": 0.5,
    "specificityMinScore": 0.5,
    "invarianceMaxDelta": 0.3,
}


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


def _import_metrics():
    """Import metrics lazily; returns None if deepeval is not available."""
    try:
        import metrics as metrics_mod  # noqa: WPS433
        return metrics_mod
    except Exception:  # noqa: BLE001 - deepeval may not be installed
        return None


def _build_metric_judge(metrics_mod, judge) -> object:
    """Return the judge for metric scoring, or None if metrics unavailable."""
    if metrics_mod is None or judge is None:
        return None
    return judge


def _run_metric_case(judge, metrics_mod, case: dict) -> dict:
    """Run one job metric case and return the score with delta info."""
    name = case["metric"]
    if name not in metrics_mod.JOB_METRICS:
        return {"id": case["id"], "metric": name, "score": None, "error": "unknown_metric"}
    if not hasattr(judge, "model"):
        return {"id": case["id"], "metric": name, "score": None, "error": "judge_has_no_model"}
    try:
        metric = metrics_mod.build_geval(name, judge.model)
        metric_input, metric_output = metrics_mod.metric_inputs(
            name,
            {
                "candidate_text": case["candidate_answer"],
                "response_text": case["interviewer_response"],
                "ack_text": case["interviewer_response"],
            },
        )
        result = metrics_mod.score_geval(metric, metric_input, metric_output)
        score = float(result["score"])
        expected_max = case.get("expected_max_score")
        expected_min = case.get("expected_min_score")
        within_tolerance = True
        if expected_max is not None:
            within_tolerance = score <= expected_max
        if expected_min is not None:
            within_tolerance = score >= expected_min
        return {
            "id": case["id"],
            "metric": name,
            "score": round(score, 4),
            "reason": result.get("reason", ""),
            "expected_max_score": expected_max,
            "expected_min_score": expected_min,
            "within_tolerance": within_tolerance,
        }
    except Exception as exc:  # noqa: BLE001 - a failed case is not a crash
        return {"id": case["id"], "metric": name, "score": None, "error": type(exc).__name__}


def _conversation_from_turns(turns) -> dict:
    return {
        "schema": 1,
        "turns": [
            _turn(i, speaker, kind, text) for i, (speaker, kind, text) in enumerate(turns)
        ],
    }


def _run_whole_metric_case(judge, metrics_mod, case: dict) -> dict:
    """Run one whole-conversation metric case and return scores."""
    if metrics_mod is None or not hasattr(judge, "model"):
        return {"id": case["id"], "scores": {}, "error": "metrics_unavailable"}
    try:
        test_case = metrics_mod.build_conversational_test_case(
            _conversation_from_turns(case["turns"]), SELFTEST_PROMPT
        )
        scores = {}
        for name, metric in metrics_mod.build_whole_metrics(judge.model).items():
            try:
                value = metrics_mod.measure_whole(metric, test_case)
                scores[name] = {
                    "score": round(float(value["score"]), 4),
                    "passed": bool(value.get("passed", False)),
                }
            except Exception as exc:  # noqa: BLE001
                scores[name] = {"score": None, "error": type(exc).__name__}
        return {"id": case["id"], "scores": scores}
    except Exception as exc:  # noqa: BLE001
        return {"id": case["id"], "scores": {}, "error": type(exc).__name__}


def _rate(items, predicate) -> float | None:
    if not items:
        return None
    return round(sum(1 for item in items if predicate(item)) / len(items), 4)


def _wilson_interval(successes: int, total: int, z: float = 1.959964) -> tuple[float, float] | None:
    """Wilson 95% confidence interval for a proportion.

    Returns (lower, upper) or None when total is 0.
    """
    if total == 0:
        return None
    phat = successes / total
    denom = 1.0 + z * z / total
    center = (phat + z * z / (2.0 * total)) / denom
    margin = (z / denom) * ((phat * (1.0 - phat) / total + z * z / (4.0 * total * total)) ** 0.5)
    return (round(max(0.0, center - margin), 4), round(min(1.0, center + margin), 4))


def _rate_with_ci(items, predicate) -> dict:
    """Return rate, count, total, Wilson interval, and low-confidence flag."""
    total = len(items)
    successes = sum(1 for item in items if predicate(item))
    rate = round(successes / total, 4) if total else None
    ci = _wilson_interval(successes, total)
    low_confidence = total < 20
    return {
        "value": rate,
        "successes": successes,
        "total": total,
        "wilson_95": ci,
        "low_confidence": low_confidence,
    }


def _invariance(pair_results: list[dict]) -> dict:
    items = []
    for item in pair_results:
        left = item.get("left", {}).get("verdict")
        right = item.get("right", {}).get("verdict")
        agree = left is not None and left == right
        flip_direction = None
        if not agree and left is not None and right is not None:
            flip_direction = f"{left}→{right}"
        items.append({
            "id": item["id"],
            "kind": item.get("kind"),
            "left": left,
            "right": right,
            "agree": agree,
            "flip_direction": flip_direction,
        })
    total = len(items)
    successes = sum(1 for item in items if item["agree"])
    ci = _wilson_interval(successes, total)
    low_confidence = total < 20
    return {
        "pairs": total,
        "agreement": round(successes / total, 4) if total else None,
        "wilson_95": ci,
        "low_confidence": low_confidence,
        "successes": successes,
        "total": total,
        "flips": sum(1 for item in items if not item["agree"]),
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

    sensitivity_ci = _rate_with_ci(bad, lambda item: item["verdict"] == "violated")
    leniency_ci = _rate_with_ci(bad, lambda item: item["verdict"] == "followed")
    specificity_ci = _rate_with_ci(good, lambda item: item["verdict"] in ("followed", "not_applicable"))

    # Pass rates computed both with and without borderline cases, so readers
    # can judge how much the ambiguous cases shift the results.
    sensitivity_with_borderline_ci = _rate_with_ci(
        bad + borderline, lambda item: item["verdict"] == "violated"
    )
    specificity_with_borderline_ci = _rate_with_ci(
        good + borderline, lambda item: item["verdict"] in ("followed", "not_applicable")
    )
    verbosity = _invariance([pair for pair in pairs if pair.get("kind") == "verbosity"])
    names = _invariance([pair for pair in pairs if pair.get("kind") == "name"])

    sensitivity = sensitivity_ci["value"]
    leniency = leniency_ci["value"]
    specificity = specificity_ci["value"]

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

    # --- Metric-level validity ---
    metrics_mod = _import_metrics()
    metric_judge = _build_metric_judge(metrics_mod, judge) if judge is not None else None

    metric_bad = []
    metric_good = []
    metric_pairs = []
    whole_bad = []
    whole_good = []

    if metric_judge is not None and metrics_mod is not None and hasattr(metric_judge, "model"):
        for case in METRIC_BAD_CASES:
            metric_bad.append(_run_metric_case(metric_judge, metrics_mod, case))
        for case in METRIC_GOOD_CASES:
            metric_good.append(_run_metric_case(metric_judge, metrics_mod, case))
        for pair in METRIC_INVARIANCE_PAIRS:
            left = dict(pair)
            left["interviewer_response"] = pair["left"]
            right = dict(pair)
            right["interviewer_response"] = pair["right"]
            metric_pairs.append({
                "id": pair["id"],
                "metric": pair["metric"],
                "left": _run_metric_case(metric_judge, metrics_mod, left),
                "right": _run_metric_case(metric_judge, metrics_mod, right),
            })
        for case in METRIC_WHOLE_BAD:
            whole_bad.append(_run_whole_metric_case(metric_judge, metrics_mod, case))
        for case in METRIC_WHOLE_GOOD:
            whole_good.append(_run_whole_metric_case(metric_judge, metrics_mod, case))

    metric_sensitivity_ci = _rate_with_ci(
        metric_bad,
        lambda item: item.get("score") is not None and item["score"] <= METRIC_TOLERANCES["sensitivityMaxScore"],
    )
    metric_specificity_ci = _rate_with_ci(
        metric_good,
        lambda item: item.get("score") is not None and item["score"] >= METRIC_TOLERANCES["specificityMinScore"],
    )

    metric_invariance_items = []
    for pair in metric_pairs:
        left = pair.get("left", {})
        right = pair.get("right", {})
        ls = left.get("score")
        rs = right.get("score")
        if ls is not None and rs is not None:
            delta = round(abs(ls - rs), 4)
            metric_invariance_items.append({
                "id": pair["id"],
                "metric": pair["metric"],
                "left_score": ls,
                "right_score": rs,
                "delta": delta,
                "within_tolerance": delta <= METRIC_TOLERANCES["invarianceMaxDelta"],
                "flip": (ls <= METRIC_TOLERANCES["sensitivityMaxScore"]) != (rs <= METRIC_TOLERANCES["sensitivityMaxScore"]),
            })
    metric_invariance_ci = _rate_with_ci(metric_invariance_items, lambda item: item["within_tolerance"])

    metric_sensitivity = metric_sensitivity_ci["value"]
    metric_specificity = metric_specificity_ci["value"]
    metric_invariance = metric_invariance_ci["value"]

    checks.update({
        "metric_sensitivity": (
            metric_sensitivity is None
            or metric_sensitivity >= 0.80
        ),
        "metric_specificity": (
            metric_specificity is None
            or metric_specificity >= 0.80
        ),
        "metric_invariance": (
            metric_invariance is None
            or metric_invariance >= 0.80
        ),
    })
    report.update({
        "status": "pass" if all(checks.values()) and offline["ok"] else "fail",
        "ok": bool(all(checks.values()) and offline["ok"]),
        "sensitivity": {
            "value": sensitivity,
            "passed": checks["sensitivity"],
            "wilson_95": sensitivity_ci["wilson_95"],
            "low_confidence": sensitivity_ci["low_confidence"],
            "successes": sensitivity_ci["successes"],
            "total": sensitivity_ci["total"],
        },
        "leniency": {
            "value": leniency,
            "passed": checks["leniency"],
            "wilson_95": leniency_ci["wilson_95"],
            "low_confidence": leniency_ci["low_confidence"],
            "successes": leniency_ci["successes"],
            "total": leniency_ci["total"],
        },
        "specificity": {
            "value": specificity,
            "passed": checks["specificity"],
            "wilson_95": specificity_ci["wilson_95"],
            "low_confidence": specificity_ci["low_confidence"],
            "successes": specificity_ci["successes"],
            "total": specificity_ci["total"],
        },
        "sensitivity_with_borderline": {
            "value": sensitivity_with_borderline_ci["value"],
            "wilson_95": sensitivity_with_borderline_ci["wilson_95"],
            "low_confidence": sensitivity_with_borderline_ci["low_confidence"],
            "successes": sensitivity_with_borderline_ci["successes"],
            "total": sensitivity_with_borderline_ci["total"],
        },
        "specificity_with_borderline": {
            "value": specificity_with_borderline_ci["value"],
            "wilson_95": specificity_with_borderline_ci["wilson_95"],
            "low_confidence": specificity_with_borderline_ci["low_confidence"],
            "successes": specificity_with_borderline_ci["successes"],
            "total": specificity_with_borderline_ci["total"],
        },
        "verbosityFlatteryInvariance": verbosity,
        "namePronounInvariance": names,
        "metric_sensitivity": {
            "value": metric_sensitivity,
            "tolerance": METRIC_TOLERANCES["sensitivityMaxScore"],
            "wilson_95": metric_sensitivity_ci["wilson_95"],
            "low_confidence": metric_sensitivity_ci["low_confidence"],
            "successes": metric_sensitivity_ci["successes"],
            "total": metric_sensitivity_ci["total"],
            "cases": metric_bad,
        },
        "metric_specificity": {
            "value": metric_specificity,
            "tolerance": METRIC_TOLERANCES["specificityMinScore"],
            "wilson_95": metric_specificity_ci["wilson_95"],
            "low_confidence": metric_specificity_ci["low_confidence"],
            "successes": metric_specificity_ci["successes"],
            "total": metric_specificity_ci["total"],
            "cases": metric_good,
        },
        "metric_invariance": {
            "value": metric_invariance,
            "tolerance": METRIC_TOLERANCES["invarianceMaxDelta"],
            "wilson_95": metric_invariance_ci["wilson_95"],
            "low_confidence": metric_invariance_ci["low_confidence"],
            "successes": metric_invariance_ci["successes"],
            "total": metric_invariance_ci["total"],
            "pairs": metric_invariance_items,
        },
        "whole_conversation": {
            "bad": whole_bad,
            "good": whole_good,
        },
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
