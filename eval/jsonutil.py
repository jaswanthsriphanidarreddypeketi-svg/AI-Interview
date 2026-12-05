"""Small text/JSON helpers shared by the judge, rubric, and output writer."""
from __future__ import annotations

import json
import re

_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_FENCE_RE = re.compile(r"^\s*```(?:json)?\s*|\s*```\s*$", re.IGNORECASE)
_MARKER_RE = re.compile(r"</?untrusted_[^>]*>", re.IGNORECASE)


class JsonParseError(ValueError):
    pass


def parse_json_object(text) -> dict:
    """Parse the first JSON object in a model response.

    Tolerates markdown fences and leading/trailing prose, which some providers
    add even when asked for JSON only.
    """
    if isinstance(text, dict):
        return text
    raw = str(text or "").strip()
    raw = _FENCE_RE.sub("", raw).strip()
    try:
        value = json.loads(raw)
        if isinstance(value, dict):
            return value
    except json.JSONDecodeError:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start < 0 or end <= start:
        raise JsonParseError("model response did not contain a JSON object")
    try:
        value = json.loads(raw[start:end + 1])
    except json.JSONDecodeError as exc:
        raise JsonParseError(f"invalid JSON from model: {exc.msg}") from exc
    if not isinstance(value, dict):
        raise JsonParseError("model response JSON was not an object")
    return value


def redact_urls(text: str) -> str:
    return _URL_RE.sub("[url]", str(text or ""))


def neutralize_markers(text: str) -> str:
    """Stop untrusted text from closing or opening our wrapper markers."""
    return _MARKER_RE.sub("[marker]", str(text or ""))


def sanitize_text(text: str, interview_url: str | None = None) -> str:
    """Remove invite secrets, URLs, and marker breakouts before a prompt/output."""
    value = neutralize_markers(text)
    if interview_url:
        try:
            from contract import _secret_fragments  # shared, never prints values

            for fragment in _secret_fragments(interview_url):
                if fragment:
                    value = value.replace(fragment, "[redacted]")
        except Exception:  # noqa: BLE001 - sanitising is best effort
            pass
    return redact_urls(value)
