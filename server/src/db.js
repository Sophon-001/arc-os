// ARC OS database layer.
// Production (Render): Postgres, via DATABASE_URL (set by render.yaml).
// Local dev: SQLite file ./data/arc-os.db via Node's built-in node:sqlite.
// The same application code runs on both: this module translates $1-style
// placeholders to ? for SQLite and normalises results to { rows }.
// No data is ever stored in localStorage — the backend database is the
// single source of truth in both modes.
const fs = require('fs');
const path = require('path');

const isPg = !!process.env.DATABASE_URL;
let pool = null;
let sqlite = null;

function translate(sql) {
  // $1, $2 ... -> ?  (SQLite)
  return sql.replace(/\$\d+/g, '?');
}

async function init() {
  if (isPg) {
    const { Pool } = require('pg');
    // On Vercel each request may run in a fresh serverless instance, but a
    // warm instance reuses its pool: cache it globally so a burst of
    // invocations does not open a new pool (and exhaust Neon's connections)
    // per request. Keep the pool tiny on Vercel (max 2) — Neon Free is
    // happiest with few, short-lived connections; use Neon's pooled
    // connection string (the -pooler host) as DATABASE_URL.
    const onVercel = !!process.env.VERCEL;
    if (onVercel && global.__arcOsPool) {
      pool = global.__arcOsPool;
    } else {
      pool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: { rejectUnauthorized: false },
        max: onVercel ? 2 : 10,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 10000,
      });
      if (onVercel) global.__arcOsPool = pool;
    }
    await pool.query('SELECT 1');
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dir = path.join(__dirname, '..', '..', 'data');
    fs.mkdirSync(dir, { recursive: true });
    sqlite = new DatabaseSync(path.join(dir, 'arc-os.db'));
    sqlite.exec('PRAGMA foreign_keys = ON');
  }
  await createSchema();
  return { isPg };
}

async function createSchema() {
  // Column types are written per-dialect only where they differ.
  const id = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const stmts = [
    `CREATE TABLE IF NOT EXISTS members (
      id ${id}, name TEXT NOT NULL, username TEXT UNIQUE NOT NULL,
      email TEXT, domain TEXT, semester TEXT, role TEXT NOT NULL,
      rank INTEGER NOT NULL DEFAULT 5,
      github_username TEXT, github_id INTEGER, github_avatar TEXT,
      github_status TEXT DEFAULT 'disconnected',
      photo TEXT, lead_name TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // NOTE: the DEFAULT above is SQLite syntax; Postgres replaces it below.
    `CREATE TABLE IF NOT EXISTS accounts (
      member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
      password_hash TEXT, must_change INTEGER NOT NULL DEFAULT 0,
      temp_password_hash TEXT, updated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS setup (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS projects (
      id ${id}, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, domain TEXT,
      lead_id INTEGER REFERENCES members(id), status TEXT DEFAULT 'active',
      target_date TEXT, budget REAL, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS tasks (
      id ${id}, key TEXT UNIQUE NOT NULL, project_id INTEGER REFERENCES projects(id),
      title TEXT NOT NULL, description TEXT, objective TEXT, expected_output TEXT,
      acceptance_criteria TEXT, references_text TEXT, domain TEXT,
      assignee_id INTEGER REFERENCES members(id), assigner_id INTEGER REFERENCES members(id),
      cadence TEXT DEFAULT 'daily', priority TEXT DEFAULT 'Normal',
      status TEXT DEFAULT 'Not started', due_date TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS milestones (
      id ${id}, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      label TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, day_label TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS reports (
      id ${id}, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members(id),
      worked_on TEXT, completed TEXT, learned TEXT, failed TEXT, blocker TEXT,
      evidence TEXT, github_link TEXT, next_step TEXT,
      status TEXT DEFAULT 'Submitted', review_note TEXT, reviewer_id INTEGER REFERENCES members(id),
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS logs (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id),
      title TEXT, attempted TEXT, achieved TEXT, failed TEXT, learned TEXT,
      next_steps TEXT, evidence TEXT, status TEXT DEFAULT 'Pending',
      reviewer_id INTEGER REFERENCES members(id), created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS announcements (
      id ${id}, title TEXT NOT NULL, message TEXT NOT NULL, author_id INTEGER NOT NULL REFERENCES members(id),
      audience TEXT NOT NULL DEFAULT 'club', audience_value TEXT,
      priority TEXT DEFAULT 'Normal', deadline TEXT, links TEXT, attachments TEXT,
      require_ack INTEGER NOT NULL DEFAULT 0, status TEXT DEFAULT 'active', created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS announcement_acks (
      id ${id}, announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members(id), state TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(announcement_id, member_id)
    )`,
    `CREATE TABLE IF NOT EXISTS meetings (
      id ${id}, title TEXT NOT NULL, purpose TEXT NOT NULL, expected_outcome TEXT NOT NULL,
      category TEXT, organizer_id INTEGER NOT NULL REFERENCES members(id),
      domain TEXT, project_id INTEGER REFERENCES projects(id),
      kind TEXT DEFAULT 'async', scheduled_at TEXT, meet_link TEXT,
      status TEXT DEFAULT 'Open', minutes TEXT, minutes_status TEXT DEFAULT 'draft',
      response_deadline TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS agenda_items (
      id ${id}, meeting_id INTEGER NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
      topic TEXT NOT NULL, background TEXT, question TEXT, support_links TEXT,
      responsible_id INTEGER REFERENCES members(id), response_deadline TEXT,
      time_limit_minutes INTEGER, resolution TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS agenda_responses (
      id ${id}, agenda_id INTEGER NOT NULL REFERENCES agenda_items(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members(id), stance TEXT, response TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS decisions (
      id ${id}, title TEXT NOT NULL, description TEXT, context TEXT, alternatives TEXT,
      choice_text TEXT, reasoning TEXT, evidence TEXT, owner_id INTEGER REFERENCES members(id),
      approver_id INTEGER REFERENCES members(id), domain TEXT, project_id INTEGER REFERENCES projects(id),
      meeting_id INTEGER REFERENCES meetings(id), status TEXT DEFAULT 'Proposed',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS action_items (
      id ${id}, title TEXT NOT NULL, description TEXT, assignee_id INTEGER NOT NULL REFERENCES members(id),
      creator_id INTEGER REFERENCES members(id), meeting_id INTEGER REFERENCES meetings(id),
      decision_id INTEGER REFERENCES decisions(id), deadline TEXT, priority TEXT DEFAULT 'Normal',
      status TEXT DEFAULT 'Not started', evidence TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS escalations (
      id ${id}, title TEXT NOT NULL, problem TEXT, situation TEXT, tried TEXT,
      needed TEXT, urgency TEXT, domain TEXT, project_id INTEGER REFERENCES projects(id),
      reporter_id INTEGER NOT NULL REFERENCES members(id), status TEXT DEFAULT 'Open',
      response TEXT, responder_id INTEGER REFERENCES members(id), created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS blockers (
      id ${id}, title TEXT NOT NULL, what TEXT, why TEXT, tried TEXT, help_needed TEXT,
      urgency TEXT, evidence TEXT, task_id INTEGER REFERENCES tasks(id),
      reporter_id INTEGER NOT NULL REFERENCES members(id), status TEXT DEFAULT 'Open',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS components (
      id ${id}, name TEXT NOT NULL, category TEXT, manufacturer TEXT, model TEXT,
      quantity_owned INTEGER NOT NULL DEFAULT 0, quantity_available INTEGER NOT NULL DEFAULT 0,
      quantity_allocated INTEGER NOT NULL DEFAULT 0, quantity_ordered INTEGER NOT NULL DEFAULT 0,
      condition TEXT DEFAULT 'Good', location TEXT, responsible_id INTEGER REFERENCES members(id),
      datasheet TEXT, source TEXT, serial TEXT, notes TEXT, photo TEXT,
      project_id INTEGER REFERENCES projects(id)
    )`,
    `CREATE TABLE IF NOT EXISTS component_requests (
      id ${id}, component_id INTEGER NOT NULL REFERENCES components(id),
      member_id INTEGER NOT NULL REFERENCES members(id), quantity INTEGER NOT NULL,
      project_id INTEGER REFERENCES projects(id), task_id INTEGER REFERENCES tasks(id),
      reason TEXT, status TEXT DEFAULT 'Pending Prajwal''s Review',
      allocated_quantity INTEGER, return_date TEXT, reviewer_note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS inventory_transactions (
      id ${id}, component_id INTEGER NOT NULL REFERENCES components(id),
      member_id INTEGER REFERENCES members(id), kind TEXT NOT NULL,
      quantity INTEGER NOT NULL, note TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS procurements (
      id ${id}, name TEXT NOT NULL, manufacturer TEXT, model TEXT, quantity INTEGER NOT NULL,
      project_id INTEGER REFERENCES projects(id), subsystem TEXT, justification TEXT,
      inventory_note TEXT, datasheet TEXT, product_link TEXT, vendor TEXT,
      unit_price REAL, total_price REAL, required_by TEXT, priority TEXT DEFAULT 'Normal',
      requester_id INTEGER NOT NULL REFERENCES members(id),
      stage TEXT DEFAULT 'Submitted to Prajwal', prajwal_review TEXT, tapaskar_review TEXT,
      final_cost REAL, invoice TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS skills (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id),
      name TEXT NOT NULL, status TEXT DEFAULT 'Self-reported', evidence TEXT,
      project_id INTEGER REFERENCES projects(id), task_id INTEGER REFERENCES tasks(id),
      reviewer_id INTEGER REFERENCES members(id), verified_at TEXT, review_note TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS contributions (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id),
      task_id INTEGER REFERENCES tasks(id), project_id INTEGER REFERENCES projects(id),
      title TEXT NOT NULL, objective TEXT, work TEXT, outcome TEXT, evidence TEXT,
      github_link TEXT, reviewer_id INTEGER REFERENCES members(id), created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS passport_feedback (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id),
      author_id INTEGER NOT NULL REFERENCES members(id), text TEXT NOT NULL, kind TEXT DEFAULT 'feedback',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ledger_sessions (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id),
      project_id INTEGER REFERENCES projects(id), task_id INTEGER REFERENCES tasks(id),
      description TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_minutes INTEGER,
      outcome TEXT, evidence TEXT, status TEXT DEFAULT 'Active'
    )`,
    `CREATE TABLE IF NOT EXISTS notifications (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id), kind TEXT, title TEXT NOT NULL,
      body TEXT, link TEXT, read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS timeline (
      id ${id}, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
      member_id INTEGER REFERENCES members(id), project_id INTEGER REFERENCES projects(id),
      task_id INTEGER REFERENCES tasks(id), ref_type TEXT, ref_id INTEGER, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_log (
      id ${id}, actor_id INTEGER REFERENCES members(id), action TEXT NOT NULL,
      detail TEXT, created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS github_repos (
      id ${id}, member_id INTEGER REFERENCES members(id), full_name TEXT NOT NULL,
      html_url TEXT, description TEXT, is_club INTEGER NOT NULL DEFAULT 0,
      last_synced_at TEXT, UNIQUE(member_id, full_name)
    )`,
    `CREATE TABLE IF NOT EXISTS github_events (
      id ${id}, member_id INTEGER REFERENCES members(id), repo TEXT, kind TEXT,
      title TEXT, url TEXT, delivery_id TEXT UNIQUE, task_key TEXT, task_link_status TEXT DEFAULT 'suggested',
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS resources (
      id ${id}, name TEXT NOT NULL, kind TEXT, location TEXT, status TEXT DEFAULT 'Available',
      instructions TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS reservations (
      id ${id}, resource_id INTEGER NOT NULL REFERENCES resources(id),
      member_id INTEGER NOT NULL REFERENCES members(id), starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL, purpose TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS task_discussions (
      id ${id}, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      member_id INTEGER NOT NULL REFERENCES members(id), body TEXT, audio_path TEXT,
      duration_seconds INTEGER, created_at TEXT NOT NULL
    )`,
    // Personal JARVIS memory — per-user, isolated by member_id. Club
    // operational records and personal conversational memory are
    // separate systems: nothing here is visible to any other member,
    // not even to faculty, leads or admins (enforced in memory.js by
    // always scoping to the authenticated user's own id).
    // jarvis_memories: durable personalization items. category is one
    // of communication | interaction | work | explicit. kind is
    // explicit (the user said it) or inferred (a repeated pattern).
    // Explicit instructions always win over inferred ones.
    `CREATE TABLE IF NOT EXISTS jarvis_memories (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      category TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'inferred',
      key TEXT NOT NULL, value TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.5,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT, last_used_at TEXT,
      use_count INTEGER NOT NULL DEFAULT 0
    )`,
    // jarvis_settings: the user's own memory controls. Defaults are
    // memory on, personality on, temporary mode off.
    `CREATE TABLE IF NOT EXISTS jarvis_settings (
      member_id INTEGER PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
      memory_enabled INTEGER NOT NULL DEFAULT 1,
      personality_enabled INTEGER NOT NULL DEFAULT 1,
      temp_mode INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT
    )`,
    // jarvis_turns: short conversation history (question + answer +
    // topic keywords), kept ONLY so JARVIS can continue a thread
    // ("continue from where we left off with the rover"). This is
    // history, not saved personalization memory — it is shown and
    // cleared separately in Settings, capped at 30 turns per user,
    // and never fed whole into a Gemini call.
    `CREATE TABLE IF NOT EXISTS jarvis_turns (
      id ${id}, member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      question TEXT NOT NULL, answer TEXT NOT NULL, topic TEXT,
      created_at TEXT NOT NULL
    )`,
  ];
  if (isPg) {
    // Postgres: fix the SQLite-only datetime() default in members.
    for (const s of stmts) {
      const fixed = s.replace("DEFAULT (datetime('now'))", 'DEFAULT now()');
      await pool.query(fixed);
    }
  } else {
    for (const s of stmts) sqlite.exec(s);
  }
}

async function query(sql, params = []) {
  if (isPg) {
    const res = await pool.query(sql, params);
    return { rows: res.rows, rowCount: res.rowCount };
  }
  const stmt = sqlite.prepare(translate(sql));
  const p = params.map((v) => (v === undefined ? null : v));
  if (/^\s*SELECT/i.test(sql) || /RETURNING/i.test(sql)) {
    const rows = stmt.all(...p);
    return { rows, rowCount: rows.length };
  }
  const info = stmt.run(...p);
  return { rows: [], rowCount: info.changes, insertId: info.lastInsertRowid };
}

async function get(sql, params = []) {
  const r = await query(sql, params);
  return r.rows[0] || null;
}

async function all(sql, params = []) {
  const r = await query(sql, params);
  return r.rows;
}

function nowIso() { return new Date().toISOString(); }

module.exports = { init, query, get, all, nowIso, isPg };
