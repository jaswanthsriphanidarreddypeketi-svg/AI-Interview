// ===================== FILL THIS IN FOR HELLONOVA =====================
// Use `npm run discover` to find the real selectors (open DevTools -> inspect the question / transcript).
module.exports = {
  selectors: {
    question: 'p.w-full.h-full.text-sm',            // latest chat message bubble (readQuestion uses .last())
    transcriptButton: 'button:has(svg.lucide-message-square)', // icon-only; hidden below md
    transcriptLine: 'div:has(> p.text-xs.text-neutral-400):has(> p.text-sm.text-neutral-200)',
    aiNameCaption: 'p.text-lg.text-white.font-semibold', // e.g. "Neha – AI Interviewer"
    done: "text=/that['’]s all I had|thanks so much for your time|thank you for your time|we've covered everything|interview (is )?(complete|completed|submitted|finished)/i",
    submitAnswer: null,                             // only if the app needs a button after speaking
  },

  // The chat bubble is removed from the DOM when Neha finishes speaking, so the locator above can
  // miss the outro. The bot also matches the captured text against this.
  doneText: /that['’]s all I had|thanks so much for your time|thank you for your time|we've covered everything|interview (is )?(complete|completed|submitted|finished)/i,
  // Prompts that are time warnings, not real questions. Used by verification/reporting.
  reminderText: /minutes remaining|nearing the end|time remaining/i,

  // Chat bubbles contain acknowledgements before the question. Keep only the question part.
  cleanQuestion: (t) => {
    const s = String(t || '')
      .replace(/[\u2500-\u259f|]+$/u, '') // typewriter caret glyphs at the end of a bubble
      .replace(/\s+/g, ' ')
      .trim();
    const m = s.match(/(?:^|[.!?,:;]\s*)((?:How are you|Are you still there|Sounds good|Are you ready|Are you able|Can you|Could you|Would you|Were you|Describe|How do you|How did|How would|What is|What are|What was|What were|Have you|Do you|Why do you|Why did|Tell me|Walk me through|I'd like to)[\s\S]*)$/i);
    return (m ? m[1] : s).trim();
  },

  // Audio/speech gates for the AI-finished condition.
  aiEnergyRate: 0.0005,   // inbound audio energy/sec considered "speaking"
  aiSilenceMs: 3000,     // AI must be quiet this long before we accept the turn ended
  aiSpeaking: null,      // real selector for the AI "speaking" indicator; null until found

  timing: {
    interviewMaxMs: 16 * 60 * 1000,   // hard stop; the UI limit is 15:00
    questionTimeoutMs: 180 * 1000,    // how long we wait for the next question after answering
    aiSilenceMs: 3000,                // fallback: AI text must be unchanged this long before we answer
    aiMaxWaitMs: 90 * 1000,           // give up waiting for the AI to finish
    transcriptSettleMs: 2500,         // let the transcript panel finish updating before the final read
  },

  // Matching rules
  thresholds: {
    questionMatch: 0.9,   // on-screen question vs expected question (similarity)
    answerMatch: 0.5,     // minimum score for a scripted/bank answer match
    answerWerWarn: 0.15,  // transcript vs what the bot said (word error rate)
    answerWerFail: 0.30,
    sameQuestion: 0.6,    // below this a question is treated as "not one of ours"
    latencyWarnMs: 8000,  // next-question latency (text-based) above this = warn
    maxDynamicFollowups: 6, // more than this many unscripted follow-ups = extra WARN
  },

  // Optional: read the STORED result after the interview (recruiter page / API / LiveKit-processed data).
  // Return { questions: [text...], answers: [text...], recordingDurationSec?: number } or null.
  fetchStoredResult: null,
};
