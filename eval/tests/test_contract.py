"""Shared-fixture tests for eval/contract.py.

Run:
    python -m unittest discover -s eval/tests -p "test_*.py" -v
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))

import contract  # noqa: E402

FIXTURE_DIR = ROOT / "contract" / "fixtures"
INVALID_DIR = FIXTURE_DIR / "invalid"


def turn(over=None):
    data = {
        "i": 0,
        "speaker": "interviewer",
        "kind": "question",
        "text": "Tell me about yourself.",
        "t": 1.5,
    }
    if over:
        data.update(over)
    return data


class ContractTests(unittest.TestCase):
    def codes(self, result):
        return [error["code"] for error in result["errors"]]

    def assert_invalid_code(self, data, code):
        result = contract.validate_conversation(data, interview_url="")
        self.assertFalse(result["ok"])
        self.assertIn(code, self.codes(result), result["errors"])
        return result

    def test_shared_fixtures_validate(self):
        fixtures = sorted(FIXTURE_DIR.glob("*.json"))
        self.assertEqual(len(fixtures), 3, fixtures)
        for path in fixtures:
            with self.subTest(fixture=path.name):
                data = json.loads(path.read_text(encoding="utf-8"))
                result = contract.validate_conversation(data, interview_url="")
                self.assertTrue(result["ok"], result["errors"])

    def test_example_validates(self):
        data = json.loads((ROOT / "contract" / "conversation.example.json").read_text(encoding="utf-8"))
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])

    def test_shared_invalid_fixtures(self):
        manifest = json.loads((INVALID_DIR / "cases.json").read_text(encoding="utf-8"))
        listed = {case["file"] for case in manifest["cases"]}
        present = {path.name for path in INVALID_DIR.glob("*.json") if path.name != "cases.json"}
        self.assertEqual(listed, present)

        for case in manifest["cases"]:
            path = INVALID_DIR / case["file"]
            if case.get("mode") == "load":
                result = contract.load_conversation(path, interview_url="")
            else:
                data = json.loads(path.read_text(encoding="utf-8"))
                result = contract.validate_conversation(data, interview_url="")
            with self.subTest(fixture=case["file"]):
                self.assertFalse(result["ok"])
                self.assertIn(case["code"], self.codes(result), result["errors"])

    def test_resume_word_is_allowed(self):
        data = {"schema": 1, "turns": [turn({"text": "Your resume mentions Playwright. Can you explain that project?"})]}
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])

    def test_empty_turns_allowed(self):
        self.assertTrue(contract.validate_conversation({"schema": 1, "turns": []}, interview_url="")["ok"])

    def test_wer_above_one_allowed(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"wer": 1.5})]}, interview_url="")
        self.assertTrue(result["ok"], result["errors"])

    def test_equal_timestamps_allowed(self):
        data = {"schema": 1, "turns": [turn({"i": 0, "t": 2}), turn({"i": 1, "t": 2})]}
        self.assertTrue(contract.validate_conversation(data, interview_url="")["ok"])

    def test_non_contiguous_increasing_i_allowed(self):
        data = {"schema": 1, "turns": [turn({"i": 0, "t": 1}), turn({"i": 5, "t": 2})]}
        self.assertTrue(contract.validate_conversation(data, interview_url="")["ok"])

    def test_candidate_unknown_kind_allowed(self):
        data = {"schema": 1, "turns": [turn({"speaker": "candidate", "kind": "unknown"})]}
        self.assertTrue(contract.validate_conversation(data, interview_url="")["ok"])

    def test_boolean_i_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"i": True})]}, "bad_index")

    def test_boolean_t_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"t": True})]}, "bad_time")

    def test_nan_t_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"t": float("nan")})]}, "bad_time")

    def test_infinity_t_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"t": float("inf")})]}, "bad_time")

    def test_nan_wer_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"wer": float("nan")})]}, "bad_wer")

    def test_infinity_wer_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"wer": float("inf")})]}, "bad_wer")

    def test_candidate_question_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"speaker": "candidate"})]}, "bad_speaker_kind")

    def test_interviewer_answer_rejected(self):
        self.assert_invalid_code({"schema": 1, "turns": [turn({"kind": "answer"})]}, "bad_speaker_kind")

    def test_time_order_rejected(self):
        data = {"schema": 1, "turns": [turn({"i": 0, "t": 5}), turn({"i": 1, "t": 4})]}
        self.assert_invalid_code(data, "bad_time_order")

    def test_index_order_rejected(self):
        data = {"schema": 1, "turns": [turn({"i": 1, "t": 1}), turn({"i": 0, "t": 2})]}
        self.assert_invalid_code(data, "bad_index_order")

    def test_url_warning_is_not_an_error(self):
        data = {"schema": 1, "turns": [turn({"text": "My portfolio is at https://example.com."})]}
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])
        self.assertTrue(any("URL" in warning for warning in result["warnings"]))

    def test_full_interview_url_is_rejected_without_echo(self):
        fake = "https://test.example.com/interviews?invite=FAKE_TOKEN_FOR_TEST"
        data = {"schema": 1, "turns": [turn({"text": f"Join here: {fake}"})]}
        result = contract.validate_conversation(data, interview_url=fake)
        self.assertFalse(result["ok"])
        self.assertIn("url_leak", self.codes(result))
        blob = json.dumps(result)
        self.assertNotIn(fake, blob)
        self.assertNotIn("FAKE_TOKEN_FOR_TEST", blob)

    def test_bare_invite_token_is_rejected_without_echo(self):
        fake = "https://test.example.com/interviews?invite=FAKE_TOKEN_FOR_TEST"
        data = {"schema": 1, "turns": [turn({"text": "my code is FAKE_TOKEN_FOR_TEST"})]}
        result = contract.validate_conversation(data, interview_url=fake)
        self.assertFalse(result["ok"])
        self.assertIn("url_leak", self.codes(result))
        self.assertNotIn("FAKE_TOKEN_FOR_TEST", json.dumps(result))

    def test_token_like_path_segment_is_rejected_without_echo(self):
        segment = "ABCDEFGHIJKLMNOPQRSTUV"
        fake = f"https://test.example.com/interviews/{segment}"
        data = {"schema": 1, "turns": [turn({"text": f"the link is {segment}"})]}
        result = contract.validate_conversation(data, interview_url=fake)
        self.assertFalse(result["ok"])
        self.assertIn("url_leak", self.codes(result))
        self.assertNotIn(segment, json.dumps(result))

    def test_interview_url_env_is_used(self):
        fake = "https://test.example.com/interviews?invite=FAKE_TOKEN_FOR_TEST"
        data = {"schema": 1, "turns": [turn({"text": f"Join here: {fake}"})]}
        with mock.patch.dict(os.environ, {"INTERVIEW_URL": fake}):
            result = contract.validate_conversation(data)
        self.assertFalse(result["ok"])
        self.assertIn("url_leak", self.codes(result))

    def test_empty_interview_url_disables_the_check(self):
        data = {"schema": 1, "turns": [turn({"text": "Join here: https://test.example.com/interviews?invite=FAKE"})]}
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])

    def test_duplicate_key_fixture_is_valid_to_plain_json(self):
        # Plain json.loads keeps the last duplicate; load_conversation must not.
        raw = (INVALID_DIR / "duplicate-key.json").read_text(encoding="utf-8")
        json.loads(raw)
        result = contract.load_conversation(INVALID_DIR / "duplicate-key.json", interview_url="")
        self.assertFalse(result["ok"])
        self.assertIn("duplicate_key", self.codes(result))

    def test_nested_duplicate_key_is_rejected(self):
        raw = '{"schema":1,"turns":[{"i":0,"speaker":"interviewer","kind":"question","text":"a","text":"b","t":1}]}'
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "dup.json"
            path.write_text(raw, encoding="utf-8")
            result = contract.load_conversation(path, interview_url="")
        self.assertFalse(result["ok"])
        self.assertIn("duplicate_key", self.codes(result))

    def test_utf8_bom_file_loads(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bom.json"
            path.write_text("\ufeff" + json.dumps({"schema": 1, "turns": [turn()]}), encoding="utf-8")
            result = contract.load_conversation(path, interview_url="")
            self.assertTrue(result["ok"], result["errors"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
