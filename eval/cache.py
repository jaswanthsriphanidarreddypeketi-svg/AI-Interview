"""Tiny JSON cache for judge results.

Only written when ``--cache`` is passed. The key includes the transcript text,
the rule/metric, the judge model, the prompt hash, and the rubric version, so a
changed prompt or rubric cannot silently reuse an old verdict.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import _env


def cache_key(payload) -> str:
    raw = json.dumps(payload, sort_keys=True, ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class JudgeCache:
    def __init__(self, directory=None):
        self.directory = Path(directory) if directory else (_env.CACHE_DIR / "judge")
        self.directory.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        return self.directory / f"{key}.json"

    def get(self, key: str):
        path = self._path(key)
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None

    def put(self, key: str, value) -> None:
        try:
            self._path(key).write_text(json.dumps(value, ensure_ascii=True) + "\n", encoding="utf-8")
        except OSError:
            pass
