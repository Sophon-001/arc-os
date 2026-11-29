// ARC OS — Vercel serverless entry point.
// Wraps the SAME Express app as the long-running server
// (server/src/index.js), so the backend is identical on Vercel Hobby +
// Neon Postgres. No separate API, no static-only fallback.
// Vercel calls this function for every request (see vercel.json);
// db.init() + roster seed run once per warm instance (cached in app.js).
// Uploads on Vercel go to /tmp and do not persist between invocations
// (see DEPLOY_VERCEL.md) — everything in the database does persist.
const { app, ready } = require('../server/src/app');

module.exports = async (req, res) => {
  try {
    await ready();
  } catch (e) {
    console.error('[ARC OS] database init failed:', e && e.message ? e.message : e);
    return res.status(500).json({ error: 'Database unavailable — check DATABASE_URL in the Vercel project settings' });
  }
  return app(req, res);
};
