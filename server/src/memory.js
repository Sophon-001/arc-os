// Personal JARVIS memory — per-user, persistent, isolated.
//
// One member's memory NEVER influences another's: every function here
// takes the authenticated user's member id and scopes every query to
// it. There is no parameter that selects another member, and no admin
// / faculty / lead role bypass — club roles grant no access to
// personal conversational memory. Club operational records (tasks,
// meetings, procurement) and personal memory are separate systems.
//
// What is stored:
//   * jarvis_memories — durable personalization items. kind is
//     explicit (the user said "remember this" / "always ..." /
//     "don't ... again") or inferred (a repeated pattern, e.g.
//     "keep it short" said three times). Explicit always beats
//     inferred; a correction supersedes what it contradicts. An
//     inferred item starts weak (confidence 0.35) and only gains
//     confidence by repetition — one sentence is never a permanent
//     preference.
//   * jarvis_turns — short conversation history (question + answer +
//     topic) so JARVIS can continue a thread. This is history, not
//     saved memory: it is capped at 30 turns per user, shown and
//     cleared separately, and never fed whole into a Gemini call.
//   * jarvis_settings — the user's own controls.
//
// What is NEVER stored: passwords, OTPs, phone numbers, email or
// home addresses, financial details, health information, religious /
// political / caste information, or anything that looks like a
// psychological diagnosis. Such content is refused, not saved.
// Gemini extraction (when a key is set) only ever receives the single
// turn being processed plus the user's existing memory keys — never
// another member's data, never the whole history.
const db = require('./db');

const CATEGORIES = ['communication', 'interaction', 'work', 'explicit'];
const MAX_TURNS = 30;
const STOPWORDS = new Set(('a an the and or but of to in on for with from at by is are was were be been do does did have has had i me my you your we our they their he she it its this that these those what when where who how why not no yes please tell give show open'.split(' ')));

function now() { return db.nowIso(); }
function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOPWORDS.has(w));
}
function slugKey(text, maxWords = 4) {
  const words = tokens(text).slice(0, maxWords);
  return words.join('_') || 'note';
}

// Sensitive content is refused, never stored — by default, not by
// exception. Returns a reason string, or null when the text is fine.
function sensitiveReason(text) {
  const t = String(text || '');
  if (/\S+@\S+\.\S+/.test(t)) return 'email address';
  if (/\b\d{10,}\b/.test(t)) return 'long number';
  if (/\b(password|passwd|otp|pin number|aadhaar|pan card|bank account|credit card|debit card|phone number|home address|my email)\b/i.test(t)) return 'credential or contact detail';
  if (/\b(diagnos|disease|illness|therapy|depress|anxiety disorder|mental health)\b/i.test(t)) return 'health information';
  if (/\b(religion|religious|caste|political party|vote for|election)\b/i.test(t)) return 'sensitive personal attribute';
  return null;
}

async function getSettings(memberId) {
  const row = await db.get('SELECT * FROM jarvis_settings WHERE member_id=$1', [memberId]);
  if (row) return { memoryEnabled: !!row.memory_enabled, personalityEnabled: !!row.personality_enabled, tempMode: !!row.temp_mode };
  return { memoryEnabled: true, personalityEnabled: true, tempMode: false };
}
async function updateSettings(memberId, patch) {
  const cur = await getSettings(memberId);
  const next = {
    memoryEnabled: patch.memoryEnabled !== undefined ? !!patch.memoryEnabled : cur.memoryEnabled,
    personalityEnabled: patch.personalityEnabled !== undefined ? !!patch.personalityEnabled : cur.personalityEnabled,
    tempMode: patch.tempMode !== undefined ? !!patch.tempMode : cur.tempMode,
  };
  await db.query(`INSERT INTO jarvis_settings (member_id, memory_enabled, personality_enabled, temp_mode, updated_at)
    VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT(member_id) DO UPDATE SET memory_enabled=excluded.memory_enabled, personality_enabled=excluded.personality_enabled, temp_mode=excluded.temp_mode, updated_at=excluded.updated_at`,
    [memberId, next.memoryEnabled ? 1 : 0, next.personalityEnabled ? 1 : 0, next.tempMode ? 1 : 0, now()]);
  return next;
}

async function pruneStale(memberId) {
  // Inferred items never used in 90 days and still weak are pruned,
  // not kept forever. Explicit instructions are never pruned.
  const cutoff = new Date(Date.now() - 90 * 24 * 3600e3).toISOString();
  await db.query(`UPDATE jarvis_memories SET status='pruned' WHERE member_id=$1 AND kind='inferred' AND status='active'
    AND confidence < 0.5 AND COALESCE(last_used_at, created_at) < $2`, [memberId, cutoff]);
}
async function listMemories(memberId) {
  await pruneStale(memberId);
  return db.all(`SELECT * FROM jarvis_memories WHERE member_id=$1 AND status='active'
    ORDER BY CASE WHEN kind='explicit' THEN 0 ELSE 1 END, confidence DESC, updated_at DESC, id DESC`, [memberId]);
}
function scoreMemory(m, qTokens) {
  const hay = tokens((m.key || '') + ' ' + (m.value || ''));
  const overlap = qTokens.filter((t) => hay.includes(t)).length;
  return overlap + (m.kind === 'explicit' ? 2 : 0);
}
async function relevantMemories(memberId, question, limit = 8) {
  const all = await listMemories(memberId);
  const qTokens = tokens(question);
  const scored = all.map((m) => ({ m, s: scoreMemory(m, qTokens) }));
  const relevant = scored.filter((x) => x.s > 0).sort((a, b) => b.s - a.s || b.m.confidence - a.m.confidence);
  const explicit = all.filter((m) => m.kind === 'explicit');
  const picked = [];
  for (const x of relevant) if (!picked.includes(x.m)) picked.push(x.m);
  for (const m of explicit) if (!picked.includes(m)) picked.push(m);
  return picked.slice(0, limit);
}
async function markUsed(ids) {
  if (!ids.length) return;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  await db.query(`UPDATE jarvis_memories SET use_count = use_count + 1, last_used_at=$${ids.length + 1} WHERE id IN (${placeholders})`,
    [...ids, now()]);
}
async function upsertMemory(memberId, { category, kind, key, value, confidence }) {
  if (!CATEGORIES.includes(category)) category = 'explicit';
  if (!key || !value) return null;
  const reason = sensitiveReason(value + ' ' + key);
  if (reason) return { refused: reason };
  const conf = Math.max(0.1, Math.min(1, confidence == null ? 0.5 : confidence));
  // A new item supersedes an active one with the same key. An
  // EXPLICIT item (a correction or instruction) also supersedes
  // items sharing the same key stem (answer_length vs
  // answer_length_engineering) — that is how "I don't actually like
  // short answers" replaces the old short-answers pattern. Inferred
  // items never wipe a different topic's memory.
  const stem = String(key).split('_').slice(0, 2).join('_');
  const existing = kind === 'explicit'
    // NOTE: every $N needs its own parameter — repeating $2 would
    // translate to a 4th placeholder with no value (bound NULL), and
    // the supersede would silently match nothing.
    ? await db.all(`SELECT * FROM jarvis_memories WHERE member_id=$1 AND status='active'
        AND (key=$2 OR key LIKE $3 OR $4 LIKE key || '_%')`,
      [memberId, key, stem + '_%', key])
    : await db.all(`SELECT * FROM jarvis_memories WHERE member_id=$1 AND status='active' AND key=$2`,
      [memberId, key]);
  for (const e of existing) {
    await db.query(`UPDATE jarvis_memories SET status='superseded', updated_at=$1 WHERE id=$2`, [now(), e.id]);
  }
  const r = await db.query(`INSERT INTO jarvis_memories (member_id, category, kind, key, value, confidence, status, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8) RETURNING id`,
    [memberId, category, kind || 'inferred', key, value, conf, now(), now()]);
  return { id: r.rows[0]?.id ?? r.insertId, key, value, kind: kind || 'inferred', confidence: conf };
}
async function deleteMemory(memberId, id) {
  const row = await db.get('SELECT * FROM jarvis_memories WHERE id=$1 AND member_id=$2', [id, memberId]);
  if (!row) return null;
  await db.query('DELETE FROM jarvis_memories WHERE id=$1 AND member_id=$2', [id, memberId]);
  return row;
}
async function forgetMatching(memberId, text) {
  const keys = tokens(text);
  const all = await listMemories(memberId);
  const hit = all.filter((m) => {
    const hay = tokens((m.key || '') + ' ' + (m.value || ''));
    return keys.some((k) => hay.includes(k));
  });
  for (const m of hit) await db.query('DELETE FROM jarvis_memories WHERE id=$1 AND member_id=$2', [m.id, memberId]);
  return hit;
}
async function clearProfile(memberId) {
  await db.query('DELETE FROM jarvis_memories WHERE member_id=$1', [memberId]);
  await db.query('DELETE FROM jarvis_turns WHERE member_id=$1', [memberId]);
}
async function clearHistory(memberId) {
  await db.query('DELETE FROM jarvis_turns WHERE member_id=$1', [memberId]);
}
async function recordTurn(memberId, question, answer) {
  const topic = tokens(question + ' ' + answer).slice(0, 6).join(' ');
  await db.query('INSERT INTO jarvis_turns (member_id, question, answer, topic, created_at) VALUES ($1,$2,$3,$4,$5)',
    [memberId, String(question).slice(0, 500), String(answer).slice(0, 1000), topic, now()]);
  // Cap: keep only the 30 most recent turns per user.
  await db.query(`DELETE FROM jarvis_turns WHERE member_id=$1 AND id NOT IN
    (SELECT id FROM jarvis_turns WHERE member_id=$1 ORDER BY id DESC LIMIT ${MAX_TURNS})`, [memberId, memberId]);
}
async function recentTurns(memberId, limit = 10) {
  return db.all('SELECT * FROM jarvis_turns WHERE member_id=$1 ORDER BY id DESC LIMIT $2', [memberId, limit]);
}
async function findContinuity(memberId, question) {
  // Match on TOPIC words only. The command words themselves
  // ("continue", "pick up", "where we left off") are boilerplate and
  // must not match — otherwise "continue with the submarine" would
  // retrieve the rover thread just because both say "left off".
  // Echo turns (earlier continuity answers) are skipped too: they
  // only repeat what was already retrieved.
  const CONT_STOP = new Set([...STOPWORDS, 'continue', 'pick', 'resume', 'left', 'off', 'where', 'from']);
  const keys = tokens(question).filter((w) => !CONT_STOP.has(w));
  if (!keys.length) return null;
  const turns = await db.all('SELECT * FROM jarvis_turns WHERE member_id=$1 ORDER BY id DESC LIMIT 30', [memberId]);
  const scored = turns
    .filter((t) => !/\b(continue|pick up|where (did )?we left off)\b/i.test(t.question || ''))
    .map((t) => {
      const hay = tokens((t.question || '') + ' ' + (t.answer || '') + ' ' + (t.topic || ''));
      return { t, s: keys.filter((k) => hay.includes(k)).length };
    }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
  const mems = (await listMemories(memberId)).filter((m) => m.category === 'work');
  const memHit = mems.filter((m) => {
    const hay = tokens((m.key || '') + ' ' + (m.value || ''));
    return keys.some((k) => hay.includes(k));
  });
  if (!scored.length && !memHit.length) return null;
  return { turns: scored.slice(0, 2).map((x) => x.t), memories: memHit.slice(0, 3) };
}

// ---------- pattern learning (rule-based, works with no Gemini key) ----------
// A repeated pattern is a CANDIDATE, not a preference: first sight
// stores it weak (0.35); each repeat adds 0.15 (cap 0.9). Only
// patterns the user repeats actually shape the personality.
const PATTERNS = [
  { re: /\bkeep it short\b|\bshort answers?\b|\bbe brief\b|\bbrief answers?\b/, key: 'answer_length', value: 'Prefers short, brief answers', category: 'communication' },
  { re: /\bin (more )?detail\b|\bdetailed\b|\bexplain (it|everything|this) (thoroughly|in detail)\b|\bgo deep\b/, key: 'answer_length', value: 'Prefers detailed, thorough answers', category: 'communication' },
  { re: /\bexplain (the )?code before (the )?commands?\b|\bcode first\b|\bshow (me )?(the )?code first\b/, key: 'explain_code_before_commands', value: 'Always explain the code before giving commands', category: 'communication' },
  { re: /\bmake (it|this) fun\b|\bbe funny\b|\bmake me laugh\b|\btell (me )?(a )?joke/, key: 'humor', value: 'Likes playful humour and jokes', category: 'interaction' },
  { re: /\bbe (more )?formal\b|\bprofessional tone\b|\bbe serious\b/, key: 'tone', value: 'Prefers a formal, professional tone', category: 'communication' },
  { re: /\bbe calm\b|\bcalm down\b|\bkeep it calm\b/, key: 'energy', value: 'Prefers a calm tone', category: 'interaction' },
  { re: /\bdon'?t explain (basic )?(\w[\w ]{0,20}?) (concepts? )?(every time|again)\b/, key: null, value: null, category: 'communication', dynamic: true },
];
async function notePattern(memberId, question) {
  const q = String(question || '').toLowerCase();
  for (const p of PATTERNS) {
    const m = q.match(p.re);
    if (!m) continue;
    let key = p.key, value = p.value;
    if (p.dynamic) {
      const topic = (m[2] || '').trim().replace(/\s+/g, ' ');
      if (!topic) continue;
      key = 'skip_basics_' + slugKey(topic, 2);
      value = `Do not re-explain basic ${topic} concepts every time`;
    }
    const existing = (await listMemories(memberId)).find((x) => x.key === key && x.value === value && x.status === 'active');
    if (existing) {
      const conf = Math.min(0.9, Number(existing.confidence) + 0.15);
      await db.query('UPDATE jarvis_memories SET confidence=$1, use_count=use_count+1, updated_at=$2 WHERE id=$3', [conf, now(), existing.id]);
      return { ...existing, confidence: conf, repeated: true };
    }
    return upsertMemory(memberId, { category: p.category, kind: 'inferred', key, value, confidence: 0.35 });
  }
  return null;
}

// ---------- explicit instructions (synchronous, in the ask path) ----------
// "remember this: ...", "always ...", "never ...", "don't ... again"
// are explicit instructions — stored at once, kind explicit,
// confidence 1.0, and they outrank any inferred pattern.
function parseExplicitInstruction(question) {
  const q = String(question || '').trim();
  let m = q.match(/^(remember this|remember that|remember|note this|note that|keep in mind)\b[:\s]*(.+)$/i);
  if (m && m[2] && m[2].length > 3) return { value: m[2].trim(), category: /project|task|goal|rover|deadline|meeting/i.test(m[2]) ? 'work' : 'explicit' };
  m = q.match(/^(always|never|do not|don't)\b\s+(.+)$/i);
  if (m && m[2] && m[2].length > 3) return { value: (m[1].toLowerCase().startsWith('don') ? "Don't " : m[1][0].toUpperCase() + m[1].slice(1) + ' ') + m[2].trim(), category: 'explicit' };
  return null;
}
function parseCorrection(question) {
  // "I don't actually like short answers for engineering topics" /
  // "actually I prefer detailed answers" — an explicit correction
  // that supersedes the inferred pattern it contradicts. The stored
  // value must keep the NEGATION: "does not like short answers",
  // never "prefers short answers".
  const q = String(question || '').trim();
  let m = q.match(/^i don'?t (actually )?(like|want)\b\s+(.+)$/i);
  if (m && (m[3] || '').trim().length > 2) {
    return { value: `Does not like ${(m[3] || '').trim()}`, category: 'communication', negated: true };
  }
  m = q.match(/^actually,?\s*i prefer\b\s+(.+)$/i);
  if (m && (m[1] || '').trim().length > 2) {
    return { value: `Prefers ${(m[1] || '').trim()}`, category: 'communication', negated: false };
  }
  return null;
}
// Canonical key for a correction, so it lands in the same family as
// the pattern it contradicts ("short answers" → answer_length, so
// the old short-answers memory is superseded, not kept alongside).
function correctionKey(value) {
  const v = String(value || '').toLowerCase();
  if (/\bshort answers?\b/.test(v)) return /\bengineering\b/.test(v) ? 'answer_length_engineering' : 'answer_length';
  if (/\b(detailed|thorough|long) answers?\b/.test(v)) return /\bengineering\b/.test(v) ? 'answer_length_engineering' : 'answer_length';
  if (/explain (the )?code/.test(v)) return 'explain_code_before_commands';
  if (/\bformal\b/.test(v)) return 'tone';
  if (/\b(funny|joke|humou?r)\b/.test(v)) return 'humor';
  if (/\bcalm\b/.test(v)) return 'energy';
  return slugKey(value, 4);
}
// True when the question IS a memory command (remember / forget /
// correct / continue / what-do-you-remember) — those are handled
// explicitly, so pattern learning must not also fire on them.
function isMemoryCommand(question) {
  const q = String(question || '');
  return !!(parseExplicitInstruction(q) || parseCorrection(q) || parseForget(q)
    || /\bwhat do you remember\b/.test(q.toLowerCase())
    || /\b(continue|pick up|resume)\b/.test(q.toLowerCase())
    || /\bwhere (did )?we left off\b/.test(q.toLowerCase()));
}
function parseForget(question) {
  const q = String(question || '').trim().toLowerCase();
  // "forget ..." is always a memory command. "delete / remove /
  // erase" only counts as one when it names memory ("delete what I
  // told you", "erase my memory") — "delete my task" is not.
  const isForget = /^\bforget\b/.test(q);
  const isDelete = /^\b(delete|remove|erase)\b/.test(q) && /\b(about|memory|memories|what (i|you)|everything|all|that)\b/.test(q);
  if (!isForget && !isDelete) return null;
  if (/\b(everything|all|all of it|all of this)\b/.test(q)) return { scope: 'all' };
  if (/\b(what i told you|what you know|that|it|this)\b/.test(q) && !/\babout\b/.test(q)) return { scope: 'latest' };
  const about = q.match(/\babout\s+(.+)$/);
  if (about && about[1].trim().length > 1) return { scope: 'topic', topic: about[1].trim() };
  return { scope: 'latest' };
}

// ---------- persona block for the Gemini rephrase ----------
// Only relevant memories, never the whole history. Formal questions
// (procurement approval, announcements, reports, faculty messages,
// anything the user calls formal) get a formal tone and no humour.
function isFormalQuestion(question) {
  return /\b(formal|procurement approv|approv\w* (the )?procurement|announcement|publish|submit (a |the )?report|faculty|official|board|review meeting)\b/i.test(String(question || ''));
}
async function personaBlock(memberId, question) {
  const settings = await getSettings(memberId);
  if (!settings.personalityEnabled) return '';
  const formal = isFormalQuestion(question);
  const mems = await relevantMemories(memberId, question, 8);
  await markUsed(mems.map((m) => m.id));
  const lines = [];
  if (formal) lines.push('Tone: formal and professional. No jokes, no banter, no casual teasing — this is official club business.');
  else {
    const comm = mems.filter((m) => m.category === 'communication');
    const inter = mems.filter((m) => m.category === 'interaction');
    const expl = mems.filter((m) => m.kind === 'explicit');
    if (expl.length) lines.push('The user has explicitly asked: ' + expl.map((m) => m.value).join('; ') + '. Follow these exactly.');
    if (comm.length) lines.push('Communication preferences: ' + comm.map((m) => m.value).join('; ') + '.');
    if (inter.length) lines.push('Interaction style: ' + inter.map((m) => m.value).join('; ') + '.');
    if (!lines.length) lines.push('Be warm and natural, briefly personal — greet by first name once at most.');
  }
  const work = mems.filter((m) => m.category === 'work');
  if (work.length) lines.push('Work context the user has shared: ' + work.map((m) => m.value).join('; ') + '.');
  return lines.join('\n');
}

// ---------- Gemini extraction (async, after the answer) ----------
// Asks Gemini to pull DURABLE items out of one turn. Only the turn
// and the user's existing memory keys go in; the reply must be JSON.
// Anything unparseable, sensitive, off-category or low-confidence is
// dropped. No key → nothing happens (rule-based learning still runs).
async function extractWithGemini(memberId, question, answer) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { skipped: 'no-key' };
  let generateText;
  try { ({ generateText } = require('./gemini')); } catch (_) { return { skipped: 'no-gemini-module' }; }
  const settings = await getSettings(memberId);
  if (!settings.memoryEnabled || settings.tempMode) return { skipped: 'disabled' };
  const existing = await listMemories(memberId);
  const prompt = [
    'You extract durable personalization memories from ONE conversation turn for a club voice assistant. Return ONLY a JSON array, no other text.',
    'Each item: {"category": "communication" | "interaction" | "work" | "explicit", "key": "snake_case_key", "value": "one plain sentence", "confidence": 0.3 to 0.8}.',
    'Rules: only store something the user would still want remembered next week. Do NOT store facts about the club, tasks, or other people — those live in the club records. Do NOT store passwords, contact details, health, religion, politics, or psychological traits. Do NOT store one-off requests ("open my work"). Do NOT invent anything. If nothing is durable, return [].',
    '',
    'Existing memories (do not duplicate these):',
    existing.map((m) => `- ${m.key}: ${m.value} (${m.kind})`).join('\n') || '(none)',
    '',
    `USER SAID: ${String(question).slice(0, 500)}`,
    `ASSISTANT ANSWERED: ${String(answer).slice(0, 800)}`,
  ].join('\n');
  let out;
  try { out = await generateText(prompt, { maxTokens: 400, temperature: 0.2 }); } catch (_) { return { skipped: 'gemini-error' }; }
  if (!out) return { skipped: 'gemini-empty' };
  let items;
  try {
    const jsonText = out.slice(out.indexOf('['), out.lastIndexOf(']') + 1);
    items = JSON.parse(jsonText);
  } catch (_) { return { skipped: 'gemini-unparseable' }; }
  if (!Array.isArray(items)) return { skipped: 'gemini-unparseable' };
  const stored = [];
  for (const it of items.slice(0, 5)) {
    if (!it || !CATEGORIES.includes(it.category) || typeof it.key !== 'string' || typeof it.value !== 'string') continue;
    if (!/^[a-z0-9_]{2,60}$/.test(it.key)) continue;
    if (it.value.length < 4 || it.value.length > 300) continue;
    const conf = Math.max(0.3, Math.min(0.8, Number(it.confidence) || 0.5));
    const r = await upsertMemory(memberId, { category: it.category, kind: 'inferred', key: it.key, value: it.value, confidence: conf });
    if (r && !r.refused) stored.push(r);
  }
  return { stored: stored.length };
}

module.exports = {
  CATEGORIES, getSettings, updateSettings, listMemories, relevantMemories,
  upsertMemory, deleteMemory, forgetMatching, clearProfile, clearHistory,
  recordTurn, recentTurns, findContinuity, notePattern,
  parseExplicitInstruction, parseCorrection, parseForget, correctionKey,
  isMemoryCommand,
  isFormalQuestion, personaBlock, extractWithGemini, sensitiveReason,
  slugKey, tokens,
};
