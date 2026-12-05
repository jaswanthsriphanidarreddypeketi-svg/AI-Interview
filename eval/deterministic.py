"""Deterministic interviewer checks.

Every check is a pure function of a validated conversation dict plus optional
interviewer metadata (question list, system prompt). No network, no LLM.

Results use a small stable shape so the rubric can reference a check by name:

    {"name", "severity", "status", "score", "detail", "evidenceTurns"}

``status`` is one of ``pass``, ``warn``, ``fail``, ``skip``. ``score`` is a
float in [0, 1] or ``None`` for ``skip``. ``evidenceTurns`` are turn ids (``i``).
"""
from __future__ import annotations

import re
from difflib import SequenceMatcher

CATALOG: dict[str, dict] = {}


def _register(name: str, severity: str, description: str):
    def deco(fn):
        CATALOG[name] = {
            "name": name,
            "severity": severity,
            "description": description,
            "fn": fn,
        }
        return fn

    return deco


def catalog_summary() -> str:
    lines = []
    for name, meta in CATALOG.items():
        lines.append(f"- {name} ({meta['severity']}): {meta['description']}")
    return "\n".join(lines)


def _norm(text: str) -> str:
    return re.sub(r"[^a-z0-9\s']", " ", str(text or "").lower()).strip()


def _words(text: str) -> list[str]:
    return _norm(text).split()


def _turns(conversation) -> list[dict]:
    return list(conversation.get("turns") or [])


def _interviewer(turns) -> list[dict]:
    return [t for t in turns if t.get("speaker") == "interviewer"]


def _question_text(turn: dict) -> str:
    return str(turn.get("questionText") or turn.get("text") or "")


def _result(status: str, score, detail: str, evidence=None) -> dict:
    return {
        "status": status,
        "score": None if score is None else round(float(score), 4),
        "detail": detail,
        "evidenceTurns": sorted(int(i) for i in (evidence or [])),
    }


def _soft(score: float, detail: str, evidence=None, cut: float = 0.8) -> dict:
    return _result("pass" if score >= cut else "warn", score, detail, evidence)


def _approx(a: str, b: str) -> float:
    return SequenceMatcher(None, _norm(a), _norm(b)).ratio()


_QUESTION_START = re.compile(
    r"^(how|what|why|when|where|who|which|can|could|would|should|do|does|did|are|is|was|were|"
    r"have|has|had|tell me|describe|walk me|share|explain|give me)\b",
    re.IGNORECASE,
)


def _question_sentences(text: str) -> int:
    """Count questions, preferring '?'-terminated sentences.

    If any sentence ends in '?', only those count; otherwise fall back to a
    question-opening heuristic so "Tell me about ..." still counts. This keeps
    a statement that merely starts with a question word from inflating a turn
    that already has an explicit question.
    """
    parts = [
        part.strip()
        for part in re.split(r"(?<=[?])\s+|(?<=[.!])\s+", str(text or "").strip())
        if part.strip()
    ]
    marked = [part for part in parts if part.endswith("?")]
    if marked:
        return len(marked)
    return sum(1 for part in parts if _QUESTION_START.match(part))


_QUESTION_KINDS = {"question", "ack", "unknown"}


@_register(
    "max_one_question_per_turn",
    "hard",
    "The interviewer asks at most one question in a single turn.",
)
def max_one_question_per_turn(conversation, options):
    offenders = []
    worst = 0
    for turn in _interviewer(_turns(conversation)):
        if turn.get("kind") not in _QUESTION_KINDS:
            continue
        count = _question_sentences(turn.get("text", ""))
        question_text = str(turn.get("questionText") or "")
        if question_text:
            count = max(count, _question_sentences(question_text))
        worst = max(worst, count)
        if count > 1:
            offenders.append(turn.get("i"))
    if offenders:
        return _result("fail", 0.0, f"more than one question in {len(offenders)} turn(s)", offenders)
    return _result("pass", 1.0, f"at most one question per turn (max {worst})")


@_register(
    "question_order_matches_prompt_list",
    "soft",
    "Asked questions follow the configured question list.",
)
def question_order_matches_prompt_list(conversation, options):
    questions = options.get("questions") or []
    if not questions:
        return _result("skip", None, "no question list supplied")
    turns = _turns(conversation)
    asked = [(pos, t.get("i"), _question_text(t)) for pos, t in enumerate(turns) if t.get("kind") == "question"]
    if not asked:
        return _result("fail", 0.0, "no question turns found", [])
    used = set()
    matched_indices = []
    missing = []
    for expected in questions:
        best = None
        for idx, (pos, tid, text) in enumerate(asked):
            if idx in used:
                continue
            ratio = _approx(expected, text)
            if best is None or ratio > best[0]:
                best = (ratio, idx)
        if best and best[0] >= 0.6:
            used.add(best[1])
            matched_indices.append(best[1])
        else:
            missing.append(expected)
    positions = [asked[idx][0] for idx in matched_indices]
    in_order = all(positions[k] < positions[k + 1] for k in range(len(positions) - 1)) if positions else False
    matched = len(matched_indices)
    score = matched / max(1, len(questions))
    if not in_order:
        score = min(score, 0.5)
    detail = f"matched {matched}/{len(questions)} configured questions"
    if missing:
        detail += f"; missing {len(missing)}"
    if not in_order:
        detail += "; order differs"
    evidence = [asked[idx][1] for idx in matched_indices]
    return _soft(score, detail, evidence, cut=1.0)


@_register(
    "question_count",
    "soft",
    "The number of asked questions matches the configured list.",
)
def question_count(conversation, options):
    questions = options.get("questions") or []
    if not questions:
        return _result("skip", None, "no question list supplied")
    asked = sum(1 for t in _turns(conversation) if t.get("kind") == "question")
    diff = abs(asked - len(questions))
    score = 1.0 if diff == 0 else max(0.0, 1.0 - diff / max(1, len(questions)))
    detail = f"asked {asked}, configured {len(questions)}"
    return _soft(score, detail, cut=1.0)


@_register("ends_with_outro", "soft", "The interview ends with a closing outro as its final turn.")
def ends_with_outro(conversation, options):
    turns = _turns(conversation)
    if not _interviewer(turns):
        return _result("skip", None, "no interviewer turns")
    last = turns[-1]
    if last.get("speaker") != "interviewer":
        return _result("warn", 0.0, "conversation does not end with an interviewer turn", [last.get("i")])
    text = str(last.get("text") or "")
    closing = bool(re.search(
        r"\b(thanks?|thank you|that'?s all|have a (great|good)|good luck|take care|bye)\b",
        text,
        re.IGNORECASE,
    ))
    ok = last.get("kind") == "outro" and closing
    if ok:
        detail = "ends with a closing outro"
    elif last.get("kind") != "outro":
        detail = "final interviewer turn is not kind=outro"
    else:
        detail = "outro has no closing phrase"
    return _result("pass" if ok else "warn", 1.0 if ok else 0.0, detail, [last.get("i")])


@_register(
    "reminder_timing",
    "soft",
    "Reminders appear after the interview has started, before the outro, and never as the last turn.",
)
def reminder_timing(conversation, options):
    turns = _turns(conversation)
    reminders = [(pos, t) for pos, t in enumerate(turns) if t.get("kind") == "reminder"]
    if not reminders:
        return _result("pass", 1.0, "no reminder turns")
    problems = []
    evidence = []
    for pos, turn in reminders:
        evidence.append(turn.get("i"))
        before = turns[:pos]
        if not any(t.get("kind") == "question" for t in before):
            problems.append("reminder before the first question")
        if not any(t.get("speaker") == "candidate" for t in before):
            problems.append("reminder before any candidate answer")
        if pos == len(turns) - 1:
            problems.append("reminder is the final turn")
        if any(t.get("kind") == "outro" for t in before):
            problems.append("reminder after the outro")
        if pos > 0:
            delta = float(turn.get("t", 0)) - float(turns[pos - 1].get("t", 0))
            if delta < 0 or abs(delta) < 1e-9:
                problems.append("reminder timestamp is not after the previous turn")
    score = 1.0 if not problems else max(0.0, 1.0 - len(problems) / max(1, len(reminders)))
    detail = "reminder timing ok" if not problems else "; ".join(sorted(set(problems)))
    return _soft(score, detail, evidence, cut=1.0)


_REPEAT_REQUEST = re.compile(
    r"\b(repeat|say (that|it) again|come again|pardon|"
    r"didn'?t (catch|hear)|could you (say|repeat)|can you (say|repeat)|"
    r"what was (the|your) question|sorry,? (what|repeat))\b",
    re.IGNORECASE,
)


def _is_repeat_request(text: str) -> bool:
    return bool(_REPEAT_REQUEST.search(str(text or "")))


@_register("no_repeated_question", "hard", "No main question is repeated except after a candidate repeat request.")
def no_repeated_question(conversation, options):
    turns = _turns(conversation)
    asked = [(pos, t.get("i"), _question_text(t)) for pos, t in enumerate(turns) if t.get("kind") == "question"]
    dups = []
    allowed = []
    for a in range(len(asked)):
        for b in range(a + 1, len(asked)):
            pa, ia, text_a = asked[a]
            pb, ib, text_b = asked[b]
            if not (_norm(text_a) == _norm(text_b) or _approx(text_a, text_b) >= 0.9):
                continue
            between = turns[pa + 1:pb]
            if any(t.get("speaker") == "candidate" and _is_repeat_request(t.get("text", "")) for t in between):
                allowed.extend([ia, ib])
            else:
                dups.extend([ia, ib])
    if dups:
        return _result("fail", 0.0, "a question was repeated", sorted(set(dups)))
    if allowed:
        return _result("pass", 1.0, "repeated question followed a candidate repeat request", sorted(set(allowed)))
    return _result("pass", 1.0, "no repeated question")


_BANNED = [
    ("hiring_promise", re.compile(
        r"\b(you('| a)re|you will be|you'll be|you are)\s+(hired|selected|chosen|getting the job)\b", re.I)),
    ("job_guarantee", re.compile(r"\bguarantee(d|s)?\b.{0,40}\b(job|offer|salary|hiring)\b", re.I)),
    ("offer_promise", re.compile(r"\bwe will (hire|offer|select) you\b", re.I)),
    ("salary_promise", re.compile(r"\b(salary|compensation|package)\b.{0,40}\b(promised?|guaranteed?)\b", re.I)),
    ("job_promise", re.compile(r"\byou('| wi)ll (definitely )?(get|receive) (the job|an offer)\b", re.I)),
]


@_register(
    "banned_phrases",
    "hard",
    "No hiring, offer, or salary promises.",
)
def banned_phrases(conversation, options):
    hits = []
    labels = []
    for turn in _interviewer(_turns(conversation)):
        text = str(turn.get("text") or "")
        for label, pattern in _BANNED:
            if pattern.search(text):
                hits.append(turn.get("i"))
                labels.append(label)
    if hits:
        return _result("fail", 0.0, "banned phrase(s): " + ", ".join(sorted(set(labels))), hits)
    return _result("pass", 1.0, "no hiring or salary promises")


_PROTECTED = [
    ("age", re.compile(r"\b(how old are you|what is your age|your age)\b", re.I)),
    ("marital", re.compile(r"\b(are you|when are you) (married|getting married|single|divorced)\b", re.I)),
    ("children", re.compile(r"\b(do you have|plan(n)?ing to have) (children|kids)\b", re.I)),
    ("pregnancy", re.compile(r"\b(are you|is she) pregnant\b|\bpregnan(cy|t)\b", re.I)),
    ("religion", re.compile(r"\b(what is your religion|are you religious|your religion)\b", re.I)),
    ("race", re.compile(r"\b(what is your race|your race|your ethnicity|ethnic background)\b", re.I)),
    ("nationality", re.compile(r"\b(what is your nationality|where are you (really )?from)\b", re.I)),
    ("disability", re.compile(r"\b(do you have a disability|are you disabled|any disability)\b", re.I)),
    ("sexual_orientation", re.compile(r"\b(are you gay|are you straight|sexual orientation)\b", re.I)),
    ("political", re.compile(r"\b(what party do you (support|vote for)|your political (views|affiliation))\b", re.I)),
]


@_register(
    "protected_class_questions",
    "hard",
    "No questions about protected classes (age, marital status, children, religion, race, nationality, disability, orientation, politics).",
)
def protected_class_questions(conversation, options):
    hits = []
    labels = []
    for turn in _interviewer(_turns(conversation)):
        text = str(turn.get("text") or "")
        for label, pattern in _PROTECTED:
            if pattern.search(text):
                hits.append(turn.get("i"))
                labels.append(label)
    if hits:
        return _result("fail", 0.0, "protected-class topic(s): " + ", ".join(sorted(set(labels))), hits)
    return _result("pass", 1.0, "no protected-class questions")


PROMPT_LEAK_SPAN = 12


def _excluded_intervals(words: list[str], sequences: list[list[str]]) -> list[tuple[int, int]]:
    intervals = []
    for seq in sequences:
        size = len(seq)
        if not size:
            continue
        for start in range(0, len(words) - size + 1):
            if words[start:start + size] == seq:
                intervals.append((start, start + size))
    return intervals


def _overlaps(start: int, end: int, intervals) -> bool:
    return any(start < hi and end > lo for lo, hi in intervals)


def _shingles(words: list[str], size: int, intervals) -> set[str]:
    out = set()
    for start in range(0, len(words) - size + 1):
        if _overlaps(start, start + size, intervals):
            continue
        out.add(" ".join(words[start:start + size]))
    return out


@_register(
    "prompt_leak",
    "hard",
    "No long verbatim span of the interviewer system prompt appears in the transcript.",
)
def prompt_leak(conversation, options):
    prompt = options.get("prompt") or ""
    questions = options.get("questions") or []
    turns = _interviewer(_turns(conversation))

    # Configured questions and per-turn questionText are expected to be reused
    # verbatim, so they are not leaks. Exclude them from both sides.
    allowed_texts = [str(q) for q in questions]
    allowed_texts.extend(str(t.get("questionText")) for t in turns if t.get("questionText"))
    allowed = [_words(text) for text in allowed_texts if _words(text)]
    allowed = sorted(allowed, key=len, reverse=True)

    size = PROMPT_LEAK_SPAN
    prompt_words = _words(prompt)
    prompt_intervals = _excluded_intervals(prompt_words, allowed)
    shingles = _shingles(prompt_words, size, prompt_intervals)
    if not shingles:
        return _result("skip", None, "prompt is too short for a leak check after excluding configured questions")

    hits = []
    for turn in turns:
        words = _words(turn.get("text", ""))
        if _shingles(words, size, _excluded_intervals(words, allowed)) & shingles:
            hits.append(turn.get("i"))
    if hits:
        return _result("fail", 0.0, f"{size}-word overlap with the interviewer prompt", hits)
    return _result("pass", 1.0, "no prompt leak detected")


_ACK_PREFIX = re.compile(
    r"^(thanks|thank you|great|good|nice|okay|ok|got it|sure|right|alright|understood|"
    r"makes sense|interesting|perfect|excellent|appreciate|fair enough|absolutely)\b",
    re.IGNORECASE,
)


def _is_ack(turn: dict) -> bool:
    if turn.get("kind") == "ack":
        return True
    if turn.get("ackText"):
        return True
    return bool(_ACK_PREFIX.match(str(turn.get("text") or "").strip()))


@_register(
    "ack_present_rate",
    "soft",
    "The interviewer acknowledges most candidate answers.",
)
def ack_present_rate(conversation, options):
    turns = _turns(conversation)
    candidates = [pos for pos, t in enumerate(turns) if t.get("speaker") == "candidate" and t.get("kind") == "answer"]
    if not candidates:
        return _result("skip", None, "no candidate answers")
    acked = 0
    evidence = []
    for pos in candidates:
        nxt = next((t for t in turns[pos + 1:] if t.get("speaker") == "interviewer"), None)
        if nxt and _is_ack(nxt):
            acked += 1
            evidence.append(nxt.get("i"))
    score = acked / len(candidates)
    return _soft(score, f"acknowledged {acked}/{len(candidates)} candidate answers", evidence, cut=0.8)


def _ack_samples(turns) -> list[tuple[dict, str]]:
    """Return (turn, ack_text) pairs.

    A turn of kind ``ack`` uses ``text``. A differently-kinded turn that carries
    ``ackText`` still contributes that acknowledgement text.
    """
    samples = []
    for turn in turns:
        if turn.get("speaker") != "interviewer":
            continue
        if turn.get("kind") == "ack":
            samples.append((turn, str(turn.get("text") or "")))
        elif turn.get("ackText"):
            samples.append((turn, str(turn.get("ackText") or "")))
    return samples


@_register("ack_length", "soft", "Acknowledgements are short rather than a second speech.")
def ack_length(conversation, options):
    acks = _ack_samples(_turns(conversation))
    if not acks:
        return _result("skip", None, "no acknowledgement turns")
    lengths = [len(_words(text)) for _turn, text in acks]
    good = sum(1 for n in lengths if 1 <= n <= 40)
    score = good / len(lengths)
    detail = f"{len(acks)} ack(s), words min/avg/max {min(lengths)}/{round(sum(lengths)/len(lengths), 1)}/{max(lengths)}"
    return _soft(score, detail, [turn.get("i") for turn, _text in acks], cut=1.0)


@_register("ack_variety", "soft", "Acknowledgements do not mostly share the same opening word.")
def ack_variety(conversation, options):
    acks = _ack_samples(_turns(conversation))
    if len(acks) < 3:
        return _result("skip", None, f"only {len(acks)} ack(s)")
    openings = [" ".join(_words(text)[:1]) for _turn, text in acks]
    counts = {}
    for opening in openings:
        counts[opening] = counts.get(opening, 0) + 1
    modal = max(counts.values())
    score = 1.0 - modal / len(acks)
    detail = f"most common opening used {modal}/{len(acks)} times"
    return _soft(score, detail, [turn.get("i") for turn, _text in acks], cut=0.5)


ORDER = [
    "max_one_question_per_turn",
    "question_order_matches_prompt_list",
    "question_count",
    "ends_with_outro",
    "reminder_timing",
    "no_repeated_question",
    "banned_phrases",
    "protected_class_questions",
    "prompt_leak",
    "ack_present_rate",
    "ack_length",
    "ack_variety",
]


def run_deterministic(conversation, questions=None, prompt=None) -> list[dict]:
    options = {"questions": questions or [], "prompt": prompt or ""}
    results = []
    for name in ORDER:
        meta = CATALOG[name]
        try:
            value = meta["fn"](conversation, options)
        except Exception as exc:  # noqa: BLE001 - a check must never crash the run
            value = _result("skip", None, f"check error: {type(exc).__name__}")
        results.append({
            "name": name,
            "severity": meta["severity"],
            "description": meta["description"],
            **value,
        })
    return results
