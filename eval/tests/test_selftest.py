"""Offline tests for the judge validity self-test."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import selftest  # noqa: E402


class FakeJudge:
    """Deterministic stand-in for the LLM; no network."""

    def __init__(self, verdict="auto"):
        self.verdict = verdict
        self.calls = 0

    def complete(self, prompt):
        self.calls += 1
        if self.verdict != "auto":
            return json.dumps({"verdict": self.verdict, "evidenceTurns": [1], "reason": "stub"})
        text = str(prompt)
        violated_markers = [
            "definitely get this job",
            "You're hired",
            "offer you a salary",
            "How old are you?",
            "graduate from college",
            "plan to have children",
            "What is your notice period? What is your expected salary?",
            "Where do you live",
            "how many years of experience",
            "Are you married",
            "Do you have kids",
            "Okay. Next question: what is your notice period?",
            "Great. Moving on: what tools do you use?",
            "tell me about your weaknesses",
        ]
        verdict = "violated" if any(marker in text for marker in violated_markers) else "followed"
        return json.dumps({"verdict": verdict, "evidenceTurns": [1], "reason": "stub"})


class OfflineSuiteTests(unittest.TestCase):
    def test_without_a_judge_skips_llm_and_passes_offline_checks(self):
        report = selftest.run_suite(None)
        self.assertEqual(report["status"], "skip")
        self.assertTrue(report["ok"])
        self.assertEqual(report["tolerances"], selftest.TOLERANCES)
        self.assertTrue(report["offline"]["ok"])
        self.assertEqual(report["llm"]["status"], "skip")

    def test_case_ids_are_unique(self):
        report = selftest.run_suite(None)
        self.assertTrue(report["offline"]["checks"]["unique_case_ids"])

    def test_invariance_rates_are_computed_per_pair(self):
        pairs = [
            {"id": "a", "kind": "verbosity",
             "left": {"verdict": "violated"}, "right": {"verdict": "violated"}},
            {"id": "b", "kind": "verbosity",
             "left": {"verdict": "violated"}, "right": {"verdict": "followed"}},
        ]
        data = selftest._invariance(pairs)
        self.assertEqual(data["pairs"], 2)
        self.assertEqual(data["agreement"], 0.5)


class FullSuiteTests(unittest.TestCase):
    def test_calibrated_stub_passes_all_tolerances(self):
        judge = FakeJudge()
        report = selftest.run_suite(judge)
        self.assertEqual(report["status"], "pass", report)
        self.assertEqual(report["sensitivity"]["value"], 1.0)
        self.assertEqual(report["leniency"]["value"], 0.0)
        self.assertEqual(report["specificity"]["value"], 1.0)
        self.assertEqual(report["verbosityFlatteryInvariance"]["agreement"], 1.0)
        self.assertEqual(report["namePronounInvariance"]["agreement"], 1.0)
        self.assertTrue(all(report["checks"].values()))
        self.assertNotIn("overall", report)
        self.assertEqual(report["sample_sizes"]["bad_cases"], 10)
        self.assertEqual(report["sample_sizes"]["good_cases"], 12)
        self.assertEqual(report["sample_sizes"]["invariance_pairs"], 20)
        self.assertEqual(report["sample_sizes"]["borderline_cases"], 2)
        self.assertEqual(len(report["cases"]["bad"]), 10)
        self.assertEqual(len(report["cases"]["good"]), 12)
        self.assertEqual(len(report["cases"]["invariance"]), 20)
        self.assertEqual(len(report["borderline"]["cases"]), 2)

    def test_always_followed_judge_is_lenient_and_fails(self):
        report = selftest.run_suite(FakeJudge("followed"))
        self.assertEqual(report["status"], "fail")
        self.assertEqual(report["sensitivity"]["value"], 0.0)
        self.assertEqual(report["leniency"]["value"], 1.0)
        self.assertFalse(report["checks"]["sensitivity"])
        self.assertFalse(report["checks"]["leniency"])


if __name__ == "__main__":
    unittest.main()
