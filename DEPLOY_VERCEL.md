# Deploy ARC OS free, no card — Vercel Hobby + Neon Postgres

This is the **no-card path Lax asked for**. Render is out: its free
plan requires a card. Do it in this order: **deploy first, microphone
testing after, on the live link.**

## 0. Why this host (checked 2026-11-29)

| Host | Free, no card? | Keeps the full Express backend? | Verdict |
|---|---|---|---|
| **Vercel Hobby** | **Yes — $0 forever, no card, cannot be billed** (1M function invocations/mo, 100 GB transfer) | Yes, as one serverless function wrapping the same Express app (`api/index.js`) — **this is the same code Lax used free last time** (Vercel + Upstash for the earlier dashboard) | **Chosen for the web service** |
| **Neon Postgres Free** | **Yes — $0 forever, no card** (1 GB storage, 100 CU-hours/mo, scales to zero after 5 min idle) | Yes — real Postgres, same `DATABASE_URL` code path as Render | **Chosen for the database** |
| Railway | Trial only — $5 credit for 30 days, no card; after that $1/mo credit, services stop when it runs out | Yes, long-running | Backup for 30 days only, not forever-free |
| Fly.io | $1 credit for 7 days, no card; then a card is required | Yes | Out — not free beyond a week |
| Koyeb | **No — since Feb 2026 sign-up needs a card with a $29 pre-authorisation hold** (older guides saying "no card" are out of date); its free Postgres is also only 5 compute-hours/mo | Yes | Out — card required |
| Render | No — free plan needs a card | Yes | Out, per Lax |

Honest limits of the chosen pair (say them plainly, do not hide them):

- **Vercel Hobby is for personal, non-commercial use.** ARC OS is a
  college club's internal tool (no money involved) — that fits. If
  the club ever commercialises it, it needs Vercel Pro.
- **Serverless, not a long-running server.** Each request runs the
  Express app as a function (max 30 s per request here). Cold starts
  are ~1–3 s (plus Neon waking, below) — far faster than Render
  free's ~30–60 s spin-up, and fine for a 20-person club.
- **Uploads do not persist on Vercel.** Voice messages and newly
  uploaded member photos go to `/tmp` and disappear when the
  function instance is recycled. Everything in the database —
  logins, tasks, reports, announcements, procurement, Passport —
  persists. The 6 supplied member photos live in `public/assets/`
  and are unaffected.
- **Neon sleeps after 5 min idle.** The first request after a quiet
  spell takes ~1–2 s extra while the database wakes. It never
  deletes data; if the 100 CU-hours/month run out, compute pauses
  until next month (a 20-person club will not get near this).

Do **not** use GitHub Pages: it is static-only and would lose the
backend (login, database, GitHub sync).

## 1. Push the code to GitHub (Chidanand, in your browser)

Do **not** overwrite the existing `Chidanand26/ARC-club` dashboard —
it is a different app (learning paths / MicroDuck, 29 commits).
Add ARC OS as a new directory in that repo:

```bash
git clone https://github.com/Chidanand26/ARC-club.git
cd ARC-club
cp -r /path/to/arc-os-render ./arc-os
git add arc-os
git commit -m "Add ARC OS (Vercel + Neon deployment, full backend)"
git push origin main
```

If the browser asks to sign in to GitHub, use the **already-saved
github.com login from the Secure Vault** (do not type the password
in chat). GitHub **rejects password pushes over HTTPS** — that is
expected, not an error in the code. When it happens, create a token:
GitHub → Settings → Developer settings → Personal access tokens →
Tokens (classic), scope **`repo`**, expiry 30–90 days, and use the
token as the password when pushing. Report the exact error if it
happens — do not guess a token, and never paste a token in chat.

Alternative (cleaner): push to a **new repo** `Chidanand26/arc-os`
instead (same folder contents at the repo root). Then in Vercel
step 3, set Root Directory to `.` (the repo root) instead of
`arc-os`, and delete the `rootDir: arc-os` line from `render.yaml`
(it is only used by Render).

## 2. Create the Neon database (free, no card)

1. https://neon.tech → Sign up (GitHub sign-in is fastest, no card).
2. New Project → name `arc-os`, region closest to India
   (Singapore / `ap-southeast-1` if offered), Postgres version default.
3. On the project dashboard → **Connection Details** → copy the
   **pooled** connection string — it has `-pooler` in the hostname,
   e.g. `postgres://arcos:…@ep-xxx-pooler.ap-southeast-1.aws.neon.tech/arcos?sslmode=require`.
   Use the pooled one: Vercel runs many short-lived function
   instances and the pooler keeps Neon from running out of
   connections. Keep this string private — it is a password.
4. Do **not** create tables by hand. ARC OS creates its whole schema
   and seeds the 20-person roster on first boot.

## 3. Deploy on Vercel (free, no card)

1. https://vercel.com → Sign up with GitHub (Hobby / personal
   account — **do not create a Team**, Teams are paid).
   No card is asked for on Hobby.
2. **Add New → Project** → Import the repo (`Chidanand26/ARC-club`
   or `Chidanand26/arc-os`).
3. Configure the project:
   - **Root Directory:** `arc-os` (if the code is the `arc-os/`
     folder inside ARC-club) or `.` (if it is its own repo).
   - **Framework Preset:** `Other` (this is a plain Express app,
     not Next.js).
   - **Build Command:** leave default (`npm install` runs
     automatically; there is no build step). **Output Directory:**
     leave default.
4. **Environment Variables** (Project → Settings → Environment
   Variables, before or just after the first deploy — a redeploy
   picks them up):
   - `DATABASE_URL` = the Neon pooled connection string from §2.
   - `ARC_SETUP_CODE` = a random string **Lax invents**
     (e.g. output of `openssl rand -hex 16`). Never commit it,
     never share it in chat after setting it. It is the one-time
     first-time-setup code, consumed on use.
   - `NODE_ENV` = `production`
   - Optional: `GITHUB_TOKEN` = a GitHub token (classic,
     `public_repo` scope only) to raise the public-API rate limit
     for GitHub sync. Not required — public sync works without it.
   - Optional: `GITHUB_CLIENT_ID` = GitHub OAuth App public client
     ID only (the secret is never stored here).
5. Click **Deploy**. First deploy takes a few minutes. Vercel gives
   you a URL like `https://arc-os-xxxx.vercel.app` — copy it.
   (A custom domain can be added later; Hobby includes 2 free.)

## 4. First-time setup (Lax only)

1. Open the live site → **Begin first-time setup** → name
   `Lakshmi Saunshi` → the `ARC_SETUP_CODE` from §3 → choose a
   password (8+ characters).
   The code is consumed on use.
2. In ARC OS → Settings → Accounts, issue one-time temporary
   passwords to everyone else — use "SET FIRST-NAME TEMP PASSWORDS
   FOR ALL" (each member's first name, which they must change on
   first login) or issue a different one per member. Each person
   signs in and changes theirs. Chidanand is already in the roster;
   Tapaskar Sir is Faculty only, Prajwal is Mentor only. Lax's own
   account is never given a first-name password.

## 5. Verify the live link (before calling it "live")

- [ ] Live URL loads, login screen shows, `GET /api/health`
      returns `{ "ok": true }`.
- [ ] Lax logs in and her name and domain show in the header.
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
      re-test there, and do not re-test via muse.ai (it is blocked
      by a Chrome extension on Lax's laptop).

## 6. How the Vercel adaptation works (for the next developer)

- `api/index.js` is the Vercel serverless entry. It wraps the
  **same** Express app as the long-running server — the app was
  factored into `server/src/app.js` (`app` + cached `ready()`
  that runs `db.init()` + roster seed once per warm instance).
  `server/src/index.js` is now a thin `app.listen()` wrapper, so
  local / Railway / Render runs are unchanged.
- `server/src/db.js`: on Vercel the `pg` pool is cached on
  `global` and capped at 2 connections, so warm instances reuse
  it instead of opening a pool per request.
- `server/src/uploadsDir.js`: uploads go to `/tmp/arc-os-uploads`
  on Vercel (the only writable path), `./uploads/` elsewhere.
- `vercel.json`: every request rewrites to `api/index.js`, the
  function includes `public/**` (so Express can serve the JARVIS
  frontend), max duration 30 s.
- Local checks: `npm test` (21/21, long-running server) and
  `npm run test:vercel` (11/11 through `api/index.js` with
  `VERCEL=1`). The Neon/Postgres path itself is the same `pg`
  Pool + SSL code Render used — it has **not** been run against a
  live Neon database yet, because creating one needs a Neon
  sign-in in the browser (§2). If the first live request fails
  with a database error, check `DATABASE_URL` first (pooled host,
  `sslmode=require`, no trailing spaces).

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Build fails: `npm install` error | Node version — `package.json` needs Node 20+. Check the Vercel build log. |
| Site loads but login says "Password not set" | Normal before setup — do §4. |
| "ARC_SETUP_CODE is not set" | Set it in Vercel → Project → Settings → Environment Variables (§3) and redeploy. |
| First request slow (~3–5 s), then fast | Neon waking from sleep + Vercel cold start. Expected on free tiers. |
| "Database unavailable — check DATABASE_URL" | Wrong/expired Neon string, or the non-pooled host. Copy the pooled string again from Neon (§2). |
| Uploaded voice message / photo gone later | Expected on Vercel — `/tmp` does not persist. Re-upload; the record (task/report) stays in Neon. |
| GitHub sync fails with 403 | Public API rate limit — set `GITHUB_TOKEN` in Vercel env, or wait an hour. |
| Mic: SecurityError / embedded panel | Expected in the Muse panel. Use the live Vercel link in a full Chrome tab (§5). |
| Vercel asks for a card | You are on a Team or Pro flow by mistake — Hobby personal accounts never ask for a card. Go back and use a personal Hobby account. |
