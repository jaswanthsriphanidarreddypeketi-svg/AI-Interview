"""Offline tests for eval/metrics.py adjacency grouping and metric inputs."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import metrics  # noqa: E402
from helpers import conversation, turn  # noqa: E402


class AdjacencyTests(unittest.TestCase):
    def test_ack_bubble_and_question_bubble_are_one_row(self):
        turns = [
            turn(0, "candidate", "answer", "I built regression tests.", 1.0, wer=0.0, textSource="heard"),
            turn(1, "interviewer", "greeting", "Hello there.", 2.0),
            turn(2, "interviewer", "reminder", "Five minutes remain.", 3.0),
            turn(3, "interviewer", "question", "How did you decide what to automate?", 4.0,
                 ackText="Nice concrete example."),
            turn(4, "interviewer", "ack", "Thanks, that is useful.", 5.0),
            turn(5, "interviewer", "outro", "Bye.", 6.0),
        ]
        rows = metrics.adjacencies(conversation(turns))
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row["interviewer_i"], 3)
        self.assertEqual(row["interviewer_ids"], [3, 4])
        self.assertEqual(row["kinds"], ["question", "ack"])
        self.assertEqual(
            row["response_text"],
            "How did you decide what to automate? Thanks, that is useful.",
        )
        self.assertEqual(row["ack_text"], "Nice concrete example.")
        self.assertEqual(row["ack_source"], "ackText")

    def test_ack_bubble_is_used_when_ack_text_is_absent(self):
        turns = [
            turn(0, "candidate", "answer", "I test software.", 1.0, wer=0.0, textSource="heard"),
            turn(1, "interviewer", "ack", "That is a useful detail.", 2.0),
            turn(2, "interviewer", "question", "What did you automate?", 3.0),
        ]
        row = metrics.adjacencies(conversation(turns))[0]
        self.assertEqual(row["ack_text"], "That is a useful detail.")
        self.assertEqual(row["ack_source"], "ackTurn")

    def test_question_only_response_falls_back_to_whole_response(self):
        turns = [
            turn(0, "candidate", "answer", "I test software.", 1.0, wer=0.0, textSource="heard"),
            turn(1, "interviewer", "question", "What did you automate?", 2.0),
        ]
        row = metrics.adjacencies(conversation(turns))[0]
        self.assertEqual(row["ack_text"], "What did you automate?")
        self.assertEqual(row["ack_source"], "response")

    def test_interviewer_turn_before_any_candidate_is_ignored(self):
        turns = [
            turn(0, "interviewer", "greeting", "Hello.", 0.0),
            turn(1, "interviewer", "question", "Tell me about yourself.", 1.0),
            turn(2, "candidate", "answer", "I test software.", 4.0, wer=0.0, textSource="heard"),
            turn(3, "interviewer", "outro", "Thanks.", 7.0),
        ]
        self.assertEqual(metrics.adjacencies(conversation(turns)), [])

    def test_faithfulness_input_includes_earlier_answers(self):
        turns = [
            turn(0, "candidate", "answer", "I worked at Acme as a QA engineer.", 1.0,
                 wer=0.0, textSource="heard"),
            turn(1, "interviewer", "question", "What did you automate?", 2.0),
            turn(2, "candidate", "answer", "Mostly Playwright regression tests.", 4.0,
                 wer=0.0, textSource="heard"),
            turn(3, "interviewer", "question", "Earlier you mentioned Acme; how did you use Playwright there?", 6.0),
        ]
        row = metrics.adjacencies(conversation(turns))[1]
        prior, output = metrics.metric_inputs("faithfulness_to_candidate", row)
        self.assertIn("Acme", prior)
        self.assertIn("Mostly Playwright regression tests.", prior)
        self.assertEqual(output, "Earlier you mentioned Acme; how did you use Playwright there?")
        self.assertNotEqual(prior, row["candidate_text"])

    def test_metric_input_selection(self):
        turns = [
            turn(0, "candidate", "answer", "I built regression tests.", 1.0, wer=0.0, textSource="heard"),
            turn(1, "interviewer", "question", "How did you decide?", 2.0, ackText="Nice example."),
        ]
        row = metrics.adjacencies(conversation(turns))[0]
        self.assertEqual(
            metrics.metric_inputs("specific_acknowledgement", row),
            ("I built regression tests.", "Nice example."),
        )
        self.assertEqual(
            metrics.metric_inputs("professional_tone", row),
            ("I built regression tests.", "Nice example."),
        )
        self.assertEqual(
            metrics.metric_inputs("follow_through", row),
            ("I built regression tests.", "How did you decide?"),
        )
        prior, output = metrics.metric_inputs("faithfulness_to_candidate", row)
        self.assertIn("[0] candidate/answer: I built regression tests.", prior)
        self.assertEqual(output, "How did you decide?")


if __name__ == "__main__":
    unittest.main()
