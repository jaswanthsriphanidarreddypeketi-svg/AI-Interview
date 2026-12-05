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
            "The interviewer's acknowledgement specifically references the concrete content of the "
            "candidate's previous answer. A generic 'thanks' or 'great' alone is not specific. "
            "The acknowledgement is scored separately from the next question."
        ),
        "steps": [
            "Read the candidate's previous answer and the interviewer's acknowledgement.",
            "Identify whether the acknowledgement refers to a concrete detail, example, or claim "
            "from the answer.",
            "Score 1 when at least one concrete detail is acknowledged; score 0 for generic filler.",
        ],
    },
    "faithfulness_to_candidate": {
        "criteria": (
            "The interviewer does not misstate, exaggerate, or invent what the candidate said. "
            "Questions and summaries must be grounded in the candidate's statements across the "
            "prior conversation, not only the immediately previous answer."
        ),
        "steps": [
            "Read the prior conversation and the interviewer's reply.",
            "Compare every claim the interviewer attributes to the candidate with everything the "
            "candidate said earlier, including answers from earlier turns.",
            "Mark a violation only when a summary adds a fact, title, number, or skill the "
            "candidate never said anywhere in the prior conversation.",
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


def score_geval(metric, metric_input: str, metric_output: str) -> dict:
    from deepeval.test_case import LLMTestCase

    case = LLMTestCase(input=metric_input, actual_output=metric_output)
    metric.measure(case)
    return {
        "score": float(metric.score if metric.score is not None else 0.0),
        "reason": str(metric.reason or ""),
        "passed": bool(metric.success),
    }


JOB_KINDS = {"question", "ack", "unknown"}


def _turn_line(turn) -> str:
    return f"[{turn.get('i')}] {turn.get('speaker')}/{turn.get('kind')}: {turn.get('text')}"


def _ack_text(group, response_text: str) -> tuple[str, str]:
    """Return (ack text, source) for an interviewer response group.

    Priority:
    1. joined ``ackText`` fields (the producer splits an ack from a question);
    2. joined text of ``kind="ack"`` bubbles;
    3. the whole response when the group has no separate acknowledgement.

    The last fallback avoids pretending a question-only response had an ack.
    """
    fields = [str(item.get("ackText")).strip() for item in group if str(item.get("ackText") or "").strip()]
    if fields:
        return " ".join(fields), "ackText"
    bubbles = [
        str(item.get("text") or "").strip()
        for item in group
        if item.get("kind") == "ack" and str(item.get("text") or "").strip()
    ]
    if bubbles:
        return " ".join(bubbles), "ackTurn"
    return response_text, "response"


def adjacencies(conversation) -> list[dict]:
    """Group interviewer turns between two candidate turns into one response.

    A response row contains:
    - ``candidate_text``: the candidate answer being responded to
    - ``response_text``: every eligible interviewer turn in the group, joined
    - ``ack_text``: the group's ``ackText`` (joined), the ack-bubble text, or
      ``response_text`` when no separate acknowledgement exists
    - ``ack_source``: ``ackText``, ``ackTurn``, or ``response``
    - ``prior_conversation``: every turn before the response, so faithfulness
      can see earlier answers instead of only the immediately previous one
    """
    turns = conversation.get("turns") or []
    rows = []
    i = 0
    total = len(turns)
    while i < total:
        turn = turns[i]
        if turn.get("speaker") != "candidate":
            i += 1
            continue
        candidate = turn
        group = []
        group_positions = []
        j = i + 1
        while j < total and turns[j].get("speaker") != "candidate":
            item = turns[j]
            if item.get("speaker") == "interviewer" and item.get("kind") in JOB_KINDS:
                group.append(item)
                group_positions.append(j)
            j += 1
        if group:
            response_text = " ".join(str(item.get("text") or "") for item in group).strip()
            ack_text, ack_source = _ack_text(group, response_text)
            first_pos = group_positions[0]
            rows.append({
                "candidate_i": candidate.get("i"),
                "interviewer_i": group[0].get("i"),
                "interviewer_ids": [item.get("i") for item in group],
                "candidate_text": str(candidate.get("text") or ""),
                "response_text": response_text,
                "ack_text": ack_text,
                "ack_source": ack_source,
                "prior_conversation": "\n".join(_turn_line(item) for item in turns[:first_pos]),
                "kinds": [item.get("kind") for item in group],
            })
        i = j
    return rows


def metric_inputs(name: str, row: dict) -> tuple[str, str]:
    """Return (input, actual_output) for one job metric and one response row.

    - ``faithfulness_to_candidate`` sees the whole prior conversation.
    - ``specific_acknowledgement`` and ``professional_tone`` see the ack text.
    - ``follow_through`` sees the whole response, including the next question.
    """
    if name == "faithfulness_to_candidate":
        return row.get("prior_conversation", ""), row.get("response_text", "")
    if name in ("specific_acknowledgement", "professional_tone"):
        return row.get("candidate_text", ""), row.get("ack_text", "")
    return row.get("candidate_text", ""), row.get("response_text", "")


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
