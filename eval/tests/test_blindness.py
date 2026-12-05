"""Blindness guard: the evaluator must not reference the candidate module."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "eval"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

EVAL_DIR = ROOT / "eval"

FORBIDDEN = (
    "src/persona",
    "src\\persona",
    "personas/",
    "personas\\",
    "candidate-log",
    "candidate_log",
    "candidatelog",
    "riley-chen",
    "decent-qa",
    "answerProvider",
    "answer_provider",
)


class BlindnessTests(unittest.TestCase):
    def test_evaluator_sources_do_not_reference_candidate_code(self):
        files = sorted(EVAL_DIR.glob("*.py"))
        self.assertTrue(files)
        for path in files:
            text = path.read_text(encoding="utf-8")
            for marker in FORBIDDEN:
                with self.subTest(file=path.name, marker=marker):
                    self.assertNotIn(marker, text)

    def test_evaluator_does_not_import_the_repo_src_tree(self):
        for path in sorted(EVAL_DIR.glob("*.py")):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("from src", text, path.name)
            self.assertNotIn("import src", text, path.name)

    def test_evaluator_reads_no_candidate_artifacts(self):
        # The evaluator's inputs are explicit CLI arguments only. These names
        # must not be opened by default.
        joined = "\n".join(path.read_text(encoding="utf-8") for path in EVAL_DIR.glob("*.py"))
        self.assertNotIn("candidate-log.json", joined)
        self.assertNotIn("personas/", joined)
        self.assertNotIn("src/persona", joined)


if __name__ == "__main__":
    unittest.main()
