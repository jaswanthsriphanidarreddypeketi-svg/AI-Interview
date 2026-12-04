"""Hand-written validator for contract/conversation.json (schema 1).

No schema library. Rejects unknown keys, unknown schema versions, inconsistent
speaker/kind pairs, duplicate JSON keys, and out-of-order clocks. Errors carry
stable codes so the Node and Python suites can share contract/fixtures/invalid/.

The evaluator side additionally rejects text containing the current INTERVIEW_URL,
the value of its invite query parameter, or a token-like path segment. Error
messages never echo those values.
"""
from __future__ import annotations

import json
import math
import os
import re
import sys
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlparse

SCHEMA = 1
TOP_KEYS = {"schema", "turns"}
TURN_KEYS = {"i", "speaker", "kind", "text", "t", "ackText", "questionText", "wer", "textSource"}
SPEAKERS = {"interviewer", "candidate"}
KINDS = {"greeting", "question", "ack", "reminder", "outro", "answer", "unknown"}
INTERVIEWER_KINDS = {"greeting", "question", "ack", "reminder", "outro", "unknown"}
CANDIDATE_KINDS = {"answer", "unknown"}
SOURCES = {"heard", "intended"}

_UNSET = object()
_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_TOKEN_KEY_RE = re.compile(r"(invite|token|key|code|secret|access|auth)", re.IGNORECASE)
_TOKEN_PATH_RE = re.compile(r"[A-Za-z0-9_-]{16,}")


class _DuplicateKeyError(ValueError):
    """Raised by the object_pairs_hook when a JSON object repeats a key."""

    def __init__(self, key: str) -> None:
        self.key = key
        super().__init__(f"duplicate key: {key}")


def _reject_duplicate_keys(pairs):
    seen: set[str] = set()
    for key, _ in pairs:
        if key in seen:
            raise _DuplicateKeyError(key)
        seen.add(key)
    return dict(pairs)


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


def _secret_fragments(interview_url: str | None) -> list[str]:
    """Return the URL, invite/token query values, and token-like path segments.

    The returned values are only used for substring matching. Callers must never
    include them in an error message.
    """
    if not interview_url:
        return []
    fragments = [interview_url]
    try:
        parsed = urlparse(interview_url)
    except ValueError:
        return fragments

    for key, value in parse_qsl(parsed.query, keep_blank_values=True):
        if value and (_TOKEN_KEY_RE.search(key) or len(value) >= 12):
            fragments.append(value)

    # Keep the raw (still percent-encoded) query values too, in case the leaked
    # text copied the URL form rather than the decoded value.
    for pair in parsed.query.split("&"):
        if "=" not in pair:
            continue
        raw_key, raw_value = pair.split("=", 1)
        if raw_value and (_TOKEN_KEY_RE.search(raw_key) or len(raw_value) >= 12):
            fragments.append(raw_value)

    for segment in parsed.path.split("/"):
        for candidate in (segment, unquote(segment)):
            if _TOKEN_PATH_RE.fullmatch(candidate):
                fragments.append(candidate)

    # Longest first so the full URL is reported once per field.
    return sorted(set(fragments), key=len, reverse=True)


def validate_conversation(data, interview_url=_UNSET) -> dict:
    """Return {ok, errors: [{code, message}], warnings} for a parsed conversation.

    interview_url defaults to os.environ["INTERVIEW_URL"]. Pass "" to disable the
    check explicitly (used by the tests).
    """
    errors: list[dict] = []
    warnings: list[str] = []
    if interview_url is _UNSET:
        interview_url = os.environ.get("INTERVIEW_URL")
    secrets = _secret_fragments(interview_url)

    def add(code: str, message: str) -> None:
        errors.append({"code": code, "message": message})

    if not isinstance(data, dict):
        add("not_object", "conversation must be a JSON object")
        return {"ok": False, "errors": errors, "warnings": warnings}

    for key in data:
        if key not in TOP_KEYS:
            add("unknown_key", f"unknown top-level key: {key}")
    schema = data.get("schema")
    if isinstance(schema, bool) or schema != SCHEMA:
        add("bad_schema", f"schema must be {SCHEMA}")
    turns = data.get("turns")
    if not isinstance(turns, list):
        add("turns_not_array", "turns must be an array")
        return {"ok": False, "errors": errors, "warnings": warnings}

    seen: set[int] = set()
    times: list[tuple[int, float]] = []
    last_index = -1
    for idx, turn in enumerate(turns):
        p = f"turns[{idx}]"
        if not isinstance(turn, dict):
            add("turn_not_object", f"{p} must be an object")
            continue
        for key in turn:
            if key not in TURN_KEYS:
                add("unknown_key", f"{p}: unknown key: {key}")

        i = turn.get("i")
        if not _is_int(i) or i < 0:
            add("bad_index", f"{p}.i must be a non-negative integer")
        elif i in seen:
            add("duplicate_index", f"{p}.i is duplicated ({i})")
        else:
            if i <= last_index:
                add("bad_index_order", f"{p}.i must increase in array order")
            last_index = max(last_index, i)
            seen.add(i)

        speaker_ok = turn.get("speaker") in SPEAKERS
        kind_ok = turn.get("kind") in KINDS
        if not speaker_ok:
            add("bad_speaker", f'{p}.speaker must be "interviewer" or "candidate"')
        if not kind_ok:
            add("bad_kind", f"{p}.kind must be one of {', '.join(sorted(KINDS))}")
        if speaker_ok and kind_ok:
            if turn["speaker"] == "candidate" and turn["kind"] not in CANDIDATE_KINDS:
                add("bad_speaker_kind", f'{p}: a candidate turn must have kind "answer" or "unknown"')
            if turn["speaker"] == "interviewer" and turn["kind"] not in INTERVIEWER_KINDS:
                add("bad_speaker_kind", f'{p}: an interviewer turn must not have kind "answer"')

        if not _is_nonempty(turn.get("text")):
            add("bad_text", f"{p}.text must be a non-empty string")
        t = turn.get("t")
        if not _is_number(t) or t < 0:
            add("bad_time", f"{p}.t must be a finite number >= 0")
        else:
            times.append((idx, t))

        for key in ("ackText", "questionText"):
            if key in turn and not _is_nonempty(turn[key]):
                add("bad_optional_text", f"{p}.{key} must be a non-empty string when present")

        if "wer" in turn:
            wer = turn["wer"]
            if not _is_number(wer) or wer < 0:
                add("bad_wer", f"{p}.wer must be a finite number >= 0 when present")

        if "textSource" in turn and turn["textSource"] not in SOURCES:
            add("bad_text_source", f'{p}.textSource must be "heard" or "intended"')

        for key in ("text", "ackText", "questionText"):
            value = turn.get(key)
            if not isinstance(value, str):
                continue
            leaked = any(fragment in value for fragment in secrets)
            if leaked:
                # Never echo the URL or token value.
                add("url_leak", f"{p}.{key} contains an interview invite URL or token")
            if _URL_RE.search(value):
                warnings.append(f"{p}.{key} contains a URL")

    # The turns array is the conversation order; the clock must not go backwards.
    for k in range(1, len(times)):
        if times[k][1] < times[k - 1][1]:
            add(
                "bad_time_order",
                f"turns[{times[k][0]}].t is earlier than turns[{times[k - 1][0]}].t",
            )

    return {"ok": not errors, "errors": errors, "warnings": warnings}


def load_conversation(path, interview_url=_UNSET) -> dict:
    # utf-8-sig tolerates a BOM, which Windows editors commonly add.
    raw = Path(path).read_text(encoding="utf-8-sig")
    try:
        data = json.loads(raw, object_pairs_hook=_reject_duplicate_keys)
    except _DuplicateKeyError as exc:
        return {
            "ok": False,
            "errors": [{"code": "duplicate_key", "message": str(exc)}],
            "warnings": [],
            "data": None,
        }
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
        # JSONDecodeError messages contain position only, never the document text.
        print(json.dumps({
            "ok": False,
            "errors": [{"code": "invalid_json", "message": str(exc)}],
            "warnings": [],
        }, indent=2))
        return 2
    result.pop("data", None)
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
