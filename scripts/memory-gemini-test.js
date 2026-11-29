// Personal JARVIS memory — Gemini extraction test (stubbed fetch).
// Verifies that extractWithGemini parses Gemini's JSON, stores only
// valid durable items, drops sensitive/off-category items, and copes
// with unparseable replies — without a real Gemini key or network.
// Run: node scripts/memory-gemini-test.js  (chained after npm test)
process.env.GEMINI_API_KEY = 'test-key-stubbed';
const db = require('../server/src/db');
const { seedRoster } = require('../server/src/seed');
const mem = require('../server/src/memory');

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

function stubGemini(jsonText) {
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ candidates: [{ content: { parts: [{ text: jsonText }] } }] }),
  });
}

(async () => {
  await db.init();
  await seedRoster();
  const lax = await db.get("SELECT * FROM members WHERE name='Lakshmi Saunshi'");
  check('test member exists', !!lax);
  const id = lax.id;
  await mem.clearProfile(id);

  // 1. Valid extraction stores an inferred memory, capped confidence.
  stubGemini(JSON.stringify([
    { category: 'communication', key: 'answer_length', value: 'Prefers short, brief answers', confidence: 0.6 },
    { category: 'work', key: 'rover_project', value: 'Working on the rover navigation stack', confidence: 0.7 },
  ]));
  const r1 = await mem.extractWithGemini(id, 'keep it short', 'Sure — brief answer.');
  check('gemini extraction: stores valid items', r1.stored === 2, JSON.stringify(r1));
  const mine = await mem.listMemories(id);
  check('gemini extraction: items are inferred, confidence kept in range',
    mine.length === 2 && mine.every((m) => m.kind === 'inferred' && Number(m.confidence) >= 0.3 && Number(m.confidence) <= 0.8),
    mine.map((m) => `${m.key}=${m.confidence}`).join(', '));

  // 2. Sensitive / off-category / malformed items are dropped.
  stubGemini(JSON.stringify([
    { category: 'communication', key: 'my_password', value: 'My password is hunter2', confidence: 0.9 },
    { category: 'telepathy', key: 'mind_read', value: 'Reads minds', confidence: 0.9 },
    { category: 'work', key: 'ok', value: 'x', confidence: 0.9 },
    { category: 'interaction', key: 'humor_style', value: 'Likes dry humour', confidence: 0.5 },
  ]));
  const r2 = await mem.extractWithGemini(id, 'be funny', 'Ha.');
  const mine2 = await mem.listMemories(id);
  check('gemini extraction: sensitive + bad-category + too-short items dropped, good one kept',
    r2.stored === 1 && mine2.some((m) => m.key === 'humor_style') && !mine2.some((m) => m.key === 'my_password'),
    JSON.stringify(r2) + ' | ' + mine2.map((m) => m.key).join(','));

  // 3. Unparseable reply → skipped, nothing stored, no crash.
  stubGemini('this is not json at all');
  const r3 = await mem.extractWithGemini(id, 'hello', 'hi');
  check('gemini extraction: unparseable reply skipped cleanly', r3.skipped === 'gemini-unparseable', JSON.stringify(r3));

  // 4. No key → skipped.
  delete process.env.GEMINI_API_KEY;
  const r4 = await mem.extractWithGemini(id, 'hello', 'hi');
  check('gemini extraction: no key skips without calling Gemini', r4.skipped === 'no-key', JSON.stringify(r4));

  // 5. Persona block: uses own memories, formal questions get a
  // formal tone and no humour.
  const persona = await mem.personaBlock(id, 'how many members are there?');
  check('persona block: built from own memories', persona.includes('short, brief') || persona.includes('humour') || persona.includes('warm'), persona.slice(0, 120));
  const formal = await mem.personaBlock(id, 'please approve the procurement request formally');
  // The formal block must SAY formal/professional and must not invite
  // humour — it legitimately contains the word "jokes" in "No jokes",
  // which is a prohibition, not an invitation.
  check('persona block: formal question forces formal tone, no humour invited', /formal and professional/i.test(formal) && /no jokes/i.test(formal) && !/likes.*humou?r/i.test(formal), formal.slice(0, 120));

  await mem.clearProfile(id);
  console.log(failures === 0 ? '\nALL GEMINI MEMORY CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('GEMINI MEMORY TEST ERROR', e); process.exit(1); });
