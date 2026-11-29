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

| Person | Domain | Semester |
|---|---|---|
| Lakshmi Saunshi (Lax) | Drones and Autonomous Navigation | 5th sem |
| Chidanand Karennavar | Perception | 5th sem |
| Dr Rakesh Tapaskar | Faculty | — |
| Prajwal | Faculty | — |
| 5th-sem members (12) | Domain Leads | 5th sem |
| 3rd-sem members (6) | Members | 3rd sem |

Control Systems has **no** 5th-sem lead — its lead is
"Not decided", not invented. Tapaskar Sir is Faculty only, Prajwal
is Mentor only. (Access levels are enforced server-side; they are
not shown as labels in the app.)

### Features (all backed by the database)

- Name + password login for all 20 accounts, server-side salted-hash
  check, sessions, logout, password change, temporary
  passwords. No access without login; no identity switching.
  Temporary passwords (for now): every account except Lax's starts
  with its owner's first name as a one-time temporary password and
  must change it on first login. Lax sets her own password during
  first-time setup — no password for her is seeded or stored anywhere.
  From Settings → Accounts she can re-issue first-name temporary
  passwords to everyone, or issue a different one (8+ characters) to
  one member. Only she can do this; the Second Admin cannot change
  her password. First names are short (only 4 of 19 are 8+
  characters), so the first-name flow is a deliberate, narrow
  exception to the 8-character rule: the server only ever issues the
  member's own first name, never an arbitrary short password.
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
  No GitHub password is ever asked for: a username being linked is
  not a sync — public repos and activity only appear after someone
  taps SYNC GITHUB (Members tab) or LINK & SYNC (Settings). The header
  shows the honest count (e.g. "2 OF 2 SYNCED"); "0 OF 2 SYNCED" means
  "not synced yet", not "not connected". Unauthenticated GitHub API is
  60 requests/hour per egress IP (Vercel's IPs are shared, so a sync
  can 403 at busy times) — an optional `GITHUB_TOKEN` env var (a
  read-only personal access token, public repos only) raises that to
  5,000/hour; the app never needs it to work, and no token is ever
  stored in code.
  GitHub activity is never converted into engineering hours.
- Time Ledger (manually logged hours only), lab reservations
  (conflict-rejecting), voice messages on tasks, member photos.
- Mission Control add-on (Members & Leads only): a MISSION CONTROL tab
  shows the signed-in user's OWN domain learning only — the server
  fetches Chidanand's live ARC-club data
  (https://chidanand26.github.io/ARC-club/data.json) and returns only
  that domain's learning path, plus the 8 core paths shared by every
  member. The full club site is linked (labelled as all domains), never
  embedded, because its iframe would show every domain at once. Teams,
  members and everybody's work stay visible to everyone — learning is
  the one thing personalised by domain. Gated server-side at
  GET /api/mission-control: Members and Leads allowed, Faculty and
  Mentor get 403 and never see the tab. ARC OS does not copy that
  site's content or its login.
- JARVIS voice: Brief me, Talk to ARC (listen → spoken reply in one
  locked en-GB JARVIS voice), Test Microphone with a live level
  meter, honest embedded-panel / permission errors. **Mic testing
  must be done on the live link, in a full Chrome tab** —
  the Muse embedded panel cannot grant the microphone
  (SecurityError), and that is a browser limit, not an ARC OS bug.

## JARVIS — Club Data Intelligence + hands-free "ARC" wake word

JARVIS answers from the real club database only (server `server/src/jarvis.js`,
endpoint `POST /api/ask`). JARVIS is the voice assistant — the voice path is
primary: spoken commands (wake word "ARC" or Talk to ARC) and typed questions
go through the SAME engine, with the same record-first answers and the same
direct-navigation actions. There are no canned voice replies. It covers
members/roles/domains, projects, tasks by
status (assigned / started / reported / submitted / reviewed / approved /
completed — submitted is never counted as approved), the work-time ledger,
reports and evidence, lead feedback, announcements, meetings, decisions,
component requests and procurement (list questions are club-wide unless
the user says "my"; "who is the admin?" is answered from the member
roles). JARVIS knows the person it is talking to: it greets them by
first name, in their domain, and refers to their real tasks, hours and
contributions — playful and encouraging, never mocking, and never
inventing a fact. It remembers the last person talked about within a
conversation ("what about him?"), in-process only. A question it cannot
map to a record says what it could not find; the generic briefing is
only ever the answer to "brief me" / "what's happening".
Passport contributions, GitHub activity
(evidence only — never hours), and Mission Control. Every answer about a
specific record returns a navigation action (`nav`) that opens the exact
tab/record with the member, date range, project and status filters applied;
"open / show / take me to" navigates directly — a command navigates
first and says what it opened, and never falls through to a generic
briefing. Permissions are enforced server-side. Teams, members and
everybody's work are visible to everyone (Lax, 2026-11-29); only
learning (Mission Control) is personalised by domain. JARVIS never
invents what is not recorded:

- There is **no attendance module** in ARC OS, so attendance questions are
  answered "not recorded" — no rankings or percentages are ever made up.
- There is **no "autonomy team"** domain and no member called Shreyas — both
  are refused honestly, with the real domain list given instead.
- Work hours come only from recorded ledger sessions with a duration. GitHub
  activity, messages and logins are never counted as hours.
- There are no direct-message records; communication search covers task
  discussions, meeting responses, notifications and announcements.

Hands-free wake word: say **"ARC"** while ARC OS is open and hands-free mode
is on (HANDS-FREE button in the voice bar). JARVIS replies "I'm listening.",
takes the command, answers by voice, and returns to standby; follow-ups work
for 10 seconds without repeating the wake word. INTERRUPT stops a spoken
reply. When hands-free is OFF, saying "ARC" does nothing — the voice bar
says so plainly — and the manual Talk button still works (it also strips a
leading "ARC" from what it hears). A spoken command navigates immediately
("open my work" opens My Work at once) instead of waiting for the spoken
reply to finish. Microphone feedback: TEST MICROPHONE measures for 8 s and
then reports a verdict ("Microphone working — I heard audio" or "No audio
detected…"); while LISTENING, if nothing is heard within 8–10 s, the voice
bar says so instead of sitting silent on a flat mic level. Recognition
errors name the cause (permission refused / no microphone found / no speech
detected / speech service unreachable). Tabs: every tab shows LOADING at
once (the first load can take 10–15 s while the live host wakes up), and
every API call times out after 25 s with a real error panel instead of a
silent blank.

Gemini conversational layer (voice only): when a question comes from voice
(wake word "ARC" or TALK TO ARC), the server sends the finished,
record-grounded answer to Gemini (`server/src/gemini.js`) to rephrase it
into natural, warm, playful spoken JARVIS English — Gemini never generates
facts, it only rephrases what `jarvis.js` already computed from the
records, and navigation is never touched. It needs a `GEMINI_API_KEY`
environment variable (a Google AI Studio key — free tier; set it in the
Vercel dashboard → Settings → Environment Variables, then redeploy).
With no key, or if the call fails or times out (8 s), the record answer
is spoken unchanged — voice JARVIS works either way, it just sounds
plainer without Gemini. Typed questions never go through Gemini.

The wake word is detected on-device in the browser tab via the Web
Speech API (the same route ARC OS already uses for Talk to ARC) — no
background audio is stored or uploaded, and nothing is recorded before the
wake word. Honest limits: the browser's speech recognition sends audio to
the browser vendor's speech service while hands-free is on, and the browser
can pause recognition when the page is hidden or inactive; it does not work
when the site is closed. A fully on-device, always-on detector would need a
native app or a dedicated wake-word engine (e.g. Porcupine). The existing
mic button stays as the manual fallback.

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
   enter Lax's name + that code, and set her password. She can then
   issue one-time temporary passwords to everyone
   else from Settings → Accounts — either each member's first name
   (the "SET FIRST-NAME TEMP PASSWORDS FOR ALL" button, which the
   live database needs because it was seeded before first-name
   passwords existed) or a different one per member (8+ characters).
   Her own account is never given a first-name password.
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
