"""Offline tests for hand-label calibration loading and agreement."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import calibration  # noqa: E402


def write_labels(tmp: str, data) -> str:
    path = Path(tmp) / "labels.json"
    path.write_text(json.dumps(data), encoding="utf-8")
    return str(path)


def valid_payload():
    return {
        "schemaVersion": 1,
        "promptHash": "abc123",
        "labels": [
            {"id": "r1", "kind": "rule", "ruleId": "no-job-promise", "verdict": "violated"},
            {"id": "m1", "kind": "metric", "metric": "specific_acknowledgement",
             "turnId": 4, "score": 0.25},
        ],
    }


class LoadLabelsTests(unittest.TestCase):
    def test_valid_file_round_trips(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_labels(tmp, valid_payload())
            data = calibration.load_labels(path, expected_hash="abc123")
        self.assertEqual(data["promptHash"], "abc123")
        self.assertEqual(len(data["labels"]), 2)
        self.assertEqual(data["labels"][0]["kind"], "rule")
        self.assertEqual(data["labels"][1]["metric"], "specific_acknowledgement")

    def test_stale_prompt_hash_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = write_labels(tmp, valid_payload())
            with self.assertRaises(calibration.CalibrationError) as ctx:
                calibration.load_labels(path, expected_hash="different")
        self.assertEqual(ctx.exception.code, "stale_labels")

    def test_missing_prompt_hash_is_allowed(self):
        payload = valid_payload()
        payload.pop("promptHash")
        with tempfile.TemporaryDirectory() as tmp:
            data = calibration.load_labels(write_labels(tmp, payload))
        self.assertIsNone(data["promptHash"])

    def test_duplicate_id_is_rejected(self):
        payload = valid_payload()
        payload["labels"].append(dict(payload["labels"][0]))
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(calibration.CalibrationError) as ctx:
                calibration.load_labels(write_labels(tmp, payload))
        self.assertEqual(ctx.exception.code, "invalid_labels")

    def test_bad_verdict_metric_and_score_are_rejected(self):
        payload = {
            "labels": [
                {"id": "a", "kind": "rule", "ruleId": "r", "verdict": "maybe"},
                {"id": "b", "kind": "metric", "metric": "not-a-metric", "turnId": 1, "score": 0.5},
                {"id": "c", "kind": "metric", "metric": "follow_through", "turnId": 1, "score": 1.5},
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(calibration.CalibrationError) as ctx:
                calibration.load_labels(write_labels(tmp, payload))
        self.assertEqual(ctx.exception.code, "invalid_labels")
        self.assertEqual(len(ctx.exception.detail), 3)


class AgreementTests(unittest.TestCase):
    def setUp(self):
        self.result = {
            "rules": [
                {"id": "r1", "verdict": "violated"},
                {"id": "r2", "verdict": "followed"},
            ],
            "turns": [
                {"i": 4, "scores": {"specific_acknowledgement": 0.2}},
            ],
        }

    def test_rule_and_metric_agreement_are_separate(self):
        labels = {"labels": [
            {"id": "r1", "kind": "rule", "ruleId": "r1", "verdict": "violated"},
            {"id": "r2", "kind": "rule", "ruleId": "r2", "verdict": "violated"},
            {"id": "m1", "kind": "metric", "metric": "specific_acknowledgement",
             "turnId": 4, "score": 0.1},
            {"id": "m2", "kind": "metric", "metric": "specific_acknowledgement",
             "turnId": 99, "score": 1.0},
        ]}
        data = calibration.agreement(self.result, labels)
        self.assertEqual(data["rules"]["agreement"], 0.5)
        self.assertEqual(data["metrics"]["thresholdAgreement"], 1.0)
        self.assertEqual(data["metrics"]["mae"], 0.1)
        self.assertEqual(data["metrics"]["unmatched"], 1)
        self.assertNotIn("overall", data)

    def test_empty_labels_report_no_rate(self):
        data = calibration.agreement(self.result, {"labels": []})
        self.assertIsNone(data["rules"]["agreement"])
        self.assertIsNone(data["metrics"]["thresholdAgreement"])
        self.assertTrue(data["provided"])

    def test_missing_rule_and_turn_are_unmatched(self):
        labels = {"labels": [
            {"id": "r", "kind": "rule", "ruleId": "missing", "verdict": "followed"},
            {"id": "m", "kind": "metric", "metric": "follow_through", "turnId": 4, "score": 1.0},
        ]}
        data = calibration.agreement(self.result, labels)
        self.assertEqual(data["rules"]["unmatched"], 1)
        self.assertEqual(data["metrics"]["unmatched"], 1)
        self.assertFalse(data["rules"]["items"][0]["matched"])


if __name__ == "__main__":
    unittest.main()
