"""Hand-written validator for contract/conversation.json (schema 1).

No schema library. Rejects unknown keys and unknown schema versions.
The evaluator side additionally rejects text containing the current INTERVIEW_URL
value (when set) and warns about URLs in text.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
from pathlib import Path

SCHEMA = 1
TOP_KEYS = {"schema", "turns"}
TURN_KEYS = {"i", "speaker", "kind", "text", "t", "ackText", "questionText", "wer", "textSource"}
SPEAKERS = {"interviewer", "candidate"}
KINDS = {"greeting", "question", "ack", "reminder", "outro", "answer", "unknown"}
SOURCES = {"heard", "intended"}

_UNSET = object()
_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)


def _is_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _is_nonempty(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def validate_conversation(data, interview_url=_UNSET) -> dict:
    """Return {ok, errors, warnings} for a parsed conversation object.

    interview_url defaults to os.environ["INTERVIEW_URL"]. Pass "" to disable the
    check explicitly (used by the tests).
    """
    errors: list[str] = []
    warnings: list[str] = []
    if interview_url is _UNSET:
        interview_url = os.environ.get("INTERVIEW_URL")

    def add(message: str) -> None:
        errors.append(message)

    if not isinstance(data, dict):
        return {"ok": False, "errors": ["conversation must be a JSON object"], "warnings": warnings}

    for key in data:
        if key not in TOP_KEYS:
            add(f"unknown top-level key: {key}")
    if data.get("schema") != SCHEMA or isinstance(data.get("schema"), bool):
        add(f"schema must be {SCHEMA}")
    turns = data.get("turns")
    if not isinstance(turns, list):
        add("turns must be an array")
        return {"ok": False, "errors": errors, "warnings": warnings}

    seen: set[int] = set()
    for idx, turn in enumerate(turns):
        p = f"turns[{idx}]"
        if not isinstance(turn, dict):
            add(f"{p} must be an object")
            continue
        for key in turn:
            if key not in TURN_KEYS:
                add(f"{p}: unknown key: {key}")

        i = turn.get("i")
        if not _is_int(i) or i < 0:
            add(f"{p}.i must be a non-negative integer")
        elif i in seen:
            add(f"{p}.i is duplicated ({i})")
        else:
            seen.add(i)

        if turn.get("speaker") not in SPEAKERS:
            add(f'{p}.speaker must be "interviewer" or "candidate"')
        if turn.get("kind") not in KINDS:
            add(f"{p}.kind must be one of {', '.join(sorted(KINDS))}")
        if not _is_nonempty(turn.get("text")):
            add(f"{p}.text must be a non-empty string")
        t = turn.get("t")
        if not _is_number(t) or t < 0:
            add(f"{p}.t must be a finite number >= 0")

        for key in ("ackText", "questionText"):
            if key in turn and not _is_nonempty(turn[key]):
                add(f"{p}.{key} must be a non-empty string when present")

        if "wer" in turn:
            wer = turn["wer"]
            if not _is_number(wer) or wer < 0:
                add(f"{p}.wer must be a finite number >= 0 when present")

        if "textSource" in turn and turn["textSource"] not in SOURCES:
            add(f'{p}.textSource must be "heard" or "intended"')

        for key in ("text", "ackText", "questionText"):
            value = turn.get(key)
            if not isinstance(value, str):
                continue
            if interview_url and interview_url in value:
                # Never echo the URL value.
                add(f"{p}.{key} contains the current INTERVIEW_URL")
            if _URL_RE.search(value):
                warnings.append(f"{p}.{key} contains a URL")

    return {"ok": not errors, "errors": errors, "warnings": warnings}


def load_conversation(path, interview_url=_UNSET) -> dict:
    # utf-8-sig tolerates a BOM, which Windows editors commonly add.
    data = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    result = validate_conversation(data, interview_url=interview_url)
    result["data"] = data
    return result


def main(argv=None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Validate a conversation.json against schema 1.")
    parser.add_argument("file")
    parser.add_argument("--interview-url", default=_UNSET,
                        help="reject text containing this value (default: INTERVIEW_URL env var)")
    args = parser.parse_args(argv)
    try:
        result = load_conversation(args.file, interview_url=args.interview_url)
    except Exception as exc:  # noqa: BLE001 - CLI boundary
        print(json.dumps({"ok": False, "errors": [str(exc)], "warnings": []}, indent=2))
        return 2
    result.pop("data", None)
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
