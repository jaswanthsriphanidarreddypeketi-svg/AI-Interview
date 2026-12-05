"""Offline tests for eval/rubric.py."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import rubric as rubric_mod  # noqa: E402
from helpers import PROMPT, StubJudge, reviewed_rubric, rule  # noqa: E402


class RubricTests(unittest.TestCase):
    def test_generate_rubric_starts_unreviewed(self):
        judge = StubJudge([{"rules": [
            rule("one-question", check="deterministic:max_one_question_per_turn"),
            rule("specific-ack", category="acknowledgement style",
                 text="Acknowledge with a specific reference.",
                 source="Acknowledge the candidate's previous answer with a specific reference."),
        ]}])
        data = rubric_mod.generate_rubric(PROMPT, judge)
        self.assertFalse(data["reviewed"])
        self.assertEqual(data["promptHash"], rubric_mod.prompt_hash(PROMPT))
        self.assertEqual(len(data["rules"]), 2)

    def test_valid_rubric_round_trips(self):
        data = reviewed_rubric(PROMPT, [
            rule("one-question", check="deterministic:max_one_question_per_turn"),
        ])
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertTrue(result["ok"], result["errors"])
        self.assertEqual(result["rubric"]["rules"][0]["check"], "deterministic:max_one_question_per_turn")

    def test_unknown_deterministic_name_is_rewritten(self):
        data = reviewed_rubric(PROMPT, [rule("mystery", check="deterministic:does_not_exist")])
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertTrue(result["ok"], result["errors"])
        self.assertEqual(result["rubric"]["rules"][0]["check"], "llm")
        self.assertTrue(result["rubric"]["rules"][0]["needsReview"])
        self.assertTrue(result["warnings"])

    def test_duplicate_ids_rejected(self):
        data = reviewed_rubric(PROMPT, [rule("same"), rule("same")])
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertFalse(result["ok"])
        self.assertTrue(any("duplicated" in error for error in result["errors"]))

    def test_source_not_in_prompt_rejected(self):
        data = reviewed_rubric(PROMPT, [rule("bad-source", source="This sentence is not in the prompt.")])
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertFalse(result["ok"])
        self.assertTrue(any("not a substring" in error for error in result["errors"]))

    def test_placeholder_marks_needs_review(self):
        prompt = PROMPT + "\nAddress the candidate as {{agent_name}}."
        data = reviewed_rubric(prompt, [rule(
            "placeholder",
            text="Use the configured agent name.",
            source="Address the candidate as {{agent_name}}.",
        )])
        result = rubric_mod.validate_rubric(data, prompt_text=prompt)
        self.assertTrue(result["ok"], result["errors"])
        self.assertTrue(result["rubric"]["rules"][0]["needsReview"])
        self.assertTrue(any("placeholder" in warning for warning in result["warnings"]))

    def test_unknown_keys_rejected(self):
        data = reviewed_rubric(PROMPT, [rule("ok-rule")])
        data["extra"] = True
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertFalse(result["ok"])
        self.assertTrue(any("unknown top-level" in error for error in result["errors"]))

    def test_unknown_check_rejected(self):
        data = reviewed_rubric(PROMPT, [rule("bad-check", check="something-else")])
        result = rubric_mod.validate_rubric(data, prompt_text=PROMPT)
        self.assertFalse(result["ok"])
        self.assertTrue(any("must be 'llm'" in error for error in result["errors"]))

    def _write(self, directory, data):
        path = Path(directory) / "rubric.json"
        path.write_text(json.dumps(data, indent=2), encoding="utf-8")
        return path

    def test_reviewed_rubric_loads(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, reviewed_rubric(PROMPT, [rule("ok-rule")]))
            loaded = rubric_mod.load_rubric(path, PROMPT)
            self.assertTrue(loaded["reviewed"])

    def test_unreviewed_rubric_refused(self):
        data = reviewed_rubric(PROMPT, [rule("ok-rule")])
        data["reviewed"] = False
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, data)
            with self.assertRaises(rubric_mod.RubricError) as ctx:
                rubric_mod.load_rubric(path, PROMPT)
            self.assertEqual(ctx.exception.code, "unreviewed_rubric")

    def test_stale_rubric_refused(self):
        data = reviewed_rubric(PROMPT, [rule("ok-rule")])
        with tempfile.TemporaryDirectory() as tmp:
            path = self._write(tmp, data)
            with self.assertRaises(rubric_mod.RubricError) as ctx:
                rubric_mod.load_rubric(path, PROMPT + "\nA new instruction.")
            self.assertEqual(ctx.exception.code, "stale_rubric")

    def test_duplicate_json_key_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "rubric.json"
            path.write_text(
                '{"reviewed": true, "reviewed": true, "rubricVersion": 1, '
                '"promptHash": "' + rubric_mod.prompt_hash(PROMPT) + '", "rules": []}',
                encoding="utf-8",
            )
            with self.assertRaises(rubric_mod.RubricError) as ctx:
                rubric_mod.load_rubric(path, PROMPT)
            self.assertEqual(ctx.exception.code, "duplicate_key")


    def test_generate_drops_invalid_source_rule(self):
        judge = StubJudge([{"rules": [
            rule("one-question", check="deterministic:max_one_question_per_turn"),
            rule("bogus", text="An invented rule.", source="This sentence is not in the prompt at all."),
        ]}])
        data = rubric_mod.generate_rubric(PROMPT, judge)
        self.assertEqual([item["id"] for item in data["rules"]], ["one-question"])
        self.assertTrue(any("dropped" in note for note in data["notes"]))

    def test_generate_repairs_near_miss_source(self):
        judge = StubJudge([{"rules": [
            rule("one-question", source="Ask a single question per turn."),
        ]}])
        data = rubric_mod.generate_rubric(PROMPT, judge)
        self.assertEqual(data["rules"][0]["source"], "Ask one question per turn.")
        self.assertTrue(data["rules"][0]["needsReview"])
        self.assertTrue(any("repaired" in note for note in data["notes"]))

    def test_generate_fails_when_no_source_is_found(self):
        judge = StubJudge([{"rules": [
            rule("bogus", source="This sentence is not in the prompt at all."),
        ]}])
        with self.assertRaises(rubric_mod.RubricError) as ctx:
            rubric_mod.generate_rubric(PROMPT, judge)
        self.assertEqual(ctx.exception.code, "invalid_rubric")


if __name__ == "__main__":
    unittest.main()
