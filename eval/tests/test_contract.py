"""Shared-fixture tests for eval/contract.py.

Run:
    python -m unittest discover -s eval/tests -p "test_*.py" -v
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))

import contract  # noqa: E402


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
    def test_shared_fixtures_validate(self):
        fixtures = sorted((ROOT / "contract" / "fixtures").glob("*.json"))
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

    def test_resume_word_is_allowed(self):
        data = {"schema": 1, "turns": [turn({"text": "Your resume mentions Playwright. Can you explain that project?"})]}
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])

    def test_empty_turns_allowed(self):
        self.assertTrue(contract.validate_conversation({"schema": 1, "turns": []}, interview_url="")["ok"])

    def test_unknown_top_level_key(self):
        result = contract.validate_conversation({"schema": 1, "turns": [], "extra": True}, interview_url="")
        self.assertFalse(result["ok"])

    def test_unknown_turn_key(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"extra": True})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_unknown_schema_version(self):
        self.assertFalse(contract.validate_conversation({"schema": 2, "turns": []}, interview_url="")["ok"])

    def test_schema_string_rejected(self):
        self.assertFalse(contract.validate_conversation({"schema": "1", "turns": []}, interview_url="")["ok"])

    def test_schema_bool_rejected(self):
        self.assertFalse(contract.validate_conversation({"schema": True, "turns": []}, interview_url="")["ok"])

    def test_turns_not_array(self):
        self.assertFalse(contract.validate_conversation({"schema": 1, "turns": {}}, interview_url="")["ok"])

    def test_turn_not_object(self):
        self.assertFalse(contract.validate_conversation({"schema": 1, "turns": ["nope"]}, interview_url="")["ok"])

    def test_unknown_speaker(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"speaker": "system"})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_unknown_kind(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"kind": "monologue"})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_unknown_text_source(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"textSource": "guessed"})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_missing_text(self):
        data = {"schema": 1, "turns": [turn()]}
        del data["turns"][0]["text"]
        self.assertFalse(contract.validate_conversation(data, interview_url="")["ok"])

    def test_empty_text(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"text": "   "})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_missing_t(self):
        data = {"schema": 1, "turns": [turn()]}
        del data["turns"][0]["t"]
        self.assertFalse(contract.validate_conversation(data, interview_url="")["ok"])

    def test_negative_t(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"t": -1})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_bool_i_rejected(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"i": True})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_duplicate_i(self):
        result = contract.validate_conversation(
            {"schema": 1, "turns": [turn({"i": 0}), turn({"i": 0})]}, interview_url=""
        )
        self.assertFalse(result["ok"])

    def test_negative_wer(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"wer": -0.1})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_empty_ack_text(self):
        result = contract.validate_conversation({"schema": 1, "turns": [turn({"ackText": ""})]}, interview_url="")
        self.assertFalse(result["ok"])

    def test_current_interview_url_is_rejected_without_echo(self):
        fake = "https://test.example.com/interviews?invite=FAKE_TOKEN_FOR_TEST"
        data = {"schema": 1, "turns": [turn({"text": f"Join here: {fake}"})]}
        result = contract.validate_conversation(data, interview_url=fake)
        self.assertFalse(result["ok"])
        blob = json.dumps(result)
        self.assertIn("INTERVIEW_URL", blob)
        self.assertNotIn(fake, blob)

    def test_url_warning_is_not_an_error(self):
        data = {"schema": 1, "turns": [turn({"text": "My portfolio is at https://example.com."})]}
        result = contract.validate_conversation(data, interview_url="")
        self.assertTrue(result["ok"], result["errors"])
        self.assertTrue(any("URL" in w for w in result["warnings"]))

    def test_interview_url_env_is_used(self):
        fake = "https://test.example.com/interviews?invite=FAKE_TOKEN_FOR_TEST"
        data = {"schema": 1, "turns": [turn({"text": f"Join here: {fake}"})]}
        result = contract.validate_conversation(data, interview_url=fake)
        self.assertFalse(result["ok"])

    def test_utf8_bom_file_loads(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bom.json"
            path.write_text("\ufeff" + json.dumps({"schema": 1, "turns": [turn()]}), encoding="utf-8")
            result = contract.load_conversation(path, interview_url="")
            self.assertTrue(result["ok"], result["errors"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
