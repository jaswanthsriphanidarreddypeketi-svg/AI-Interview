"""Offline tests for eval/metrics.py adjacency selection."""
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
    def test_only_question_ack_unknown_and_ack_text_preferred(self):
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
        self.assertEqual([row["interviewer_i"] for row in rows], [3, 4])
        self.assertEqual(rows[0]["interviewer_text"], "Nice concrete example.")
        self.assertEqual(rows[1]["interviewer_text"], "Thanks, that is useful.")

    def test_interviewer_turn_before_any_candidate_is_ignored(self):
        turns = [
            turn(0, "interviewer", "greeting", "Hello.", 0.0),
            turn(1, "interviewer", "question", "Tell me about yourself.", 1.0),
            turn(2, "candidate", "answer", "I test software.", 4.0, wer=0.0, textSource="heard"),
            turn(3, "interviewer", "outro", "Thanks.", 7.0),
        ]
        self.assertEqual(metrics.adjacencies(conversation(turns)), [])


if __name__ == "__main__":
    unittest.main()
