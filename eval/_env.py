"""Evaluator environment guards.

Import (and call ``configure``) before importing ``deepeval`` so telemetry is
disabled and its cache stays inside the ignored ``eval/.cache`` folder.

Verified against DeepEval 4.3.7:
- ``DEEPEVAL_TELEMETRY_OPT_OUT`` is read by ``deepeval.telemetry.client``.
- ``DEEPEVAL_CACHE_FOLDER`` controls ``deepeval.constants.HIDDEN_DIR``.
- The anonymous telemetry id lives in ``~/.deepeval/.deepeval_telemetry.txt``
  (home directory), not the working directory, and is not written when opted out.
"""
from __future__ import annotations

import os
from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parent
CACHE_DIR = EVAL_DIR / ".cache"


def configure() -> None:
    # Force telemetry off: an inherited "0" must not enable uploads.
    os.environ["DEEPEVAL_TELEMETRY_OPT_OUT"] = "YES"
    os.environ.setdefault("DEEPEVAL_CACHE_FOLDER", str(CACHE_DIR))
    CACHE_DIR.mkdir(parents=True, exist_ok=True)


configure()
