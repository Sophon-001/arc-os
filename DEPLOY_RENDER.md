# Deploy ARC OS to Render — step by step

This is the Render path Lax asked for. Do it in this order: **Render
first, microphone testing after, on the live Render link.**

## 0. What you need before you start

- The `arc-os-render/` package in this workspace (ready).
- A GitHub sign-in for **Chidanand26** (the club repo owner) — the
  login is already saved in the Secure Vault; use it in the browser,
  do not type the password in chat.
- A Render account. Sign in at https://render.com with GitHub.
  **Card warning:** Render's free plan requires a credit/debit card
  on file (a small temporary authorisation, ~$1, refunded). The
  club already hit this for the earlier dashboard and chose
  Vercel + Upstash instead. If no card is available, Render
  **cannot** be used on the free tier — see §5 for the no-card
  alternative. Do not skip this check and then wonder why deploy
  fails at the payment step.

## 1. Push the code to GitHub (Chidanand, in your browser)

Do **not** overwrite the existing `Chidanand26/ARC-club` dashboard —
it is a different app (learning paths / MicroDuck, 29 commits).
Add ARC OS as a new directory in that repo:

```bash
# On a machine with the repo cloned (Chidanand's laptop, or the Muse browser):
git clone https://github.com/Chidanand26/ARC-club.git
cd ARC-club
cp -r /path/to/arc-os-render ./arc-os
git add arc-os
git commit -m "Add ARC OS (Render deployment, full backend)"
git push origin main
```

If the browser asks to sign in to GitHub, use the saved
github.com login from the Secure Vault. If GitHub rejects a
password push (GitHub no longer accepts passwords for git over
HTTPS — it needs a Personal Access Token), that is expected:
create a token at GitHub → Settings → Developer settings →
Personal access tokens → Tokens (classic), scope `repo`, and use
the token as the password when pushing. Report the exact error
if it happens — do not guess a token.

Alternative (cleaner): push to a **new repo** `Chidanand26/arc-os`
instead. Then in `render.yaml`, delete the `rootDir: arc-os` line.

## 2. Create the Render Blueprint

1. https://dashboard.render.com → **New → Blueprint**.
2. Connect GitHub, select `Chidanand26/ARC-club` (or `arc-os`).
3. Render reads `render.yaml` and shows two resources:
   - Web Service `arc-os` (Node, free plan)
   - Postgres `arc-os-db` (free plan)
4. Click **Apply**. Render installs dependencies and starts the
   service. First boot takes a few minutes (it seeds the roster).
5. Note the URL, e.g. `https://arc-os.onrender.com`.

If Render asks for a card at this point, that is the §0 card
requirement — add a card, or stop and use §5 instead.

## 3. Set the setup code (Lax only)

1. Render Dashboard → `arc-os` service → **Environment**.
2. Add: `ARC_SETUP_CODE` = a random string Lax invents
   (e.g. `openssl rand -hex 16` output — never share it in chat
   after setting it, and never commit it).
3. Save — Render redeploys automatically.
4. Open the live site → **Begin first-time setup** → name
   `Lakshmi Saunshi` → the setup code → choose a password.
   Lax becomes Super Admin (rank 1). The code is consumed on use.
5. In ARC OS → Settings → Accounts, issue one-time temporary
   passwords to everyone else. Each person signs in and changes
   theirs. Chidanand is already Second Admin (rank 2) in the seed.

## 4. Verify the live link (before calling it "live")

- [ ] Live URL loads, login screen shows, `GET /api/health`
      returns `{ "ok": true }`.
- [ ] Lax logs in, header shows **Super Admin**.
- [ ] Create a task as a lead, submit a report as a member,
      approve it as a lead — task becomes Completed and a
      Passport contribution appears.
- [ ] Settings → GitHub → link `Sophon-001` → Sync: repos
      `sophon_here` and `kle-tech-digital-twin` appear.
- [ ] Component request → Prajwal allocates; procurement →
      Prajwal forwards → Tapaskar Sir approves.
- [ ] **Only then** test the microphone, on this live link, in a
      full Chrome tab: Test Microphone → Allow → Talk to ARC.
      The Muse embedded panel cannot grant the mic — do not
      re-test there.

## 5. No-card alternative — now the primary path

Render is out (card required, per Lax 2026-11-29). The no-card
deploy is now **Vercel Hobby + Neon Postgres — see
[DEPLOY_VERCEL.md](DEPLOY_VERCEL.md)**, same code with a small
serverless adaptation (`api/index.js` wraps the same Express app;
uploads go to `/tmp` on Vercel). The summary below is kept for
reference; follow DEPLOY_VERCEL.md, not this section.

- **Web service:** Vercel (Hobby, no card) — import the repo,
  Root Directory `arc-os`, Framework `Other`, Start `npm start`.
  Note: Vercel is serverless-first; for a long-running Express
  server prefer **Railway** (no card on trial) or **Fly.io**.
- **Database:** Neon Postgres (free tier, no card) — create a
  database, set its connection string as `DATABASE_URL`.
- The `render.yaml` file is simply ignored on that host.

Why not the other "free" hosts (checked 2026-11-29): Railway is a
30-day $5 trial, then $1/mo credit (services stop when it runs
out); Fly.io gives $1 for 7 days, then needs a card; Koyeb has
required a card with a $29 pre-authorisation hold since Feb 2026,
and its free Postgres is only 5 compute-hours/month.

Do not use GitHub Pages for this app: Pages is static-only and
would lose the backend (login, database, GitHub sync) — that is
exactly what the task forbids.

## 6. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Build fails: `npm install` error | Node version — Render uses Node 20+ from `engines`. Check the build log. |
| Site loads but login says "Password not set" | Normal before setup — do §3. |
| "ARC_SETUP_CODE is not set" | Set it in Render → Environment (§3) and redeploy. |
| GitHub sync fails with 403 | Public API rate limit — set `GITHUB_TOKEN` in Render env, or wait an hour. |
| Mic: SecurityError / embedded panel | Expected in the Muse panel. Use the live Render link in a full Chrome tab (§4). |
| Free Postgres sleeps / slow first load | Render free services spin down after inactivity — first request takes ~30–60 s. |
