// ARC OS — shared Express app.
// Used by BOTH entry points, so the backend is identical everywhere:
//   - server/src/index.js  — long-running server (local / Railway / Render)
//   - api/index.js         — Vercel serverless function (Vercel Hobby + Neon)
// The app never calls app.listen() here: the entry point owns that.
// Database init + roster seed run once per process (cached promise),
// which on Vercel means once per warm serverless instance.
const express = require('express');
const path = require('path');
const db = require('./db');
const routes = require('./routes');
const { seedRoster } = require('./seed');
const { uploadsDir } = require('./uploadsDir');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  // Minimal cookie parsing (no extra dependency).
  req.cookies = {};
  const h = req.headers.cookie;
  if (h) for (const part of h.split(';')) { const [k, ...v] = part.trim().split('='); req.cookies[k] = decodeURIComponent(v.join('=')); }
  next();
});
app.use('/api', routes);
app.use('/uploads', express.static(uploadsDir));
app.use(express.static(path.join(__dirname, '..', '..', 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'index.html')));

let readyPromise = null;
function ready() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await db.init();
      await seedRoster();
      return app;
    })();
  }
  return readyPromise;
}

module.exports = { app, ready };
