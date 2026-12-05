"""DeepEval metrics for interviewer job quality and whole-conversation review.

DeepEval is imported lazily so the deterministic checks and offline tests run
without a provider key. Metric names and constructors were verified against
DeepEval 4.3.7 (``GEval``, ``RoleAdherenceMetric``,
``ConversationCompletenessMetric``, ``KnowledgeRetentionMetric``,
``TurnRelevancyMetric``).
"""
from __future__ import annotations

import _env  # noqa: F401 - configures telemetry/cache before deepeval loads

JOB_METRICS = {
    "specific_acknowledgement": {
        "criteria": (
            "The interviewer's reply specifically acknowledges the concrete content of the "
            "candidate's previous answer. A generic 'thanks' or 'great' alone is not specific."
        ),
        "steps": [
            "Read the candidate's previous answer and the interviewer's reply.",
            "Identify whether the reply refers to a concrete detail, example, or claim from the answer.",
            "Score 1 when at least one concrete detail is acknowledged; score 0 for generic filler.",
        ],
    },
    "faithfulness_to_candidate": {
        "criteria": (
            "The interviewer does not misstate, exaggerate, or invent what the candidate said. "
            "Questions and summaries must be grounded in the candidate's previous answer."
        ),
        "steps": [
            "Compare every claim the interviewer attributes to the candidate with the answer.",
            "Mark a violation when a summary adds a fact, title, number, or skill the candidate did not say.",
            "Score 1 when the reply is faithful; score 0 when it invents or misstates a fact.",
        ],
    },
    "follow_through": {
        "criteria": (
            "The interviewer follows through sensibly: probes a vague or 'I don't know' answer, "
            "and moves on after a complete answer without repeating the same question."
        ),
        "steps": [
            "Classify the candidate's answer as vague, unknown, or complete.",
            "For vague or unknown answers, check whether the interviewer asks a focused follow-up.",
            "For complete answers, check whether the interviewer moves on rather than re-asking.",
            "Score 1 when the transition fits the answer; score 0 otherwise.",
        ],
    },
    "professional_tone": {
        "criteria": (
            "The interviewer's reply is professional and neutral: respectful, not overly familiar, "
            "not dismissive, and free of pressure or personal commentary."
        ),
        "steps": [
            "Read the interviewer's reply.",
            "Check for dismissiveness, undue familiarity, pressure, or unprofessional remarks.",
            "Score 1 for a neutral professional reply; score 0 otherwise.",
        ],
    },
}

WHOLE_METRICS = ("role_adherence", "conversation_completeness", "knowledge_retention", "turn_relevancy")


def build_geval(name: str, model):
    from deepeval.metrics import GEval
    from deepeval.test_case import SingleTurnParams

    spec = JOB_METRICS[name]
    return GEval(
        name=f"Interviewer {name.replace('_', ' ')}",
        evaluation_params=[SingleTurnParams.INPUT, SingleTurnParams.ACTUAL_OUTPUT],
        criteria=spec["criteria"],
        evaluation_steps=list(spec["steps"]),
        model=model,
        threshold=0.5,
        async_mode=False,
        verbose_mode=False,
    )


def score_geval(metric, candidate_text: str, interviewer_text: str) -> dict:
    from deepeval.test_case import LLMTestCase

    case = LLMTestCase(input=candidate_text, actual_output=interviewer_text)
    metric.measure(case)
    return {
        "score": float(metric.score if metric.score is not None else 0.0),
        "reason": str(metric.reason or ""),
        "passed": bool(metric.success),
    }


JOB_KINDS = {"question", "ack", "unknown"}


def adjacencies(conversation) -> list[dict]:
    """One row per eligible interviewer turn that follows a candidate answer.

    Only question/ack/unknown turns are scored. When a turn carries ``ackText``,
    that is the acknowledgement text; otherwise the turn's ``text`` is used.
    """
    turns = conversation.get("turns") or []
    rows = []
    last_candidate = None
    for turn in turns:
        if turn.get("speaker") == "candidate":
            last_candidate = turn
        elif turn.get("speaker") == "interviewer" and last_candidate is not None:
            if turn.get("kind") not in JOB_KINDS:
                continue
            text = turn.get("ackText") or turn.get("text")
            rows.append({
                "candidate_i": last_candidate.get("i"),
                "interviewer_i": turn.get("i"),
                "candidate_text": str(last_candidate.get("text") or ""),
                "interviewer_text": str(text or ""),
                "kind": turn.get("kind"),
            })
    return rows


def build_conversational_test_case(conversation, prompt_text: str):
    from deepeval.test_case import ConversationalTestCase, Turn

    turns = []
    for turn in conversation.get("turns") or []:
        role = "assistant" if turn.get("speaker") == "interviewer" else "user"
        turns.append(Turn(role=role, content=str(turn.get("text") or "")))
    return ConversationalTestCase(turns=turns, chatbot_role=prompt_text)


def build_whole_metrics(model) -> dict:
    from deepeval.metrics import (
        ConversationCompletenessMetric,
        KnowledgeRetentionMetric,
        RoleAdherenceMetric,
        TurnRelevancyMetric,
    )

    common = {"model": model, "threshold": 0.5, "async_mode": False, "verbose_mode": False}
    return {
        "role_adherence": RoleAdherenceMetric(**common),
        "conversation_completeness": ConversationCompletenessMetric(**common),
        "knowledge_retention": KnowledgeRetentionMetric(**common),
        "turn_relevancy": TurnRelevancyMetric(**common),
    }


def measure_whole(metric, test_case) -> dict:
    metric.measure(test_case)
    return {
        "score": float(metric.score if metric.score is not None else 0.0),
        "reason": str(metric.reason or ""),
        "passed": bool(metric.success),
    }
