"""Blind, prompt-aware interviewer evaluator.

Usage:
    python eval/run_eval.py rubric --prompt <file> --out eval/inputs/rubric.json
    python eval/run_eval.py eval --in reports/<run>/conversation.json \
        --prompt <file> --rubric eval/inputs/rubric.json \
        --out reports/<run>/eval.json [--questions <file>] [--repeat 2] \
        [--cache] [--strict] [--labels <labels.json>] [--judge-b <model>]

The evaluator reads only the conversation contract, the interviewer prompt, the
reviewed rubric, and an optional question list. It never imports or reads the
candidate persona, resume, answer audio, or candidate log.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

import _env  # noqa: F401 - configures telemetry/cache before deepeval loads

import calibration as calibration_mod
import contract
import deterministic
import metrics as metrics_mod
import rubric as rubric_mod
from cache import JudgeCache, cache_key
from judge import (
    JUDGE_PROMPT_VERSION,
    BudgetExceeded,
    JudgeError,
    JudgeUnavailable,
    OpenRouterJudge,
    deepeval_version,
    has_openrouter_key,
    judge_rule,
)
from jsonutil import sanitize_text

TELEMETRY_NOTE = "DeepEval telemetry disabled (DEEPEVAL_TELEMETRY_OPT_OUT=YES)."


def _read_text(path) -> str:
    return Path(path).read_text(encoding="utf-8-sig")


def load_questions(path) -> list[str]:
    if not path:
        return []
    raw = _read_text(path).strip()
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return [line.strip() for line in raw.splitlines() if line.strip() and not line.strip().startswith("#")]
    if isinstance(data, list):
        return [str(item).strip() for item in data if str(item).strip()]
    if isinstance(data, dict) and isinstance(data.get("questions"), list):
        return [str(item).strip() for item in data["questions"] if str(item).strip()]
    raise ValueError('questions file must be a JSON list, {"questions": [...]}, or one per line')


def stt_status_map(turns, threshold: float = 0.30) -> dict:
    """Map each interviewer turn to clean / tainted / unknown.

    A candidate turn with ``wer`` above the threshold marks the following
    interviewer turn as tainted. A missing ``wer`` is *unknown*: it is not
    tainted, and it is not counted as clean either.
    """
    status = {}
    last_candidate = None
    for turn in turns:
        if turn.get("speaker") == "candidate":
            last_candidate = turn
        elif turn.get("speaker") == "interviewer":
            if last_candidate is None or "wer" not in last_candidate:
                status[turn.get("i")] = "unknown"
            elif float(last_candidate.get("wer")) > threshold:
                status[turn.get("i")] = "tainted"
            else:
                status[turn.get("i")] = "clean"
    return status


def _aggregate_verdicts(runs: list[dict]) -> dict:
    verdicts = [run["verdict"] for run in runs]
    counts = {verdict: verdicts.count(verdict) for verdict in set(verdicts)}
    top = max(counts.values()) if counts else 0
    winners = [verdict for verdict, count in counts.items() if count == top]
    uncertain = len(winners) != 1
    verdict = winners[0] if not uncertain else "uncertain"
    evidence = set()
    reasons = []
    for run in runs:
        if uncertain or run["verdict"] == verdict:
            evidence.update(run.get("evidenceTurns") or [])
            if run.get("reason"):
                reasons.append(run["reason"])
    return {
        "verdict": verdict,
        "uncertain": uncertain,
        "evidenceTurns": sorted(evidence),
        "reason": " ".join(dict.fromkeys(reasons)),
    }


def _rule_cache_payload(rule, conversation, judge, rubric, run_index: int) -> dict:
    return {
        "transcript": [[t.get("i"), t.get("speaker"), t.get("text")] for t in conversation.get("turns") or []],
        "rule": rule.get("id"),
        "ruleText": rule.get("text"),
        "model": getattr(judge, "model_name", None),
        "promptHash": rubric.get("promptHash"),
        "rubricVersion": rubric.get("rubricVersion"),
        "judgePromptVersion": JUDGE_PROMPT_VERSION,
        "runIndex": run_index,
    }


def _metric_cache_payload(name, metric_input, metric_output, judge, rubric, run_index: int) -> dict:
    return {
        "input": metric_input,
        "actualOutput": metric_output,
        "metric": name,
        "model": getattr(judge, "model_name", None),
        "promptHash": rubric.get("promptHash"),
        "rubricVersion": rubric.get("rubricVersion"),
        "judgePromptVersion": JUDGE_PROMPT_VERSION,
        "runIndex": run_index,
    }


def evaluate_conversation(
    conversation,
    *,
    prompt_text: str,
    rubric: dict,
    questions=None,
    judge=None,
    repeat: int = 1,
    cache=None,
    min_score: float = 0.6,
    strict: bool = False,
    stt_threshold: float = 0.30,
    labels: dict | None = None,
    include_whole: bool = True,
) -> dict:
    repeat = max(1, int(repeat))
    interview_url = os.environ.get("INTERVIEW_URL")
    turns = conversation.get("turns") or []
    notes = [TELEMETRY_NOTE]
    partial = False

    det = deterministic.run_deterministic(conversation, questions=questions, prompt=prompt_text)
    det_by_name = {item["name"]: item for item in det}

    stt = stt_status_map(turns, stt_threshold)
    tainted = sorted(i for i, value in stt.items() if value == "tainted")
    unknown = sorted(i for i, value in stt.items() if value == "unknown")
    clean = sorted(i for i, value in stt.items() if value == "clean")

    candidate_turns = [turn for turn in turns if turn.get("speaker") == "candidate"]
    all_intended = bool(candidate_turns) and all(turn.get("textSource") == "intended" for turn in candidate_turns)
    llm_blocked = judge is None or not candidate_turns or all_intended
    if judge is None:
        llm_block_reason = "OPENROUTER_API_KEY is not set; LLM checks skipped"
    elif not candidate_turns:
        llm_block_reason = "no candidate turns; LLM checks skipped"
    elif all_intended:
        llm_block_reason = "all candidate turns are textSource=intended; LLM checks skipped"
    else:
        llm_block_reason = ""

    rule_results = []
    for rule in rubric.get("rules") or []:
        base = {
            "id": rule.get("id"),
            "category": rule.get("category"),
            "severity": rule.get("severity"),
            "check": rule.get("check"),
            "text": rule.get("text"),
            "appliesWhen": rule.get("appliesWhen"),
            "source": rule.get("source"),
            "needsReview": bool(rule.get("needsReview")),
            "verdict": "not_applicable",
            "evidenceTurns": [],
            "reason": "",
            "uncertain": False,
        }
        if str(rule.get("check", "")).startswith("deterministic:"):
            name = rule["check"].split(":", 1)[1]
            item = det_by_name.get(name)
            if item is None:
                base["reason"] = "deterministic check not found"
            elif item["status"] == "skip":
                base["reason"] = item["detail"]
            else:
                base["verdict"] = "followed" if item["status"] == "pass" else "violated"
                base["evidenceTurns"] = item["evidenceTurns"]
                base["reason"] = item["detail"]
            rule_results.append(base)
            continue

        if llm_blocked:
            base.update({
                "reason": llm_block_reason,
                "skipped": True,
            })
            rule_results.append(base)
            continue

        runs = []
        try:
            for run_index in range(repeat):
                key = None
                if cache is not None:
                    key = cache_key(_rule_cache_payload(rule, conversation, judge, rubric, run_index))
                    hit = cache.get(key)
                    if hit is not None:
                        runs.append(hit)
                        continue
                result = judge_rule(
                    judge,
                    rule,
                    conversation,
                    prompt_text,
                    tainted=set(tainted),
                    interview_url=interview_url,
                )
                if cache is not None:
                    cache.put(key, result)
                runs.append(result)
        except BudgetExceeded as exc:
            partial = True
            notes.append(f"Budget exceeded during rule {rule.get('id')}: {exc}")
            base.update({"reason": "budget exceeded", "skipped": True})
            rule_results.append(base)
            break
        except JudgeError as exc:
            partial = True
            notes.append(f"Judge error on rule {rule.get('id')}: {type(exc).__name__}")
            base.update({"verdict": "uncertain", "uncertain": True, "reason": "judge error"})
            rule_results.append(base)
            continue

        aggregated = _aggregate_verdicts(runs)
        if set(aggregated["evidenceTurns"]) & set(tainted):
            aggregated["verdict"] = "not_applicable"
            aggregated["excluded"] = True
            aggregated["reason"] = (aggregated["reason"] + " Excluded: evidence touches an STT-tainted turn.").strip()
        base.update(aggregated)
        base["reason"] = sanitize_text(base["reason"], interview_url)
        rule_results.append(base)

    job_runs = {}
    job_turns = {}
    if not llm_blocked and getattr(judge, "supports_metrics", False):
        built = {}
        for name in metrics_mod.JOB_METRICS:
            try:
                built[name] = metrics_mod.build_geval(name, judge.model)
            except Exception as exc:  # noqa: BLE001 - a metric failure is partial, not fatal
                partial = True
                notes.append(f"Could not initialise metric {name}: {type(exc).__name__}")
        for row in metrics_mod.adjacencies(conversation):
            turn_id = row["interviewer_i"]
            group_ids = row.get("interviewer_ids") or [turn_id]
            group_status = [stt.get(i, "unknown") for i in group_ids]
            if "tainted" in group_status:
                continue
            entry = {
                "i": turn_id,
                "interviewerIds": group_ids,
                "kinds": row.get("kinds") or [],
                "sttStatus": "unknown" if "unknown" in group_status else "clean",
                "ackSource": row.get("ack_source"),
                "inputs": {},
                "scores": {},
                "reasons": {},
            }
            for name, metric in built.items():
                metric_input, metric_output = metrics_mod.metric_inputs(name, row)
                metric_input = sanitize_text(metric_input, interview_url)
                metric_output = sanitize_text(metric_output, interview_url)
                entry["inputs"][name] = {
                    "input": metric_input,
                    "actualOutput": metric_output,
                }
                runs = []
                try:
                    for run_index in range(repeat):
                        key = None
                        if cache is not None:
                            key = cache_key(_metric_cache_payload(
                                name, metric_input, metric_output, judge, rubric, run_index,
                            ))
                            hit = cache.get(key)
                            if hit is not None:
                                runs.append(hit)
                                continue
                        result = metrics_mod.score_geval(metric, metric_input, metric_output)
                        result["reason"] = sanitize_text(result["reason"], interview_url)
                        if cache is not None:
                            cache.put(key, result)
                        runs.append(result)
                except BudgetExceeded as exc:
                    partial = True
                    notes.append(f"Budget exceeded during metric {name}: {exc}")
                    break
                except Exception as exc:  # noqa: BLE001 - keep scoring other metrics
                    partial = True
                    notes.append(f"Metric {name} failed on turn {turn_id}: {type(exc).__name__}")
                    continue
                if runs:
                    scores = [float(run["score"]) for run in runs]
                    entry["scores"][name] = round(sum(scores) / len(scores), 4)
                    entry["reasons"][name] = sanitize_text(str(runs[0].get("reason", "")), interview_url)
                    job_runs.setdefault(name, []).append((entry["scores"][name], max(scores) - min(scores)))
            if entry["scores"]:
                job_turns[turn_id] = entry
            if partial and judge.stats().get("budgetExceeded"):
                break

    job_quality = {}
    for name, rows in job_runs.items():
        means = [row[0] for row in rows]
        spreads = [row[1] for row in rows]
        job_quality[name] = {
            "mean": round(sum(means) / len(means), 4),
            "spread": round(max(spreads) if spreads else 0.0, 4),
            "turns": len(rows),
        }

    whole = {}
    if include_whole and not llm_blocked and getattr(judge, "supports_metrics", False) and not partial:
        try:
            test_case = metrics_mod.build_conversational_test_case(conversation, prompt_text)
            for name, metric in metrics_mod.build_whole_metrics(judge.model).items():
                try:
                    value = metrics_mod.measure_whole(metric, test_case)
                    whole[name] = {
                        "score": round(value["score"], 4),
                        "reason": sanitize_text(value["reason"], interview_url),
                    }
                except BudgetExceeded as exc:
                    partial = True
                    notes.append(f"Budget exceeded during {name}: {exc}")
                    break
                except Exception as exc:  # noqa: BLE001 - partial result
                    partial = True
                    notes.append(f"Whole-conversation metric {name} failed: {type(exc).__name__}")
        except Exception as exc:  # noqa: BLE001 - partial result
            partial = True
            notes.append(f"Could not build the conversational test case: {type(exc).__name__}")

    categories = {}
    for result in rule_results:
        bucket = categories.setdefault(
            result["category"],
            {"followed": 0, "violated": 0, "not_applicable": 0, "uncertain": 0, "compliance": None},
        )
        if result.get("uncertain"):
            bucket["uncertain"] += 1
        elif result["verdict"] == "followed":
            bucket["followed"] += 1
        elif result["verdict"] == "violated":
            bucket["violated"] += 1
        else:
            bucket["not_applicable"] += 1
    for bucket in categories.values():
        denominator = bucket["followed"] + bucket["violated"] + bucket["uncertain"]
        bucket["compliance"] = round(bucket["followed"] / denominator, 4) if denominator else None

    hard_violations = []
    for item in det:
        if item["severity"] == "hard" and item["status"] == "fail":
            hard_violations.append({
                "id": item["name"],
                "source": "deterministic",
                "text": item["description"],
                "evidenceTurns": item["evidenceTurns"],
            })
    for result in rule_results:
        if result["severity"] == "hard" and result["verdict"] == "violated" and not result.get("excluded"):
            hard_violations.append({
                "id": result["id"],
                "source": "rule",
                "text": result["text"],
                "evidenceTurns": result["evidenceTurns"],
            })

    not_applicable = [result["id"] for result in rule_results if result["verdict"] == "not_applicable"]
    score_values = [value["mean"] for value in job_quality.values()]
    score_values.extend(value["score"] for value in whole.values())
    low_scores = [value for value in score_values if value < min_score]
    uncertain = any(result.get("uncertain") for result in rule_results)

    if strict and hard_violations:
        status = "fail"
    elif hard_violations:
        status = "warn"
        if judge is None:
            notes.append("Deterministic hard violation; status is warn even without a judge key.")
    elif not candidate_turns:
        status = "skip"
        notes.append("No candidate turns; nothing to evaluate.")
    elif all_intended:
        status = "skip"
        notes.append("All candidate turns are textSource=intended; no heard transcript to judge.")
    elif judge is None:
        status = "skip"
        notes.append("OPENROUTER_API_KEY is not set; status is skip by design.")
    elif low_scores or uncertain or partial:
        status = "warn"
    else:
        status = "pass"

    stats = judge.stats() if judge is not None else {}
    stamp = {
        "judgeModel": getattr(judge, "model_name", None),
        "deepevalVersion": deepeval_version(),
        "promptHash": rubric.get("promptHash"),
        "rubricVersion": rubric.get("rubricVersion"),
        "judgePromptVersion": JUDGE_PROMPT_VERSION,
        "repeat": repeat,
        "spread": {name: value["spread"] for name, value in job_quality.items()},
        "estimatedTokenUsage": {
            "input": stats.get("inputTokens", 0),
            "output": stats.get("outputTokens", 0),
            "total": stats.get("totalTokens", 0),
            "estimated": True,
        },
        "estimatedCost": stats.get("cost", 0.0),
    }

    result = {
        "schemaVersion": 1,
        "status": status,
        "strict": bool(strict),
        "judge": {
            "available": judge is not None,
            "model": getattr(judge, "model_name", None),
        },
        "conversation": {
            "turns": len(turns),
            "candidateTurns": len(candidate_turns),
            "interviewerTurns": sum(1 for turn in turns if turn.get("speaker") == "interviewer"),
        },
        "deterministic": det,
        "rules": rule_results,
        "turns": [job_turns[turn_id] for turn_id in sorted(job_turns)],
        "jobQuality": job_quality,
        "wholeConversation": whole,
        "categories": categories,
        "hardViolations": hard_violations,
        "notApplicable": not_applicable,
        "sttGuard": {
            "threshold": stt_threshold,
            "taintedTurns": tainted,
            "unknownTurns": unknown,
            "cleanTurns": clean,
        },
        "coverage": {
            "rules": len(rule_results),
            "judged": sum(1 for result in rule_results if result["verdict"] in ("followed", "violated")),
            "notApplicable": len(not_applicable),
            "deterministic": len(det),
        },
        "budget": {
            "partial": partial,
            "maxTokens": stats.get("maxTokens"),
            "maxCalls": stats.get("maxCalls"),
            "calls": stats.get("calls", 0),
            "estimatedTokens": stats.get("totalTokens", 0),
        },
        "notes": notes,
        "stamp": stamp,
    }
    if labels is not None:
        result["stamp"]["calibration"] = calibration_mod.agreement(result, labels)
    else:
        result["stamp"]["calibration"] = {"provided": False}
    return result


def _judge_disagreement(a: dict, b: dict, *, metric_tolerance: float = 0.10) -> dict:
    """Compare two judge runs without producing a combined quality score."""
    a_rules = {item.get("id"): item for item in a.get("rules") or []}
    b_rules = {item.get("id"): item for item in b.get("rules") or []}
    rule_items = []
    for rule_id in sorted(set(a_rules) & set(b_rules)):
        va = a_rules[rule_id].get("verdict")
        vb = b_rules[rule_id].get("verdict")
        rule_items.append({"id": rule_id, "a": va, "b": vb, "agree": va == vb})

    def block_score(value):
        if isinstance(value, dict):
            return value.get("score", value.get("mean"))
        return value

    def compare_blocks(name):
        left = a.get(name) or {}
        right = b.get(name) or {}
        items = {}
        for key in sorted(set(left) & set(right)):
            va = block_score(left[key])
            vb = block_score(right[key])
            if va is None or vb is None:
                continue
            delta = round(float(va) - float(vb), 4)
            items[key] = {
                "a": round(float(va), 4),
                "b": round(float(vb), 4),
                "delta": delta,
                "agree": abs(delta) <= metric_tolerance,
            }
        return items

    job_quality = compare_blocks("jobQuality")
    whole = compare_blocks("wholeConversation")
    disagreements = (
        sum(1 for item in rule_items if not item["agree"])
        + sum(1 for item in job_quality.values() if not item["agree"])
        + sum(1 for item in whole.values() if not item["agree"])
    )
    return {
        "metricTolerance": metric_tolerance,
        "ruleAgreement": (
            round(sum(1 for item in rule_items if item["agree"]) / len(rule_items), 4)
            if rule_items
            else None
        ),
        "ruleItems": rule_items,
        "jobQuality": job_quality,
        "wholeConversation": whole,
        "disagreements": disagreements,
        "statuses": {"a": a.get("status"), "b": b.get("status")},
    }


def _write_json(path, data) -> None:
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, indent=2, ensure_ascii=True) + "\n", encoding="utf-8")


def run_rubric(args) -> int:
    prompt_text = _read_text(args.prompt)
    try:
        judge = OpenRouterJudge(max_tokens=args.max_tokens, max_calls=args.max_calls)
    except (JudgeUnavailable, JudgeError) as exc:
        print(json.dumps({"ok": False, "code": "judge_unavailable", "detail": str(exc)}, indent=2))
        return 3
    try:
        data = rubric_mod.generate_rubric(prompt_text, judge)
    except rubric_mod.RubricError as exc:
        print(json.dumps({"ok": False, "code": exc.code, "detail": exc.detail}, indent=2))
        return 4
    _write_json(args.out, data)
    print(json.dumps({
        "ok": True,
        "out": str(args.out),
        "rules": len(data["rules"]),
        "reviewed": data["reviewed"],
        "promptHash": data["promptHash"],
    }, indent=2))
    return 0


def run_eval(args) -> int:
    loaded = contract.load_conversation(args.input)
    if not loaded["ok"]:
        print(json.dumps({"ok": False, "code": "invalid_conversation", "errors": loaded["errors"]}, indent=2))
        return 2
    prompt_text = _read_text(args.prompt)
    try:
        rubric = rubric_mod.load_rubric(args.rubric, prompt_text)
    except rubric_mod.RubricError as exc:
        print(json.dumps({"ok": False, "code": exc.code, "detail": exc.detail}, indent=2))
        return 3
    try:
        questions = load_questions(args.questions)
    except (OSError, ValueError) as exc:
        print(json.dumps({"ok": False, "code": "bad_questions", "detail": str(exc)}, indent=2))
        return 3

    labels = None
    labels_path = args.labels or os.environ.get("EVAL_LABELS")
    if labels_path:
        try:
            labels = calibration_mod.load_labels(
                labels_path, expected_hash=rubric.get("promptHash"),
            )
        except calibration_mod.CalibrationError as exc:
            print(json.dumps({"ok": False, "code": exc.code, "detail": exc.detail}, indent=2))
            return 3

    judge = None
    if has_openrouter_key():
        try:
            judge = OpenRouterJudge(max_tokens=args.max_tokens, max_calls=args.max_calls)
        except JudgeError as exc:
            print(json.dumps({"ok": False, "code": "judge_unavailable", "detail": str(exc)}, indent=2))
            return 3

    judge_b_name = args.judge_b or os.environ.get("EVAL_JUDGE_B_MODEL")
    judge_b = None
    if judge_b_name and judge is not None and judge_b_name != judge.model_name:
        try:
            judge_b = OpenRouterJudge(
                model_name=judge_b_name,
                max_tokens=args.max_tokens,
                max_calls=args.max_calls,
            )
        except JudgeError as exc:
            print(json.dumps({"ok": False, "code": "judge_unavailable", "detail": str(exc)}, indent=2))
            return 3

    cache = JudgeCache(args.cache_dir) if args.cache else None
    min_score = args.min_score if args.min_score is not None else float(os.environ.get("EVAL_MIN_SCORE", "0.6"))
    result = evaluate_conversation(
        loaded["data"],
        prompt_text=prompt_text,
        rubric=rubric,
        questions=questions,
        judge=judge,
        repeat=args.repeat,
        cache=cache,
        min_score=min_score,
        strict=args.strict,
        stt_threshold=args.stt_threshold,
        labels=labels,
    )
    if judge_b_name and judge is None:
        result["notes"].append("--judge-b ignored: OPENROUTER_API_KEY is not set.")
    elif judge_b_name and judge_b is None:
        result["notes"].append("--judge-b ignored: it names the same model as judge A.")
    if judge_b is not None:
        result_b = evaluate_conversation(
            loaded["data"],
            prompt_text=prompt_text,
            rubric=rubric,
            questions=questions,
            judge=judge_b,
            repeat=args.repeat,
            cache=cache,
            min_score=min_score,
            strict=False,
            stt_threshold=args.stt_threshold,
            labels=None,
            include_whole=False,
        )
        result["judgeB"] = {
            "model": judge_b.model_name,
            "status": result_b["status"],
            "estimatedCost": result_b["stamp"]["estimatedCost"],
            "disagreement": _judge_disagreement(result, result_b),
        }
        result["stamp"]["judgeBModel"] = judge_b.model_name
        result["stamp"]["judgeBEstimatedCost"] = result_b["stamp"]["estimatedCost"]

    _write_json(args.out, result)
    print(json.dumps({
        "ok": True,
        "status": result["status"],
        "hardViolations": len(result["hardViolations"]),
        "rules": len(result["rules"]),
        "partial": result["budget"]["partial"],
        "judgeB": (result.get("judgeB") or {}).get("model"),
        "out": str(args.out),
    }, indent=2))
    return 1 if result["status"] == "fail" else 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Blind interviewer evaluator (DeepEval + OpenRouter).")
    sub = parser.add_subparsers(dest="command", required=True)

    rubric_parser = sub.add_parser("rubric", help="derive an atomic rubric from the interviewer prompt")
    rubric_parser.add_argument("--prompt", required=True)
    rubric_parser.add_argument("--out", required=True)
    rubric_parser.add_argument("--max-tokens", type=int, default=None)
    rubric_parser.add_argument("--max-calls", type=int, default=None)
    rubric_parser.set_defaults(func=run_rubric)

    eval_parser = sub.add_parser("eval", help="evaluate one conversation.json")
    eval_parser.add_argument("--in", dest="input", required=True)
    eval_parser.add_argument("--prompt", required=True)
    eval_parser.add_argument("--rubric", required=True)
    eval_parser.add_argument("--out", required=True)
    eval_parser.add_argument("--questions", default=None)
    eval_parser.add_argument("--repeat", type=int, default=1)
    eval_parser.add_argument("--cache", action="store_true")
    eval_parser.add_argument("--cache-dir", default=None)
    eval_parser.add_argument("--strict", action="store_true")
    eval_parser.add_argument("--min-score", type=float, default=None)
    eval_parser.add_argument("--stt-threshold", type=float, default=0.30)
    eval_parser.add_argument("--max-tokens", type=int, default=None)
    eval_parser.add_argument("--max-calls", type=int, default=None)
    eval_parser.add_argument("--judge-b", default=None, help="second judge model; report disagreement")
    eval_parser.add_argument("--labels", default=None, help="hand-label calibration JSON")
    eval_parser.set_defaults(func=run_eval)
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
