// ARC OS — Express server (long-running entry point).
// Serves the single-page frontend from public/ and the /api/* backend.
// Postgres when DATABASE_URL is set, SQLite locally (./data/arc-os.db).
// Local env: run with `node --env-file=.env server/src/index.js`
// (Node 24) or set variables in your shell. No dotenv dependency.
// The same app also runs as a Vercel serverless function via api/index.js.
const { app, ready } = require('./app');
const db = require('./db');

const PORT = process.env.PORT || 3000;
(async () => {
  await ready();
  const anyPw = await db.get('SELECT COUNT(*) AS c FROM accounts WHERE password_hash IS NOT NULL');
  if (Number(anyPw.c) === 0) {
    console.log('[ARC OS] Roster seeded. No passwords are set yet.');
    console.log('[ARC OS] First-time setup: open the site, choose Begin first-time setup,');
    console.log('[ARC OS] enter your name (Lakshmi Saunshi) + the ARC_SETUP_CODE from the environment, then set a password.');
    if (!process.env.ARC_SETUP_CODE) console.log('[ARC OS] WARNING: ARC_SETUP_CODE is not set — set it in the host dashboard → Environment before setup.');
  }
  app.listen(PORT, () => console.log(`[ARC OS] listening on ${PORT} (${db.isPg ? 'Postgres' : 'SQLite'})`));
})();
