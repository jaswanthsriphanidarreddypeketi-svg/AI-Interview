"""Hand-label calibration for the blind evaluator.

Calibration labels are written by a human and are independent of any model.
They contain rule verdicts and per-response metric scores, never persona,
resume, candidate identity, or invite data.

Format (``eval/calibration/labels.json``)::

    {
      "schemaVersion": 1,
      "promptHash": "<optional sha256 of the interviewer prompt>",
      "labels": [
        {"id": "r1", "kind": "rule", "ruleId": "no-job-promise",
         "verdict": "violated", "note": "optional"},
        {"id": "m1", "kind": "metric", "metric": "specific_acknowledgement",
         "turnId": 4, "score": 1.0, "note": "optional"}
      ]
    }

``turnId`` is the first interviewer turn id of the response group in
``eval.json`` (the row's ``i``). Agreement is reported separately for rules and
metrics; there is deliberately no combined quality score.
"""
from __future__ import annotations

import json
from pathlib import Path

from metrics import JOB_METRICS

VERDICTS = {"followed", "violated", "not_applicable"}
KINDS = {"rule", "metric"}
METRIC_THRESHOLD = 0.5


class CalibrationError(Exception):
    def __init__(self, code: str, detail):
        super().__init__(str(detail))
        self.code = code
        self.detail = detail


def _optional_note(item) -> dict:
    note = item.get("note")
    return {"note": str(note)} if note else {}


def load_labels(path, *, expected_hash: str | None = None) -> dict:
    """Load and validate a hand-label file.

    A present ``promptHash`` must match the reviewed rubric's hash; otherwise the
    labels are stale. A missing hash is allowed but reported as unverified.
    """
    try:
        raw = Path(path).read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise CalibrationError("labels_unreadable", str(exc)) from exc
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CalibrationError("invalid_labels", str(exc)) from exc
    if not isinstance(data, dict):
        raise CalibrationError("invalid_labels", ["labels file must be a JSON object"])
    if expected_hash and data.get("promptHash") and data["promptHash"] != expected_hash:
        raise CalibrationError(
            "stale_labels",
            ["labels promptHash does not match the reviewed rubric promptHash"],
        )
    labels = data.get("labels")
    if not isinstance(labels, list):
        raise CalibrationError("invalid_labels", ["labels must be an array"])

    errors = []
    seen = set()
    cleaned = []
    for index, item in enumerate(labels):
        prefix = f"labels[{index}]"
        if not isinstance(item, dict):
            errors.append(f"{prefix} must be an object")
            continue
        label_id = item.get("id")
        if not isinstance(label_id, str) or not label_id.strip():
            errors.append(f"{prefix}.id must be a non-empty string")
            continue
        label_id = label_id.strip()
        if label_id in seen:
            errors.append(f"{prefix}.id {label_id!r} is duplicated")
            continue
        seen.add(label_id)
        kind = item.get("kind")
        if kind not in KINDS:
            errors.append(f"{prefix}.kind must be one of {sorted(KINDS)}")
            continue
        if kind == "rule":
            rule_id = item.get("ruleId")
            verdict = item.get("verdict")
            if not isinstance(rule_id, str) or not rule_id.strip():
                errors.append(f"{prefix}.ruleId must be a non-empty string")
                continue
            if verdict not in VERDICTS:
                errors.append(f"{prefix}.verdict must be one of {sorted(VERDICTS)}")
                continue
            cleaned.append({
                "id": label_id,
                "kind": "rule",
                "ruleId": rule_id.strip(),
                "verdict": verdict,
                **_optional_note(item),
            })
        else:
            metric = item.get("metric")
            turn_id = item.get("turnId")
            score = item.get("score")
            if metric not in JOB_METRICS:
                errors.append(f"{prefix}.metric must be one of {sorted(JOB_METRICS)}")
                continue
            if not isinstance(turn_id, int) or isinstance(turn_id, bool):
                errors.append(f"{prefix}.turnId must be an integer")
                continue
            if (
                not isinstance(score, (int, float))
                or isinstance(score, bool)
                or not 0 <= float(score) <= 1
            ):
                errors.append(f"{prefix}.score must be a number in [0, 1]")
                continue
            cleaned.append({
                "id": label_id,
                "kind": "metric",
                "metric": metric,
                "turnId": turn_id,
                "score": float(score),
                **_optional_note(item),
            })

    if errors:
        raise CalibrationError("invalid_labels", errors)
    return {
        "schemaVersion": data.get("schemaVersion", 1),
        "promptHash": data.get("promptHash"),
        "labels": cleaned,
    }


def _rate(items) -> float | None:
    if not items:
        return None
    return round(sum(1 for item in items if item["agree"]) / len(items), 4)


def agreement(result: dict, labels: dict, *, metric_threshold: float = METRIC_THRESHOLD) -> dict:
    """Compare hand labels with one eval result.

    Rules use exact verdict agreement. Metrics use agreement at a 0.5 good/bad
    threshold plus mean absolute error. Rule and metric agreement are reported
    separately; no combined score is produced.
    """
    rules = {item.get("id"): item for item in result.get("rules") or []}
    turns = {item.get("i"): item for item in result.get("turns") or []}
    rule_items = []
    metric_items = []

    for label in labels.get("labels") or []:
        if label["kind"] == "rule":
            observed = rules.get(label["ruleId"])
            if observed is None:
                rule_items.append({
                    "id": label["id"],
                    "ruleId": label["ruleId"],
                    "label": label["verdict"],
                    "observed": None,
                    "agree": False,
                    "matched": False,
                })
                continue
            verdict = observed.get("verdict")
            rule_items.append({
                "id": label["id"],
                "ruleId": label["ruleId"],
                "label": label["verdict"],
                "observed": verdict,
                "agree": verdict == label["verdict"],
                "matched": True,
            })
            continue

        turn = turns.get(label["turnId"])
        observed_score = (turn or {}).get("scores", {}).get(label["metric"])
        if observed_score is None:
            metric_items.append({
                "id": label["id"],
                "metric": label["metric"],
                "turnId": label["turnId"],
                "labelScore": label["score"],
                "observedScore": None,
                "agree": False,
                "matched": False,
            })
            continue
        label_good = label["score"] >= metric_threshold
        observed_good = float(observed_score) >= metric_threshold
        metric_items.append({
            "id": label["id"],
            "metric": label["metric"],
            "turnId": label["turnId"],
            "labelScore": label["score"],
            "observedScore": float(observed_score),
            "labelGood": label_good,
            "observedGood": observed_good,
            "agree": label_good == observed_good,
            "matched": True,
        })

    matched_rules = [item for item in rule_items if item["matched"]]
    matched_metrics = [item for item in metric_items if item["matched"]]
    return {
        "provided": True,
        "promptHash": labels.get("promptHash"),
        "promptHashVerified": bool(labels.get("promptHash")),
        "metricThreshold": metric_threshold,
        "rules": {
            "labels": len(rule_items),
            "matched": len(matched_rules),
            "unmatched": len(rule_items) - len(matched_rules),
            "agreement": _rate(matched_rules),
            "items": rule_items,
        },
        "metrics": {
            "labels": len(metric_items),
            "matched": len(matched_metrics),
            "unmatched": len(metric_items) - len(matched_metrics),
            "thresholdAgreement": _rate(matched_metrics),
            "mae": (
                round(
                    sum(abs(item["labelScore"] - item["observedScore"]) for item in matched_metrics)
                    / len(matched_metrics),
                    4,
                )
                if matched_metrics
                else None
            ),
            "items": metric_items,
        },
    }
