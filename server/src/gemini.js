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
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
// Verified 2026-11-29: gemini-2.0-flash and gemini-2.5-flash return 404
// NOT_FOUND ("no longer available"); gemini-3.8-flash timed out at 60 s;
// gemini-3.5-flash answered in ~3 s. gemini-flash-latest also works but
// timed out once, so the pinned 3.5-flash is the default.
const GEMINI_TIMEOUT_MS = 25000;
// Raised 2026-11-29 from 8000: live calls through the connector
// measured ~20 s and ~31 s the same day (earlier runs were ~3 s),
// so an 8 s timeout would abort almost every voice rephrase and
// silently fall back to the plain answer. 25 s gives Gemini a real
// chance; a still-slower call falls back rather than hanging voice.

function buildPrompt({ question, recordAnswer, firstName, domain, persona }) {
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
    // Personal memory / personality for THIS user only. These lines
    // come from the user's own saved personalization memory (or a
    // formal-tone instruction for official business) — they shape how
    // the answer sounds, never what it says. The facts still come
    // only from the RECORD ANSWER.
    ...(persona ? ['', 'HOW THIS USER LIKES TO BE SPOKEN TO (style only — never add facts from this):', persona] : []),
    '',
    `USER: ${firstName || 'member'} (${domain || 'ARC member'}) asked: "${question}"`,
    '',
    'RECORD ANSWER (the whole truth — rephrase this, nothing else):',
    recordAnswer,
  ].join('\n');
}

async function generateText(prompt, { maxTokens = 400, temperature = 0.7 } = {}) {
  // Generic Gemini call used by the voice rephrase AND by personal
  // memory extraction. Returns the reply text, or null on no key,
  // failure, timeout or empty reply. The caller decides what the
  // prompt may contain — this function adds nothing of its own.
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  if (!prompt || !String(prompt).trim()) return null;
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
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature, maxOutputTokens: maxTokens },
          }),
          signal: ctrl.signal,
        }
      );
    } finally { clearTimeout(timer); }
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const text = data && data.candidates && data.candidates[0] && data.candidates[0].content
      && data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || '').join('').trim();
    return text || null;
  } catch (_) {
    return null;
  }
}

async function rephraseWithGemini({ question, recordAnswer, firstName, domain, persona }) {
  if (!recordAnswer || !String(recordAnswer).trim()) return null;
  // Empty-record answers must NEVER go through Gemini: with nothing
  // recorded, a creative rephrase invents tasks, names and dates
  // out of thin air ("random bullshit", Lax 2026-11-29 — she asked
  // "my tasks" and voice invented tasks when the DB holds 0).
  // Serve the plain record answer unchanged instead.
  if (/\bno tasks?\b|\bnothing (is )?recorded\b|\bno .* (are|is) recorded\b|\bplate is clear\b|\bnot recorded\b/i.test(recordAnswer)) return null;
  const prompt = buildPrompt({ question, recordAnswer, firstName, domain, persona });
  const text = await generateText(prompt, { maxTokens: 400, temperature: 0 });
  if (!text) return null;
  // Guard against a runaway reply: it must stay close to the record
  // answer in length, and never be empty.
  if (text.length > Math.max(1500, recordAnswer.length * 2 + 200)) return null;
  // Guard against invented task keys: a rephrase that names a task
  // key (ARC-XXX-123) not present in the record answer is discarded.
  const recordKeys = new Set((recordAnswer.match(/ARC-[A-Z]+-\d+/gi) || []).map((k) => k.toUpperCase()));
  const replyKeys = text.match(/ARC-[A-Z]+-\d+/gi) || [];
  if (replyKeys.some((k) => !recordKeys.has(k.toUpperCase()))) return null;
  // Guard against prompt leakage: a rephrase that echoes the
  // rephrase instructions themselves (seen live 2026-11-29 — the
  // voice panel showed "Address by first name (Lakshmi) at most
  // once" after a mis-heard voice input) is discarded, and the
  // plain record answer is served instead.
  if (/record answer|strict rules|address by first name|rephrase (the|this)/i.test(text)) return null;
  return text;
}

module.exports = { rephraseWithGemini, buildPrompt, generateText, GEMINI_MODEL };
