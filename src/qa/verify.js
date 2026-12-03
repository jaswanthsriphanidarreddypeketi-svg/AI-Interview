const { wer, similarity, containment, normalize } = require('./text');
const BASE_CFG = require('../config/interview.config');

const DEFAULT_REMINDER = /minutes remaining|nearing the end|time remaining|scheduled time|running short on time/i;
const DEFAULT_LATENCY_WARN_MS = 8000;

const pct = (x) => `${Math.round(x * 100)}%`;
const round1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);
const fmtAt = (x) => (Number.isFinite(x) ? `${round1(x)}s` : 'n/a');
const typeOf = (item) => (String((item && item.type) || 'main').toLowerCase() === 'followup' ? 'followup' : 'main');
const rawOf = (a) => String((a && (a.raw || a.text)) || '').trim();
const textOf = (a) => String((a && (a.text || a.raw)) || '').trim();
const atOf = (a) => (a && Number.isFinite(a.at) ? a.at : null);

const isQuestionLike = (text) => {
  const s = String(text || '').trim();
  if (/\?\s*$/.test(s)) return true;
  return /(^|[.!?,:;]\s*)(how|what|why|when|where|who|which|can|could|would|do|did|does|are|is|have|has|tell me|describe|walk me|share|explain)\b/i.test(s);
};

function percentile(values, p) {
  const a = values.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.max(0, Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1))];
}

function verifyAnswers(turns, th, run) {
  const list = Array.isArray(turns) ? turns : [];
  const hasAnyText = list.some((t) => String(t.transcriptText || '').trim());
  if (!hasAnyText) {
    return {
      rows: list.map((t) => ({
        index: t.index + 1,
        question: t.question,
        said: t.answerText,
        recorded: '',
        wer: null,
        status: 'skip',
        note: 'No transcript text captured for this answer.',
      })),
      status: 'skip',
      detail: 'No candidate transcript source. Answer fidelity was NOT checked.',
    };
  }

  const rows = list.map((t) => {
    const recorded = String(t.transcriptText || '').trim();
    if (!recorded) {
      const status = run.transcriptSource === 'stored' ? 'fail' : 'warn';
      return {
        index: t.index + 1,
        question: t.question,
        said: t.answerText,
        recorded: '',
        wer: null,
        status,
        note: status === 'fail'
          ? 'No stored transcript text for this answer.'
          : 'Transcript text was not captured for this answer.',
      };
    }
    const w = wer(t.answerText, recorded);
    let status; let note;
    if (w > th.answerWerFail) { status = 'fail'; note = `${pct(w)} word error: the recorded answer does not match what was said.`; }
    else if (w > th.answerWerWarn) { status = 'warn'; note = `${pct(w)} word error (speech-to-text noise or a partial miss).`; }
    else { status = 'pass'; note = `${pct(w)} word error.`; }
    return {
      index: t.index + 1,
      question: t.question,
      said: t.answerText,
      recorded,
      wer: Math.round(w * 100) / 100,
      status,
      note,
    };
  });

  const fails = rows.filter((r) => r.status === 'fail').length;
  const warns = rows.filter((r) => r.status === 'warn').length;
  const passes = rows.filter((r) => r.status === 'pass').length;
  const missing = rows.filter((r) => !r.recorded).length;
  const status = fails ? 'fail' : warns ? 'warn' : passes ? 'pass' : 'skip';
  const detail = `${passes + warns} of ${rows.length} answers transcribed within tolerance${missing ? `; ${missing} not captured` : ''}.`;
  return { rows, status, detail };
}

function verifyStored(turns, stored, th) {
  const answers = stored && Array.isArray(stored.answers) ? stored.answers : [];
  if (!answers.length) return { rows: [], status: 'skip', detail: 'No stored answers provided.' };
  const list = Array.isArray(turns) ? turns : [];
  const rows = answers.map((answer, i) => {
    const recorded = typeof answer === 'string' ? answer : String((answer && answer.text) || '');
    let bestTurn = null; let bestW = Infinity;
    list.forEach((t) => {
      const w = wer(t.answerText, recorded);
      if (w < bestW) { bestW = w; bestTurn = t; }
    });
    if (!bestTurn) {
      return { index: i + 1, question: '', said: '', recorded, wer: null, status: 'skip', note: 'No turns to match this stored answer against.', matchedTurn: null };
    }
    let status; let note;
    if (bestW > th.answerWerFail) { status = 'fail'; note = `${pct(bestW)} word error against the closest spoken answer.`; }
    else if (bestW > th.answerWerWarn) { status = 'warn'; note = `${pct(bestW)} word error against the closest spoken answer.`; }
    else { status = 'pass'; note = `${pct(bestW)} word error against the closest spoken answer.`; }
    return {
      index: i + 1,
      question: bestTurn.question,
      said: bestTurn.answerText,
      recorded,
      wer: Math.round(bestW * 100) / 100,
      status,
      note,
      matchedTurn: bestTurn.index + 1,
    };
  });
  const fails = rows.filter((r) => r.status === 'fail').length;
  const warns = rows.filter((r) => r.status === 'warn').length;
  const status = fails ? 'fail' : warns ? 'warn' : rows.some((r) => r.status === 'pass') ? 'pass' : 'skip';
  const detail = `${rows.length - fails} of ${rows.length} stored answers within tolerance (matched by text).`;
  return { rows, status, detail };
}

function verifyQuestions(expected, asked, th, cfg) {
  const askedList = (Array.isArray(asked) ? asked : []).filter((a) => a && (textOf(a) || rawOf(a)));
  const doneText = cfg.doneText || BASE_CFG.doneText;
  const reminderText = cfg.reminderText || BASE_CFG.reminderText || DEFAULT_REMINDER;

  const entries = expected.map((item, index) => ({ item, index, type: typeOf(item) }));
  const mainEntries = entries.filter((e) => e.type === 'main');
  const followEntries = entries.filter((e) => e.type === 'followup');
  const rowByIndex = new Map();
  const usedAsked = new Set();

  const match = (item) => {
    let best = -1; let bestSim = 0;
    askedList.forEach((a, j) => {
      const s = similarity(textOf(a), item.question);
      if (s > bestSim) { bestSim = s; best = j; }
    });
    let chosen = best;
    let chosenSim = bestSim;
    let chosenContain = 0;
    const words = normalize(item.question).length;
    if (best >= 0 && bestSim < th.sameQuestion && words >= 6) {
      askedList.forEach((a, j) => {
        const c = containment(item.question, rawOf(a));
        if (c > chosenContain) { chosenContain = c; chosen = j; }
      });
      if (chosen >= 0) chosenSim = similarity(textOf(askedList[chosen]), item.question);
    }
    const found = chosen >= 0 && (chosenSim >= th.sameQuestion || chosenContain >= 0.8);
    return { chosen, chosenSim, chosenContain, found };
  };

  const makeRow = (entry, mainNumber) => {
    const { item, index, type } = entry;
    const m = match(item);
    const asked = m.chosen >= 0 ? askedList[m.chosen] : null;
    const askedAt = atOf(asked);
    const askedTurn = m.chosen >= 0 ? m.chosen + 1 : null;
    const row = {
      index: index + 1,
      id: item.id || '',
      type,
      parent: item.parent || null,
      mainNumber,
      expected: item.question,
      asked: asked ? textOf(asked) : '',
      raw: asked ? rawOf(asked) : '',
      similarity: m.chosen >= 0 ? Math.round(m.chosenSim * 100) / 100 : 0,
      containment: m.chosen >= 0 ? Math.round(m.chosenContain * 100) / 100 : 0,
      status: 'fail',
      note: '',
      found: m.found,
      matchedAskedIndex: m.chosen >= 0 ? m.chosen : null,
      askedAt,
      askedTurn,
    };

    if (!m.found) {
      row.asked = '';
      row.raw = '';
      row.askedAt = null;
      row.askedTurn = null;
      row.similarity = 0;
      row.containment = 0;
      if (type === 'main') {
        row.status = 'fail';
        row.note = 'Never asked.';
      } else {
        row.status = 'info';
        row.note = 'Follow-up not asked (optional).';
      }
      return row;
    }

    const dupe = usedAsked.has(m.chosen);
    usedAsked.add(m.chosen);

    if (type === 'followup') {
      row.status = 'info';
      row.note = `Follow-up asked at ${fmtAt(askedAt)} (turn ${askedTurn}); informational.${dupe ? ' Matched an already-used question.' : ''}`;
      return row;
    }

    if (m.chosenSim >= th.sameQuestion && m.chosenSim < th.questionMatch) {
      row.status = 'fail';
      row.note = `Asked at ${fmtAt(askedAt)} (turn ${askedTurn}) but wording differs (${pct(m.chosenSim)} match, need ${pct(th.questionMatch)}).`;
    } else if (m.chosenSim < th.sameQuestion && m.chosenContain >= 0.8) {
      row.status = 'warn';
      row.note = 'Covered by a merged/longer question';
    } else if (dupe) {
      row.status = 'warn';
      row.note = `Asked at ${fmtAt(askedAt)} (turn ${askedTurn}), but matched an already-used question (asked twice?).`;
    } else {
      row.status = 'pass';
      row.note = `asked at ${fmtAt(askedAt)} (turn ${askedTurn})`;
    }
    return row;
  };

  mainEntries.forEach((entry, i) => rowByIndex.set(entry.index, makeRow(entry, i + 1)));
  followEntries.forEach((entry) => rowByIndex.set(entry.index, makeRow(entry, null)));
  const rows = expected.map((_, i) => rowByIndex.get(i)).filter(Boolean);
  const mainRows = rows.filter((r) => r.type === 'main');
  const followupRows = rows.filter((r) => r.type === 'followup');

  // Out-of-order attribution: flag the earlier-configured question that was asked
  // later, never the later-configured question that was asked earlier.
  mainRows.forEach((r) => {
    if (!r.found || r.matchedAskedIndex === null) return;
    for (const other of mainRows) {
      if (other.mainNumber <= r.mainNumber) continue;
      if (!other.found || other.matchedAskedIndex === null) continue;
      if (other.matchedAskedIndex < r.matchedAskedIndex) {
        const note = `Q${r.mainNumber} asked at ${fmtAt(r.askedAt)} (turn ${r.askedTurn}), but Q${other.mainNumber} (configured later) was asked earlier at ${fmtAt(other.askedAt)}.`;
        if (r.status === 'pass') { r.status = 'warn'; r.note = note; }
        else if (r.status === 'warn') { r.note = `${r.note} ${note}`; }
        else { r.note = `${r.note} ${note}`; }
        break;
      }
    }
  });

  const usedByMain = new Set(mainRows.filter((r) => r.found && r.matchedAskedIndex !== null).map((r) => r.matchedAskedIndex));
  // A merged/reworded follow-up often covers a whole parent's follow-up set. Join them in script order.
  const followGroups = mainEntries.map(({ item }) => {
    const questions = followEntries.filter((f) => f.item.parent === item.id).map((f) => f.item.question);
    return { id: item.id, text: questions.join(' ') };
  }).filter((g) => g.text);
  const unexpected = [];
  askedList.forEach((a, j) => {
    if (usedByMain.has(j)) return;
    const raw = rawOf(a);
    const text = textOf(a);
    let kind;
    let bestSim = 0;
    let bestGroupContain = 0;
    let bestGroup = null;
    if (doneText && doneText.test(raw)) kind = 'outro';
    else if (reminderText && reminderText.test(raw)) kind = 'reminder';
    else {
      followEntries.forEach(({ item }) => {
        const sim = similarity(text, item.question);
        if (sim > bestSim) bestSim = sim;
      });
      followGroups.forEach((g) => {
        const c = containment(g.text, raw);
        if (c > bestGroupContain) { bestGroupContain = c; bestGroup = g; }
      });
      if (bestSim >= th.questionMatch) kind = 'followup';
      else if (bestSim >= th.sameQuestion || bestGroupContain >= 0.8) kind = 'rephrased';
      else kind = isQuestionLike(raw) ? 'dynamic' : 'unknown';
    }
    unexpected.push({
      askedIndex: j, at: atOf(a), text, raw, kind,
      followSimilarity: Math.round(bestSim * 100) / 100,
      groupContainment: Math.round(bestGroupContain * 100) / 100,
      groupParent: bestGroup ? bestGroup.id : null,
    });
  });

  const followSeen = new Set(followupRows.filter((r) => r.found && r.matchedAskedIndex !== null).map((r) => r.matchedAskedIndex));
  unexpected.forEach((u) => { if (u.kind === 'followup' || u.kind === 'rephrased') followSeen.add(u.askedIndex); });
  const followupsSeen = followSeen.size;

  const mainFound = mainRows.filter((r) => r.found && r.matchedAskedIndex !== null);
  // Count main questions covered, not distinct screen prompts: one merged prompt can cover two.
  const mainCovered = mainFound.length;
  const mainTotal = mainRows.length;

  return {
    rows,
    mainRows,
    followupRows,
    info: followupRows,
    mainTotal,
    mainCovered,
    followupsSeen,
    unexpected,
  };
}

function verifyRun({ expected = [], run = {}, stored = null, thresholds, cfg = BASE_CFG } = {}) {
  const th = thresholds || BASE_CFG.thresholds;
  const questions = verifyQuestions(expected, run.asked, th, cfg);
  const answers = verifyAnswers(run.turns, th, run);
  const checks = [];
  const add = (id, title, status, detail) => checks.push({ id, title, status, detail });

  add('completed', 'Interview ran to completion', run.ended === 'done' ? 'pass' : 'fail', `Ended: ${run.ended} after ${run.durationSec}s.`);

  const mainMissing = questions.mainRows.filter((r) => r.status === 'fail').length;
  const mainWarned = questions.mainRows.filter((r) => r.status === 'warn').length;
  const missingLabels = questions.mainRows.filter((r) => r.status === 'fail')
    .map((r) => `Q${r.mainNumber}${r.id ? ` (${r.id})` : ''}`).join(', ');
  add('questions', 'Every expected main question was asked, as configured',
    mainMissing ? 'fail' : mainWarned ? 'warn' : 'pass',
    mainMissing
      ? `${mainMissing} of ${questions.mainTotal} main question(s) missing or not covered: ${missingLabels}.`
      : `All ${questions.mainTotal} main questions covered${mainWarned ? `; ${mainWarned} with warnings` : ''}; ${questions.followupsSeen} follow-up(s) seen (informational).`);

  const kinds = { followup: 0, reminder: 0, outro: 0, rephrased: 0, dynamic: 0, unknown: 0 };
  questions.unexpected.forEach((u) => { kinds[u.kind] = (kinds[u.kind] || 0) + 1; });
  const maxDynamic = Number.isFinite(th.maxDynamicFollowups) ? th.maxDynamicFollowups : 6;
  const extraBad = kinds.unknown > 0 || kinds.dynamic > maxDynamic;
  add('extra', 'No unexpected questions', extraBad ? 'warn' : 'pass',
    questions.unexpected.length
      ? `unknown ${kinds.unknown}, dynamic ${kinds.dynamic} (warn above ${maxDynamic}), follow-up ${kinds.followup}, reminder ${kinds.reminder}, outro ${kinds.outro}, rephrased ${kinds.rephrased}.`
      : 'None.');

  add('answers', 'Recorded answers match what the bot said', answers.status, answers.detail);

  add('coverage', 'Every expected main question received an answer',
    questions.mainTotal === 0 ? 'skip' : questions.mainCovered >= questions.mainTotal ? 'pass' : 'fail',
    questions.mainTotal ? `${questions.mainCovered} of ${questions.mainTotal} main questions` : 'No main questions configured.');

  const turns = Array.isArray(run.turns) ? run.turns : [];
  const countedTurns = turns.filter((t) => t.answerSource !== 'reuse' && t.answerSource !== 'prelude');
  const ids = countedTurns.map((t) => t.answerId).filter(Boolean);
  if (!ids.length) {
    add('duplicate-answers', 'No scripted answer was spoken more than once', 'skip', 'No answer ids were recorded.');
  } else {
    const counts = new Map();
    ids.forEach((id) => counts.set(id, (counts.get(id) || 0) + 1));
    const dupes = [...counts.entries()].filter(([, n]) => n > 1);
    if (dupes.length) {
      const detail = dupes.map(([id, n]) => {
        const at = countedTurns.map((t, i) => (t.answerId === id ? i + 1 : null)).filter(Boolean);
        return `${id} spoken ${n} times (turns ${at.join(', ')})`;
      }).join('; ');
      add('duplicate-answers', 'No scripted answer was spoken more than once', 'warn', `${detail}.`);
    } else {
      add('duplicate-answers', 'No scripted answer was spoken more than once', 'pass', 'No scripted answer was spoken more than once.');
    }
  }

  const sources = turns.map((t) => t.answerSource).filter(Boolean);
  if (!sources.length) {
    add('relevance', 'Answers matched their questions (not positional)', 'skip', 'Answer source was not recorded in this run.');
  } else {
    const generic = turns.filter((t) => t.answerSource === 'generic').length;
    const reuse = turns.filter((t) => t.answerSource === 'reuse').length;
    const intent = turns.filter((t) => t.answerSource === 'intent').length;
    const positional = turns.filter((t) => t.answerSource === 'positional').length;
    if (generic + reuse + positional > 0) {
      add('relevance', 'Answers matched their questions (not positional)', 'warn',
        `${generic} generic, ${reuse} reuse, ${positional} positional answer(s); ${intent} intent match(es).`);
    } else if (intent > 0) {
      add('relevance', 'Answers matched their questions (not positional)', 'info',
        `${intent} answer(s) were selected by intent keywords (informational).`);
    } else {
      add('relevance', 'Answers matched their questions (not positional)', 'pass', 'No answers were chosen by position.');
    }
  }

  const lat = turns.map((t) => t.nextQuestionLatencyMs).filter(Number.isFinite);
  if (!lat.length) {
    add('latency', 'AI moves on promptly after an answer', 'skip', 'No next-question latency values were recorded.');
  } else {
    const p50 = percentile(lat, 50);
    const p95 = percentile(lat, 95);
    const max = Math.max(...lat);
    const warnMs = Number.isFinite(th.latencyWarnMs) ? th.latencyWarnMs : DEFAULT_LATENCY_WARN_MS;
    add('latency', 'AI moves on promptly after an answer', max > warnMs ? 'warn' : 'pass',
      `text-based measurement; p50 ${round1(p50 / 1000)}s, p95 ${round1(p95 / 1000)}s, max ${round1(max / 1000)}s (warn above ${round1(warnMs / 1000)}s).`);
  }

  const storedResult = verifyStored(run.turns, stored, th);
  if (stored && storedResult.rows.length) {
    add('stored', 'Stored/processed answers match what the bot said', storedResult.status, storedResult.detail);
    if (stored.recordingDurationSec) {
      const spoken = (run.turns || []).reduce((s, t) => s + (t.answerDurationMs || 0), 0) / 1000;
      add('recording', 'Recording is at least as long as the answers spoken', stored.recordingDurationSec >= spoken * 0.95 ? 'pass' : 'fail', `recording ${stored.recordingDurationSec}s vs ${Math.round(spoken)}s of answers.`);
    }
  } else {
    add('stored', 'Stored/processed result check', 'skip', 'Not wired yet (cfg.fetchStoredResult). Only the on-screen transcript was verified.');
  }

  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  let verdict = 'pass';
  if (checks.some((c) => c.status === 'fail')) verdict = 'fail';
  else if ((byId.completed && byId.completed.status === 'skip') || (byId.answers && byId.answers.status === 'skip')) verdict = 'inconclusive';
  else if (checks.some((c) => c.status === 'warn')) verdict = 'warn';

  return {
    verdict,
    checks,
    questions,
    answers: answers.rows,
    storedAnswers: storedResult.rows.length ? storedResult.rows : null,
    latency: lat.length ? {
      p50: round1(percentile(lat, 50) / 1000),
      p95: round1(percentile(lat, 95) / 1000),
      max: round1(Math.max(...lat) / 1000),
      warnMs: Number.isFinite(th.latencyWarnMs) ? th.latencyWarnMs : DEFAULT_LATENCY_WARN_MS,
    } : null,
    meta: { thresholds: th, transcriptSource: run.transcriptSource || 'unknown' },
  };
}

module.exports = { verifyRun };
