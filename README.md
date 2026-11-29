# ARC OS — Free Deployment (Vercel + Neon)

**ARC OS — Engineering Operating System for the ARC Robotics Club,
KLE Technological University.** Full-stack, with a real backend.
This package is the deployable version of the ARC OS that was
built in Muse (artifact `arc-os`, v6). It is **not** a static site and
**not** a localStorage demo: every login, task, report, announcement,
meeting, component request, procurement step and GitHub sync goes
through the Express + Postgres backend in `server/`.

Live link: **not live yet** — see § Deploy below. Do not claim a live
URL until it has been verified loading in a browser with login working.
**Host: Vercel Hobby + Neon Postgres — free, no card.** Render is out
(its free plan needs a card, per Lax 2026-11-29).

## What is in here

```
arc-os-render/
├── vercel.json           # Vercel: every request → api/index.js (serverless Express)
├── api/index.js          # Vercel serverless entry (same app as the long server)
├── render.yaml            # Render Blueprint (kept as an alternative, needs a card)
├── package.json           # Node 20+, Express, pg, bcryptjs, multer
├── .env.example           # Env vars — never commit a real .env
├── server/src/
│   ├── app.js             # Shared Express app (used by index.js AND api/index.js)
│   ├── index.js           # Long-running server entry (local / Railway / Render)
│   ├── db.js              # Postgres (DATABASE_URL) / SQLite (local dev)
│   ├── seed.js            # 2026/27 roster — 20 people, 7 domains
│   ├── routes.js          # All API routes, server-side role checks
│   └── github.js          # Public GitHub API sync (no token needed)
├── public/
│   ├── index.html / styles.css / app.js   # JARVIS UI, voice, Ctrl+K
│   └── assets/            # ARC KLE logo + 6 supplied member photos
├── scripts/smoke-test.js  # Local end-to-end API test (long-running server)
├── scripts/vercel-smoke-test.js  # Same checks through api/index.js
├── DEPLOY_VERCEL.md     # Step-by-step free, no-card deploy (read this first)
└── DEPLOY_RENDER.md     # Render deploy (needs a card — kept as alternative)
```

### Roles (as agreed with Lax)

| Person | Role | Rank |
|---|---|---|
| Lakshmi Saunshi (Lax) | **Super Admin — sole admin, above everyone** | 1 |
| Chidanand Karennavar | Second Admin | 2 |
| Dr Rakesh Tapaskar | Faculty | 3 |
| Prajwal | Mentor | 4 |
| 5th-sem members (12) | Domain Leads | 5 |
| 3rd-sem members (6) | Members | 6 |

Control Systems has **no** 5th-sem lead — its lead is honestly
"Not decided", not invented. Tapaskar Sir is Faculty only, Prajwal
is Mentor only. No other admin exists.

### Features (all backed by the database)

- Name + password login for all 20 accounts, server-side salted-hash
  check, sessions, logout, password change, Super-Admin temporary
  passwords. No access without login; no identity switching.
- Plan 1: announcements (audience targeting, acknowledgment),
  async-first meetings (per-agenda threads, resolutions, Meeting
  Intelligence from real responses), decisions (Faculty/Admin-only
  approval), action items, escalations, notifications, search.
- Daily/weekly/milestone tasks with objective, expected output and
  acceptance criteria; Submit Engineering Report (history preserved);
  lead review — submit **never** auto-completes a task.
- Intelligence Core (`/api/ask`): rule-based answers from real
  records only, never invented; project intelligence with cited
  findings.
- Engineering Passport: skills Self-reported / In progress /
  Verified (lead/faculty only, from evidence); contributions appear
  only after a lead approves a report.
- Component access: member request → **Prajwal** allocates/returns,
  quantities actually update. Procurement: Member/Lead →
  **Prajwal → Tapaskar Sir**, full status chain, inventory shortfall
  check; a received item enters inventory only on recorded receipt.
  Inventory is separate from procurement and starts **empty** —
  no fictional stock.
- GitHub: per-member public-profile sync via the real GitHub API
  (Sophon-001 / Lax, Chidanand26 / Chidanand26/ARC-club, verified).
  OAuth honestly reports NOT CONFIGURED until an admin registers a
  GitHub OAuth App (client ID only — the secret is never stored here).
  GitHub activity is never converted into engineering hours.
- Time Ledger (manually logged hours only), lab reservations
  (conflict-rejecting), voice messages on tasks, member photos.
- JARVIS voice: Brief me, Talk to ARC (listen → spoken reply in one
  locked en-GB JARVIS voice), Test Microphone with a live level
  meter, honest embedded-panel / permission errors. **Mic testing
  must be done on the live link, in a full Chrome tab** —
  the Muse embedded panel cannot grant the microphone
  (SecurityError), and that is a browser limit, not an ARC OS bug.

## Deploy — Vercel Hobby + Neon Postgres (free, no card)

Full steps in [DEPLOY_VERCEL.md](DEPLOY_VERCEL.md). Short version:

1. **Push this folder to GitHub.** Lax/Chidanand: sign in to GitHub
   in the browser with the **already-saved github.com login in the
   Secure Vault** (do not type the password in chat; GitHub rejects
   password pushes — use a Personal Access Token, `repo` scope, as
   the password). Push as a new directory `arc-os/` in
   `Chidanand26/ARC-club` (do **not** overwrite the existing
   dashboard in that repo — it is a different app), or as a new
   repo `Chidanand26/arc-os`. See DEPLOY_VERCEL.md §1.
2. **Neon:** free account (no card) → new project → copy the
   **pooled** connection string as `DATABASE_URL`.
3. **Vercel:** Hobby personal account (no card) → import the repo,
   Root Directory `arc-os`, Framework `Other`, env vars
   `DATABASE_URL`, `ARC_SETUP_CODE` (a random string Lax invents),
   `NODE_ENV=production` → Deploy. URL like
   `https://arc-os-xxxx.vercel.app`.
4. **Set up:** open the live site, choose *Begin first-time setup*,
   enter Lax's name + that code, and set her password. She becomes
   Super Admin and issues one-time temporary passwords to everyone
   else from Settings → Accounts.
5. **Verify:** open the live URL, log in as Lax, create a task,
   submit a report, check GitHub sync for Sophon-001. Only then
   is the link "live". **Mic testing is after the live link, on
   that link in a full Chrome tab — never via muse.ai.**

Honest limits: Vercel Hobby is personal, non-commercial use only;
the app runs as a serverless function (same Express app, see
`api/index.js`); uploads go to `/tmp` and do not persist on Vercel
— the database does. Neon sleeps after 5 min idle (first request
~1–2 s slower). Render deployment is still possible from
`render.yaml` if a card becomes available — see
[DEPLOY_RENDER.md](DEPLOY_RENDER.md).

## Run locally

```bash
cp .env.example .env   # set ARC_SETUP_CODE
npm install
npm start              # http://localhost:3000 (SQLite ./data/arc-os.db)
npm test               # smoke test: bootstrap, login, task, report, review
```

## Env vars

| Var | Required | Notes |
|---|---|---|
| `DATABASE_URL` | Vercel: set from Neon | Neon pooled connection string (`-pooler` host, `?sslmode=require`). Local: leave unset (SQLite). |
| `SESSION_SECRET` | No (unused) | Sessions are random tokens stored in the database; no signing secret is used. |
| `ARC_SETUP_CODE` | Yes, for first setup | Random string Lax invents; set in Vercel env; one-time use. |
| `GITHUB_TOKEN` | No | Public-repo token only, raises GitHub API rate limit. |
| `GITHUB_CLIENT_ID` | No | OAuth App public client ID only. Secret is never stored. |
| `PUBLIC_URL` | No | e.g. `https://arc-os-xxxx.vercel.app` |

## What is NOT in this package

- No passwords, no setup code, no tokens, no secrets — anywhere.
  The earlier Muse onboarding code is **not** reused here.
- No live URL yet — that is created by the deploy steps
  above, which need a Vercel + Neon sign-in and a GitHub push that
  only the club (Lax/Chidanand, in their own browser) can authorise.
- No microphone testing on muse.ai — per Lax's sequencing, mic
  testing happens **after** deploy, on the live link.
