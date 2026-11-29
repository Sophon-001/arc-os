// Gemini conversational layer for VOICE JARVIS only.
//
// The intelligence stays in server/src/jarvis.js: every answer is
// computed from the actual club records there, and Gemini never sees
// anything except the finished record answer. This module only
// rephrases that answer into natural, warm, playful spoken JARVIS
// English — it must not add, change, or drop a single fact.
//
// Setup: set GEMINI_API_KEY (Google AI Studio key — free tier) in
// the host's environment variables. With no key, or if the call
// fails or times out, this returns null and /api/ask serves the
// record answer unchanged — voice JARVIS works either way, it just
// sounds plainer without Gemini.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
const GEMINI_TIMEOUT_MS = 8000;

function buildPrompt({ question, recordAnswer, firstName, domain }) {
  return [
    'You are JARVIS, the voice assistant of the ARC Robotics Club. Rephrase the RECORD ANSWER below into natural spoken English for the user.',
    '',
    'STRICT RULES — break none of them:',
    '1. Every fact, number, name, task key, date and status in the RECORD ANSWER must appear unchanged in your reply. Do not add any fact, number, name or date that is not in it. Do not summarise away the list of tasks, requests or members.',
    '2. Do not invent anything about the user, the club, or the records. If the RECORD ANSWER says nothing is recorded, say so warmly — never fill the gap with a guess.',
    '3. Never joke about missed deadlines, overdue work, or faculty feedback. Playful means encouraging: a light tease about a clear plate or a finished task is fine; mocking is not.',
    '4. Keep it short: 2–4 sentences, speakable in one breath each. Address the user by first name once at most.',
    '5. Reply with the rephrased answer ONLY — no preamble, no markdown, no quotes around it.',
    '',
    `USER: ${firstName || 'member'} (${domain || 'ARC member'}) asked: "${question}"`,
    '',
    'RECORD ANSWER (the whole truth — rephrase this, nothing else):',
    recordAnswer,
  ].join('\n');
}

async function rephraseWithGemini({ question, recordAnswer, firstName, domain }) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  if (!recordAnswer || !String(recordAnswer).trim()) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), GEMINI_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: buildPrompt({ question, recordAnswer, firstName, domain }) }] }],
            generationConfig: { temperature: 0.7, maxOutputTokens: 400 },
          }),
          signal: ctrl.signal,
        }
      );
    } finally { clearTimeout(timer); }
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const text = data && data.candidates && data.candidates[0] && data.candidates[0].content
      && data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || '').join('').trim();
    if (!text) return null;
    // Guard against a runaway reply: it must stay close to the record
    // answer in length, and never be empty.
    if (text.length > Math.max(1500, recordAnswer.length * 2 + 200)) return null;
    return text;
  } catch (_) {
    return null;
  }
}

module.exports = { rephraseWithGemini, buildPrompt, GEMINI_MODEL };
