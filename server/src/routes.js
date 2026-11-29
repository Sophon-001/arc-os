// ARC OS API routes — every action re-checks the session and the stored
// role server-side. The frontend never grants access by itself.
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { seedRoster, firstNameOf } = require('./seed');
const gh = require('./github');

const router = express.Router();
const { uploadsDir } = require('./uploadsDir');
const upload = multer({ dest: uploadsDir, limits: { fileSize: 20 * 1024 * 1024 } });

function hashPw(pw) { return bcrypt.hashSync(pw, 12); }
// First-name temporary passwords use cost 8 (see seed.js comment):
// cost 12 × 19 names takes ~16 s in pure-JS bcryptjs, past the Vercel
// Hobby 10 s function limit. Real passwords always use hashPw (12).
function hashTempPw(pw) { return bcrypt.hashSync(pw, 8); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function slugify(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

async function actor(req) {
  const token = req.cookies?.arc_session || (req.headers.authorization || '').replace(/^Bearer /, '');
  if (!token) return null;
  const s = await db.get('SELECT * FROM sessions WHERE token=$1 AND expires_at > $2', [token, db.nowIso()]);
  if (!s) return null;
  const m = await db.get('SELECT * FROM members WHERE id=$1', [s.member_id]);
  return m || null;
}
async function requireAuth(req, res, next) {
  req.user = await actor(req);
  if (!req.user) return res.status(401).json({ error: 'Login required' });
  next();
}
function needRank(maxRank) {
  return (req, res, next) => {
    if (req.user.rank > maxRank) return res.status(403).json({ error: 'Not allowed for your role' });
    next();
  };
}
async function notify(memberId, kind, title, body, link) {
  if (!memberId) return;
  await db.query('INSERT INTO notifications (member_id, kind, title, body, link, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [memberId, kind, title, body || '', link || '', db.nowIso()]);
}
async function timeline(kind, title, body, memberId, projectId, taskId) {
  await db.query('INSERT INTO timeline (kind, title, body, member_id, project_id, task_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [kind, title, body || '', memberId || null, projectId || null, taskId || null, db.nowIso()]);
}
async function audit(actorId, action, detail) {
  await db.query('INSERT INTO audit_log (actor_id, action, detail, created_at) VALUES ($1,$2,$3,$4)',
    [actorId, action, detail || '', db.nowIso()]);
}
function publicMember(m) {
  if (!m) return null;
  const { ...rest } = m;
  return rest;
}
function isSuper(u) { return u.role === 'super_admin'; }
function isAdmin2(u) { return u.role === 'admin'; }
function canAdmin(u) { return isSuper(u) || isAdmin2(u); }

// ---------- health / auth status ----------
router.get('/health', (req, res) => res.json({ ok: true, service: 'arc-os', time: db.nowIso() }));
router.get('/auth/status', async (req, res) => {
  await seedRoster();
  const anyPw = await db.get('SELECT COUNT(*) AS c FROM accounts WHERE password_hash IS NOT NULL');
  const count = await db.get('SELECT COUNT(*) AS c FROM members');
  res.json({ setupNeeded: Number(anyPw.c) === 0, accounts: Number(count.c) });
});

// ---------- first-time setup (Lax only, one-time code) ----------
router.post('/auth/bootstrap', async (req, res) => {
  const { name, setupCode, password } = req.body || {};
  if (!name || !setupCode || !password || password.length < 8) return res.status(400).json({ error: 'Name, setup code and a password of at least 8 characters are required' });
  const anyPw = await db.get('SELECT COUNT(*) AS c FROM accounts WHERE password_hash IS NOT NULL');
  if (Number(anyPw.c) > 0) return res.status(403).json({ error: 'Setup is already complete' });
  const code = process.env.ARC_SETUP_CODE;
  if (!code) return res.status(500).json({ error: 'Setup is not available right now. Please try again later.' });
  if (sha256(setupCode) !== sha256(code)) return res.status(403).json({ error: 'Setup code is wrong' });
  const m = await db.get('SELECT * FROM members WHERE LOWER(name)=LOWER($1) OR username=$2', [name, slugify(name)]);
  if (!m) return res.status(404).json({ error: 'No member with that name — check the roster' });
  if (m.role !== 'super_admin') return res.status(403).json({ error: 'First-time setup is not available for this account' });
  await db.query('UPDATE accounts SET password_hash=$1, temp_password_hash=NULL, must_change=0 WHERE member_id=$2', [hashPw(password), m.id]);
  await db.query("DELETE FROM setup WHERE key='setup_code_used'");
  await db.query("INSERT INTO setup (key, value) VALUES ('setup_code_used', $1)", [db.nowIso()]);
  const token = crypto.randomBytes(32).toString('hex');
  await db.query('INSERT INTO sessions (token, member_id, created_at, expires_at) VALUES ($1,$2,$3,$4)',
    [token, m.id, db.nowIso(), new Date(Date.now() + 30 * 24 * 3600e3).toISOString()]);
  res.cookie('arc_session', token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 30 * 24 * 3600e3 });
  await audit(m.id, 'bootstrap', 'First-time setup completed');
  res.json({ ok: true, member: publicMember(m), token });
});

// ---------- login / logout / me ----------
router.post('/auth/login', async (req, res) => {
  const { name, password } = req.body || {};
  if (!name || !password) return res.status(400).json({ error: 'Name and password are required' });
  const m = await db.get('SELECT * FROM members WHERE LOWER(name)=LOWER($1) OR username=$2', [name, slugify(name)]);
  if (!m) return res.status(401).json({ error: 'No account with that name' });
  const acc = await db.get('SELECT * FROM accounts WHERE member_id=$1', [m.id]);
  if (!acc || (!acc.password_hash && !acc.temp_password_hash)) return res.status(401).json({ error: 'Password not set for this account. Please ask for a temporary password.' });
  const ok = (acc.password_hash && bcrypt.compareSync(password, acc.password_hash)) ||
    (acc.temp_password_hash && bcrypt.compareSync(password, acc.temp_password_hash));
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  const mustChange = !!acc.temp_password_hash && !acc.password_hash ? true : !!acc.must_change;
  const token = crypto.randomBytes(32).toString('hex');
  await db.query('INSERT INTO sessions (token, member_id, created_at, expires_at) VALUES ($1,$2,$3,$4)',
    [token, m.id, db.nowIso(), new Date(Date.now() + 30 * 24 * 3600e3).toISOString()]);
  res.cookie('arc_session', token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 30 * 24 * 3600e3 });
  res.json({ ok: true, member: publicMember(m), mustChange, token });
});
router.post('/auth/logout', requireAuth, async (req, res) => {
  const token = req.cookies?.arc_session || (req.headers.authorization || '').replace(/^Bearer /, '');
  if (token) await db.query('DELETE FROM sessions WHERE token=$1', [token]);
  res.clearCookie('arc_session');
  res.json({ ok: true });
});
router.get('/auth/me', requireAuth, (req, res) => res.json({ member: publicMember(req.user) }));
router.post('/auth/change-password', requireAuth, async (req, res) => {
  const { current, next } = req.body || {};
  if (!next || next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  const acc = await db.get('SELECT * FROM accounts WHERE member_id=$1', [req.user.id]);
  const ok = (acc.password_hash && bcrypt.compareSync(current, acc.password_hash)) ||
    (acc.temp_password_hash && bcrypt.compareSync(current, acc.temp_password_hash));
  if (!ok) return res.status(401).json({ error: 'Current password is wrong' });
  await db.query('UPDATE accounts SET password_hash=$1, temp_password_hash=NULL, must_change=0 WHERE member_id=$2', [hashPw(next), req.user.id]);
  await db.query('DELETE FROM sessions WHERE member_id=$1', [req.user.id]);
  res.json({ ok: true, message: 'Password changed — sign in again with the new password' });
});

// ---------- Super Admin: accounts ----------
router.get('/admin/accounts', requireAuth, needRank(1), async (req, res) => {
  const rows = await db.all(`SELECT m.*, (CASE WHEN a.password_hash IS NOT NULL THEN 1 ELSE 0 END) AS has_password,
    a.must_change FROM members m LEFT JOIN accounts a ON a.member_id=m.id ORDER BY m.rank, m.name`);
  res.json({ accounts: rows });
});
router.post('/admin/temp-password', requireAuth, needRank(1), async (req, res) => {
  const { memberId, tempPassword } = req.body || {};
  if (!tempPassword || tempPassword.length < 8) return res.status(400).json({ error: 'Temporary password must be at least 8 characters' });
  const target = await db.get('SELECT * FROM members WHERE id=$1', [memberId]);
  if (!target) return res.status(404).json({ error: 'Member not found' });
  await db.query('UPDATE accounts SET temp_password_hash=$1, must_change=1 WHERE member_id=$2', [hashPw(tempPassword), memberId]);
  await db.query('DELETE FROM sessions WHERE member_id=$1', [memberId]);
  await audit(req.user.id, 'temp_password', `Issued temporary password to ${target.name}`);
  res.json({ ok: true });
});
// ---------- Super Admin: first-name temporary passwords ----------
// Lax only (rank 1). Sets every account that has NOT yet chosen a real
// password to its owner's first name as a one-time temporary password
// (must change on first login). This is the live-database path: the
// seed only sets first-name passwords on a fresh database, so accounts
// seeded before this change need this button to get them. It is also
// how Lax re-issues first-name passwords later. Deliberate, narrow
// exception to the 8-character rule — the server derives the password
// from the roster name itself (firstNameOf), so no arbitrary short
// password can be issued through it. Accounts that already have a real
// password are skipped, never reset. Chidanand (rank 2) gets 403 here.
router.post('/admin/first-name-passwords', requireAuth, needRank(1), async (req, res) => {
  const members = await db.all('SELECT m.id, m.name, m.role, a.password_hash FROM members m LEFT JOIN accounts a ON a.member_id=m.id ORDER BY m.rank, m.name');
  const issued = [];
  const skipped = [];
  for (const m of members) {
    // Never a first-name password for Lax (super_admin) — she sets her
    // own password during first-time setup; also never reset someone
    // who already chose a real password.
    if (m.id === req.user.id || m.role === 'super_admin') { skipped.push(m.name); continue; }
    if (m.password_hash) { skipped.push(m.name); continue; }
    await db.query('UPDATE accounts SET temp_password_hash=$1, must_change=1 WHERE member_id=$2', [hashTempPw(firstNameOf(m.name)), m.id]);
    await db.query('DELETE FROM sessions WHERE member_id=$1', [m.id]);
    issued.push(m.name);
  }
  await audit(req.user.id, 'first_name_passwords', `Issued first-name temporary passwords to ${issued.length} member(s)`);
  res.json({ ok: true, issued, skipped, note: 'Temporary password is each member\'s first name. They must change it on first login.' });
});
router.post('/admin/accounts', requireAuth, needRank(1), async (req, res) => {
  const { name, domain, semester, role } = req.body || {};
  if (!name || !domain) return res.status(400).json({ error: 'Name and domain are required' });
  if (role === 'super_admin' || role === 'admin') return res.status(403).json({ error: 'Admin roles cannot be created here.' });
  const r = await db.query('INSERT INTO members (name, username, domain, semester, role, rank, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [name, slugify(name), domain, semester || '', role || 'member', role === 'lead' ? 5 : 6, db.nowIso()]);
  const id = r.rows[0]?.id ?? r.insertId;
  await db.query('INSERT INTO accounts (member_id) VALUES ($1)', [id]);
  res.json({ ok: true, id });
});
router.post('/admin/member-role', requireAuth, async (req, res) => {
  // Super Admin: any role except giving Admin away. Second Admin: lead/member/faculty/mentor only.
  const { memberId, role } = req.body || {};
  const target = await db.get('SELECT * FROM members WHERE id=$1', [memberId]);
  if (!target) return res.status(404).json({ error: 'Member not found' });
  if (target.id === req.user.id && role !== req.user.role) return res.status(403).json({ error: 'You cannot change your own role' });
  if (isSuper(target)) return res.status(403).json({ error: 'This account cannot be changed.' });
  if (!isSuper(req.user) && (role === 'super_admin' || role === 'admin')) return res.status(403).json({ error: 'You do not have permission to assign admin roles' });
  if (!canAdmin(req.user)) return res.status(403).json({ error: 'Admin only' });
  const rank = { super_admin: 1, admin: 2, faculty: 3, mentor: 4, lead: 5, member: 6 }[role] || 6;
  await db.query('UPDATE members SET role=$1, rank=$2 WHERE id=$3', [role, rank, memberId]);
  await audit(req.user.id, 'role_change', `${target.name} → ${role}`);
  res.json({ ok: true });
});

// ---------- state ----------
router.get('/state', requireAuth, async (req, res) => {
  const [members, projects, tasks, announcements, meetings, decisions, actionItems, components, procurements, resources, reservations, timelineRows, notifications] = await Promise.all([
    db.all('SELECT * FROM members ORDER BY rank, name'),
    db.all('SELECT * FROM projects ORDER BY code'),
    db.all('SELECT * FROM tasks ORDER BY created_at DESC'),
    db.all('SELECT * FROM announcements WHERE status=$1 ORDER BY created_at DESC', ['active']),
    db.all('SELECT * FROM meetings ORDER BY created_at DESC'),
    db.all('SELECT * FROM decisions ORDER BY created_at DESC'),
    db.all('SELECT * FROM action_items ORDER BY created_at DESC'),
    db.all('SELECT * FROM components ORDER BY name'),
    db.all('SELECT * FROM procurements ORDER BY created_at DESC'),
    db.all('SELECT * FROM resources ORDER BY name'),
    db.all('SELECT * FROM reservations ORDER BY starts_at'),
    db.all('SELECT * FROM timeline ORDER BY created_at DESC LIMIT 100'),
    db.all('SELECT * FROM notifications WHERE member_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]),
  ]);
  res.json({ me: publicMember(req.user), members, projects, tasks, announcements, meetings, decisions, actionItems, components, procurements, resources, reservations, timeline: timelineRows, notifications });
});
router.get('/comm', requireAuth, async (req, res) => {
  const u = req.user;
  const anns = await db.all('SELECT * FROM announcements WHERE status=$1 ORDER BY created_at DESC', ['active']);
  const visible = anns.filter((a) => {
    if (a.audience === 'club') return true;
    if (a.audience === 'faculty') return ['faculty', 'mentor', 'super_admin', 'admin'].includes(u.role);
    if (a.audience === 'leads') return ['lead', 'super_admin', 'admin', 'faculty', 'mentor'].includes(u.role);
    if (a.audience === 'members') return true;
    if (a.audience === 'domain') return a.audience_value === u.domain || canAdmin(u) || ['faculty', 'mentor'].includes(u.role);
    return true;
  });
  const [meetings, decisions, actionItems, escalations, acks] = await Promise.all([
    db.all('SELECT * FROM meetings ORDER BY created_at DESC'),
    db.all('SELECT * FROM decisions ORDER BY created_at DESC'),
    db.all('SELECT * FROM action_items WHERE assignee_id=$1 OR creator_id=$2 ORDER BY created_at DESC', [u.id, u.id]),
    db.all('SELECT * FROM escalations ORDER BY created_at DESC'),
    db.all('SELECT * FROM announcement_acks WHERE member_id=$1', [u.id]),
  ]);
  const auditRows = isSuper(u) ? await db.all('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 100') : [];
  res.json({ announcements: visible, meetings, decisions, actionItems, escalations, acks, audit: auditRows });
});
router.get('/work', requireAuth, async (req, res) => {
  const [milestones, discussions, reports, blockers, txns] = await Promise.all([
    db.all('SELECT * FROM milestones ORDER BY id'),
    db.all('SELECT * FROM task_discussions ORDER BY created_at'),
    db.all('SELECT * FROM reports ORDER BY created_at DESC'),
    db.all('SELECT * FROM blockers ORDER BY created_at DESC'),
    db.all('SELECT * FROM inventory_transactions ORDER BY created_at DESC LIMIT 100'),
  ]);
  res.json({ milestones, discussions, reports, blockers, inventoryTransactions: txns });
});
router.get('/passport/:id', requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  const target = await db.get('SELECT * FROM members WHERE id=$1', [id]);
  if (!target) return res.status(404).json({ error: 'Member not found' });
  const allowed = id === req.user.id || canAdmin(req.user) || ['faculty', 'mentor'].includes(req.user.role) ||
    (req.user.role === 'lead' && req.user.domain === target.domain);
  if (!allowed) return res.status(403).json({ error: 'You cannot view this passport' });
  const [skills, contributions, feedback, ghEvents] = await Promise.all([
    db.all('SELECT * FROM skills WHERE member_id=$1 ORDER BY id', [id]),
    db.all('SELECT * FROM contributions WHERE member_id=$1 ORDER BY created_at DESC', [id]),
    db.all('SELECT * FROM passport_feedback WHERE member_id=$1 ORDER BY created_at DESC', [id]),
    db.all('SELECT * FROM github_events WHERE member_id=$1 ORDER BY created_at DESC LIMIT 50', [id]),
  ]);
  res.json({ member: publicMember(target), skills, contributions, feedback, githubEvents: ghEvents });
});
router.get('/search', requireAuth, async (req, res) => {
  const q = `%${(req.query.q || '').toLowerCase()}%`;
  const anns = await db.all('SELECT * FROM announcements WHERE LOWER(title) LIKE $1 OR LOWER(message) LIKE $1', [q]);
  const decs = await db.all('SELECT * FROM decisions WHERE LOWER(title) LIKE $1 OR LOWER(description) LIKE $1', [q]);
  const tasks = await db.all('SELECT * FROM tasks WHERE LOWER(title) LIKE $1 OR LOWER(key) LIKE $1', [q]);
  res.json({ announcements: anns, decisions: decs, tasks });
});

// ---------- announcements ----------
router.post('/announcements', requireAuth, async (req, res) => {
  const { title, message, audience, audienceValue, priority, deadline, links, requireAck } = req.body || {};
  if (!title || !message) return res.status(400).json({ error: 'Title and message are required' });
  if (audience === 'faculty' && !['faculty', 'mentor', 'super_admin', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Faculty-only announcements are Faculty/Admin only' });
  const r = await db.query(`INSERT INTO announcements (title, message, author_id, audience, audience_value, priority, deadline, links, require_ack, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [title, message, req.user.id, audience || 'club', audienceValue || null, priority || 'Normal', deadline || null, links || null, requireAck ? 1 : 0, db.nowIso()]);
  const id = r.rows[0]?.id ?? r.insertId;
  const members = await db.all('SELECT * FROM members');
  for (const m of members) await notify(m.id, 'announcement', title, message.slice(0, 140), '#announcements');
  await timeline('announcement', title, message.slice(0, 200), req.user.id, null, null);
  res.json({ ok: true, id });
});
router.post('/announcements/:id/ack', requireAuth, async (req, res) => {
  const { state } = req.body || {};
  if (!['Read', 'Acknowledged', 'Need Clarification'].includes(state)) return res.status(400).json({ error: 'Invalid acknowledgement state' });
  const ann = await db.get('SELECT * FROM announcements WHERE id=$1', [req.params.id]);
  if (!ann) return res.status(404).json({ error: 'Announcement not found' });
  await db.query(`INSERT INTO announcement_acks (announcement_id, member_id, state, created_at) VALUES ($1,$2,$3,$4)
    ON CONFLICT(announcement_id, member_id) DO UPDATE SET state=excluded.state`,
    [ann.id, req.user.id, state, db.nowIso()]);
  if (state === 'Need Clarification') await notify(ann.author_id, 'announcement', 'Clarification requested', `${req.user.name} needs clarification on "${ann.title}"`, '#announcements');
  res.json({ ok: true });
});
router.post('/announcements/:id/status', requireAuth, async (req, res) => {
  const ann = await db.get('SELECT * FROM announcements WHERE id=$1', [req.params.id]);
  if (!ann) return res.status(404).json({ error: 'Announcement not found' });
  if (ann.author_id !== req.user.id && !canAdmin(req.user)) return res.status(403).json({ error: 'Only the author or an admin' });
  await db.query('UPDATE announcements SET status=$1 WHERE id=$2', [req.body.status, ann.id]);
  res.json({ ok: true });
});

module.exports = router;

// ---------- projects & tasks ----------
router.post('/projects', requireAuth, async (req, res) => {
  if (!canAdmin(req.user) && req.user.role !== 'lead' && req.user.role !== 'faculty') return res.status(403).json({ error: 'Leads and above only' });
  const { code, name, domain, targetDate, budget } = req.body || {};
  if (!code || !name) return res.status(400).json({ error: 'Code and name are required' });
  const r = await db.query('INSERT INTO projects (code, name, domain, lead_id, target_date, budget, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
    [code.toUpperCase(), name, domain || req.user.domain, req.user.id, targetDate || null, budget || null, db.nowIso()]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/tasks', requireAuth, async (req, res) => {
  if (!canAdmin(req.user) && req.user.role !== 'lead' && req.user.role !== 'faculty') return res.status(403).json({ error: 'Only leads and above can assign tasks' });
  const { projectId, title, description, objective, expectedOutput, acceptanceCriteria, referencesText, domain, assigneeId, cadence, priority, dueDate, milestones } = req.body || {};
  if (!title || !assigneeId) return res.status(400).json({ error: 'Title and assignee are required' });
  if (!objective) return res.status(400).json({ error: 'A clear objective is required — vague assignments are not allowed' });
  const count = await db.get('SELECT COUNT(*) AS c FROM tasks');
  const key = `ARC-${(req.body.projectCode || 'GEN').toUpperCase()}-${String(Number(count.c) + 1).padStart(3, '0')}`;
  const r = await db.query(`INSERT INTO tasks (key, project_id, title, description, objective, expected_output, acceptance_criteria, references_text, domain, assignee_id, assigner_id, cadence, priority, due_date, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [key, projectId || null, title, description || '', objective, expectedOutput || '', acceptanceCriteria || '', referencesText || '', domain || req.user.domain, assigneeId, req.user.id, cadence || 'daily', priority || 'Normal', dueDate || null, db.nowIso()]);
  const id = r.rows[0]?.id ?? r.insertId;
  for (const m of (milestones || [])) await db.query('INSERT INTO milestones (task_id, label, day_label) VALUES ($1,$2,$3)', [id, m.label || m, m.day_label || null]);
  await notify(assigneeId, 'task', `New task: ${title}`, `Assigned by ${req.user.name} — ${key}`, '#my-work');
  await timeline('task', `Task assigned: ${title}`, key, req.user.id, projectId || null, id);
  res.json({ ok: true, id, key });
});
router.post('/tasks/:id/status', requireAuth, async (req, res) => {
  const t = await db.get('SELECT * FROM tasks WHERE id=$1', [req.params.id]);
  if (!t) return res.status(404).json({ error: 'Task not found' });
  if (t.assignee_id !== req.user.id && t.assigner_id !== req.user.id && !canAdmin(req.user)) return res.status(403).json({ error: 'Not your task' });
  const { status } = req.body || {};
  if (!['Not started', 'In progress', 'Blocked', 'Submitted', 'Revision requested', 'Completed', 'Reviewed'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
  if (status === 'Completed') return res.status(400).json({ error: 'A task becomes Completed only when a lead approves its report — submit a report instead' });
  await db.query('UPDATE tasks SET status=$1 WHERE id=$2', [status, t.id]);
  res.json({ ok: true });
});
router.post('/tasks/:id/milestone', requireAuth, async (req, res) => {
  const { milestoneId, done } = req.body || {};
  await db.query('UPDATE milestones SET done=$1 WHERE id=$2', [done ? 1 : 0, milestoneId]);
  res.json({ ok: true });
});
router.post('/tasks/:id/discussion', requireAuth, async (req, res) => {
  const t = await db.get('SELECT * FROM tasks WHERE id=$1', [req.params.id]);
  if (!t) return res.status(404).json({ error: 'Task not found' });
  await db.query('INSERT INTO task_discussions (task_id, member_id, body, created_at) VALUES ($1,$2,$3,$4)', [t.id, req.user.id, req.body.body || '', db.nowIso()]);
  const other = t.assignee_id === req.user.id ? t.assigner_id : t.assignee_id;
  await notify(other, 'task', 'Task discussion', `${req.user.name} commented on "${t.title}"`, '#my-work');
  res.json({ ok: true });
});
router.post('/tasks/:id/voice', requireAuth, upload.single('audio'), async (req, res) => {
  const t = await db.get('SELECT * FROM tasks WHERE id=$1', [req.params.id]);
  if (!t || !req.file) return res.status(400).json({ error: 'Task and audio file are required' });
  await db.query('INSERT INTO task_discussions (task_id, member_id, body, audio_path, duration_seconds, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [t.id, req.user.id, '[voice message]', `/uploads/${req.file.filename}`, Number(req.body.duration || 0), db.nowIso()]);
  res.json({ ok: true });
});

// ---------- reports & review (submit never completes a task) ----------
router.post('/reports', requireAuth, async (req, res) => {
  const { taskId, workedOn, completed, learned, failed, blocker, evidence, githubLink, nextStep } = req.body || {};
  const t = await db.get('SELECT * FROM tasks WHERE id=$1', [taskId]);
  if (!t) return res.status(404).json({ error: 'Task not found' });
  if (t.assignee_id !== req.user.id) return res.status(403).json({ error: 'Only the assignee can report on this task' });
  const r = await db.query(`INSERT INTO reports (task_id, member_id, worked_on, completed, learned, failed, blocker, evidence, github_link, next_step, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [taskId, req.user.id, workedOn || '', completed || '', learned || '', failed || '', blocker || '', evidence || '', githubLink || '', nextStep || '', db.nowIso()]);
  await db.query("UPDATE tasks SET status='Submitted' WHERE id=$1", [taskId]);
  await notify(t.assigner_id, 'report', 'Report submitted', `${req.user.name} submitted a report on "${t.title}"`, '#my-work');
  await timeline('report', `Report submitted: ${t.title}`, '', req.user.id, t.project_id, taskId);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/reports/:id/review', requireAuth, async (req, res) => {
  const rep = await db.get('SELECT * FROM reports WHERE id=$1', [req.params.id]);
  if (!rep) return res.status(404).json({ error: 'Report not found' });
  const t = await db.get('SELECT * FROM tasks WHERE id=$1', [rep.task_id]);
  const allowed = t.assigner_id === req.user.id || canAdmin(req.user) || req.user.role === 'faculty' || (req.user.role === 'lead' && req.user.domain === t.domain);
  if (!allowed) return res.status(403).json({ error: 'Only the assigning lead / faculty / admin can review' });
  const { decision, note } = req.body || {};
  if (decision === 'approve') {
    await db.query("UPDATE reports SET status='Approved', review_note=$1, reviewer_id=$2 WHERE id=$3", [note || '', req.user.id, rep.id]);
    await db.query("UPDATE tasks SET status='Completed' WHERE id=$1", [t.id]);
    await db.query(`INSERT INTO contributions (member_id, task_id, project_id, title, objective, work, outcome, evidence, github_link, reviewer_id, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [rep.member_id, t.id, t.project_id, t.title, t.objective, rep.completed, 'Approved by ' + req.user.name, rep.evidence, rep.github_link, req.user.id, db.nowIso()]);
    await notify(rep.member_id, 'report', 'Report approved', `"${t.title}" is complete — recorded in your Engineering Passport`, '#passport');
    await timeline('report', `Report approved: ${t.title}`, '', req.user.id, t.project_id, t.id);
  } else {
    await db.query("UPDATE reports SET status='Changes requested', review_note=$1, reviewer_id=$2 WHERE id=$3", [note || '', req.user.id, rep.id]);
    await db.query("UPDATE tasks SET status='Revision requested' WHERE id=$1", [t.id]);
    await notify(rep.member_id, 'report', 'Corrections requested', note || 'Your lead requested corrections', '#my-work');
  }
  res.json({ ok: true });
});
router.post('/logs', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO logs (member_id, title, attempted, achieved, failed, learned, next_steps, evidence, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [req.user.id, b.title || '', b.attempted || '', b.achieved || '', b.failed || '', b.learned || '', b.nextSteps || '', b.evidence || '', db.nowIso()]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/logs/:id/review', requireAuth, async (req, res) => {
  if (!canAdmin(req.user) && !['lead', 'faculty', 'mentor'].includes(req.user.role)) return res.status(403).json({ error: 'Reviewers only' });
  await db.query('UPDATE logs SET status=$1, reviewer_id=$2 WHERE id=$3', [req.body.status || 'Approved', req.user.id, req.params.id]);
  res.json({ ok: true });
});

// ---------- blockers / escalations ----------
router.post('/blockers', requireAuth, async (req, res) => {
  const b = req.body || {};
  if (!b.title) return res.status(400).json({ error: 'What is blocked?' });
  const r = await db.query(`INSERT INTO blockers (title, what, why, tried, help_needed, urgency, evidence, task_id, reporter_id, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [b.title, b.what || '', b.why || '', b.tried || '', b.helpNeeded || '', b.urgency || 'Normal', b.evidence || '', b.taskId || null, req.user.id, db.nowIso()]);
  if (b.taskId) await db.query("UPDATE tasks SET status='Blocked' WHERE id=$1", [b.taskId]);
  const leads = await db.all("SELECT * FROM members WHERE role='lead' AND domain=$1", [req.user.domain]);
  for (const l of leads) await notify(l.id, 'blocker', `Blocker: ${b.title}`, `${req.user.name} is blocked`, '#my-work');
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/blockers/:id/resolve', requireAuth, async (req, res) => {
  await db.query("UPDATE blockers SET status='Resolved' WHERE id=$1", [req.params.id]);
  res.json({ ok: true });
});
router.post('/escalations', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO escalations (title, problem, situation, tried, needed, urgency, domain, project_id, reporter_id, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [b.title || b.problem || 'Escalation', b.problem || '', b.situation || '', b.tried || '', b.needed || '', b.urgency || 'Normal', b.domain || req.user.domain, b.projectId || null, req.user.id, db.nowIso()]);
  const fac = await db.all("SELECT * FROM members WHERE role IN ('faculty','mentor','super_admin','admin')");
  for (const f of fac) await notify(f.id, 'escalation', 'Escalation from a lead', `${req.user.name}: ${b.problem || ''}`.slice(0, 140), '#comm');
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/escalations/:id/respond', requireAuth, async (req, res) => {
  if (!['faculty', 'mentor', 'super_admin', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Faculty/Admin only' });
  await db.query('UPDATE escalations SET response=$1, responder_id=$2, status=$3 WHERE id=$4', [req.body.response || '', req.user.id, req.body.status || 'Responded', req.params.id]);
  res.json({ ok: true });
});

// ---------- meetings / decisions / action items ----------
router.post('/meetings', requireAuth, async (req, res) => {
  if (!['faculty', 'mentor', 'lead', 'super_admin', 'admin'].includes(req.user.role)) return res.status(403).json({ error: 'Faculty and leads only' });
  const b = req.body || {};
  if (!b.title || !b.purpose || !b.expectedOutcome) return res.status(400).json({ error: 'Title, purpose and expected outcome are all required — a vague title alone is rejected' });
  const r = await db.query(`INSERT INTO meetings (title, purpose, expected_outcome, category, organizer_id, domain, project_id, kind, scheduled_at, meet_link, response_deadline, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [b.title, b.purpose, b.expectedOutcome, b.category || 'Project Meeting', req.user.id, b.domain || req.user.domain, b.projectId || null, b.kind || 'async', b.scheduledAt || null, b.meetLink || null, b.responseDeadline || null, db.nowIso()]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/meetings/:id/agenda', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO agenda_items (meeting_id, topic, background, question, support_links, responsible_id, response_deadline, time_limit_minutes)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [req.params.id, b.topic, b.background || '', b.question || '', b.supportLinks || '', b.responsibleId || null, b.responseDeadline || null, b.timeLimitMinutes || null]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/agenda/:id/respond', requireAuth, async (req, res) => {
  await db.query('INSERT INTO agenda_responses (agenda_id, member_id, stance, response, created_at) VALUES ($1,$2,$3,$4,$5)',
    [req.params.id, req.user.id, req.body.stance || 'Response', req.body.response || '', db.nowIso()]);
  res.json({ ok: true });
});
router.post('/agenda/:id/resolution', requireAuth, async (req, res) => {
  await db.query('UPDATE agenda_items SET resolution=$1 WHERE id=$2', [req.body.resolution, req.params.id]);
  res.json({ ok: true });
});
router.post('/meetings/:id/update', requireAuth, async (req, res) => {
  const m = await db.get('SELECT * FROM meetings WHERE id=$1', [req.params.id]);
  if (!m) return res.status(404).json({ error: 'Meeting not found' });
  if (m.organizer_id !== req.user.id && !canAdmin(req.user) && req.user.role !== 'faculty') return res.status(403).json({ error: 'Organizer / Faculty / Admin only' });
  if (req.body.minutes !== undefined) await db.query('UPDATE meetings SET minutes=$1, minutes_status=$2 WHERE id=$3', [req.body.minutes, req.body.minutesStatus || 'draft', m.id]);
  if (req.body.status) await db.query('UPDATE meetings SET status=$1 WHERE id=$2', [req.body.status, m.id]);
  res.json({ ok: true });
});
router.post('/decisions', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO decisions (title, description, context, alternatives, choice_text, reasoning, evidence, owner_id, domain, project_id, meeting_id, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [b.title, b.description || '', b.context || '', b.alternatives || '', b.choice || '', b.reasoning || '', b.evidence || '', req.user.id, b.domain || req.user.domain, b.projectId || null, b.meetingId || null, db.nowIso()]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/decisions/:id/status', requireAuth, async (req, res) => {
  const d = await db.get('SELECT * FROM decisions WHERE id=$1', [req.params.id]);
  if (!d) return res.status(404).json({ error: 'Decision not found' });
  if (['Approved', 'Rejected'].includes(req.body.status) && !['faculty', 'mentor', 'super_admin', 'admin'].includes(req.user.role)) {
    // A member/lead asking for approval stores it as Proposed, never Approved.
    await db.query("UPDATE decisions SET status='Proposed' WHERE id=$1", [d.id]);
    return res.json({ ok: true, storedAs: 'Proposed', note: 'Approval is Faculty/Admin only — stored as Proposed' });
  }
  await db.query('UPDATE decisions SET status=$1, approver_id=$2 WHERE id=$3', [req.body.status, req.user.id, d.id]);
  res.json({ ok: true });
});
router.post('/action-items', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO action_items (title, description, assignee_id, creator_id, meeting_id, decision_id, deadline, priority, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [b.title, b.description || '', b.assigneeId, req.user.id, b.meetingId || null, b.decisionId || null, b.deadline || null, b.priority || 'Normal', db.nowIso()]);
  await notify(b.assigneeId, 'action', `Action item: ${b.title}`, b.description || '', '#comm');
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/action-items/:id', requireAuth, async (req, res) => {
  await db.query('UPDATE action_items SET status=$1, evidence=$2 WHERE id=$3', [req.body.status || 'In progress', req.body.evidence || null, req.params.id]);
  res.json({ ok: true });
});
router.get('/meeting-intelligence/:id', requireAuth, async (req, res) => {
  const items = await db.all('SELECT * FROM agenda_items WHERE meeting_id=$1', [req.params.id]);
  const out = [];
  for (const it of items) {
    const rs = await db.all('SELECT * FROM agenda_responses WHERE agenda_id=$1', [it.id]);
    const agree = rs.filter((r) => r.stance === 'Agree').length;
    const disagree = rs.filter((r) => r.stance === 'Disagree').length;
    out.push({ item: it, responses: rs.length, agree, disagree,
      suggestion: disagree > 0 ? 'Hold a short live meeting' : rs.length === 0 ? 'No responses yet — defer until evidence arrives' : 'Resolve asynchronously' });
  }
  res.json({ items: out });
});

// ---------- inventory / components ----------
router.post('/components', requireAuth, async (req, res) => {
  if (!canAdmin(req.user) && req.user.role !== 'lead') return res.status(403).json({ error: 'Leads and above only' });
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: 'Component name is required' });
  const r = await db.query(`INSERT INTO components (name, category, manufacturer, model, quantity_owned, quantity_available, quantity_allocated, quantity_ordered, condition, location, responsible_id, datasheet, source, serial, notes, project_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [b.name, b.category || '', b.manufacturer || '', b.model || '', b.quantityOwned || 0, b.quantityAvailable ?? b.quantityOwned ?? 0, 0, 0, b.condition || 'Good', b.location || '', req.user.id, b.datasheet || '', b.source || '', b.serial || '', b.notes || '', b.projectId || null]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/component-requests', requireAuth, async (req, res) => {
  const b = req.body || {};
  const c = await db.get('SELECT * FROM components WHERE id=$1', [b.componentId]);
  if (!c) return res.status(404).json({ error: 'Component not found' });
  const r = await db.query(`INSERT INTO component_requests (component_id, member_id, quantity, project_id, task_id, reason, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [c.id, req.user.id, b.quantity || 1, b.projectId || null, b.taskId || null, b.reason || '', db.nowIso()]);
  const prajwal = await db.get("SELECT * FROM members WHERE name='Prajwal'");
  if (prajwal) await notify(prajwal.id, 'component', `Component request: ${c.name}`, `${req.user.name} requested ${b.quantity || 1} × ${c.name}`, '#inventory');
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId, warning: c.quantity_available < (b.quantity || 1) ? `Only ${c.quantity_available} available in inventory` : null });
});
router.post('/component-requests/:id/review', requireAuth, async (req, res) => {
  // Prajwal or Admin only — routine allocation is not the faculty mentor's job.
  if (!(req.user.name === 'Prajwal' || canAdmin(req.user))) return res.status(403).json({ error: 'Prajwal or Admin only' });
  const cr = await db.get('SELECT * FROM component_requests WHERE id=$1', [req.params.id]);
  if (!cr) return res.status(404).json({ error: 'Request not found' });
  const { decision, allocatedQuantity, note, returnDate } = req.body || {};
  if (decision === 'approve') {
    const qty = allocatedQuantity ?? cr.quantity;
    const c = await db.get('SELECT * FROM components WHERE id=$1', [cr.component_id]);
    if (c.quantity_available < qty) return res.status(400).json({ error: `Only ${c.quantity_available} available — approve a smaller quantity or mark unavailable` });
    await db.query('UPDATE components SET quantity_available=quantity_available-$1, quantity_allocated=quantity_allocated+$1 WHERE id=$2', [qty, c.id]);
    await db.query("UPDATE component_requests SET status='Allocated', allocated_quantity=$1, reviewer_note=$2, return_date=$3 WHERE id=$4", [qty, note || '', returnDate || null, cr.id]);
    await db.query("INSERT INTO inventory_transactions (component_id, member_id, kind, quantity, note, created_at) VALUES ($1,$2,'Issue',$3,$4,$5)", [c.id, cr.member_id, qty, 'Allocated to ' + cr.member_id, db.nowIso()]);
    await notify(cr.member_id, 'component', 'Component allocated', `${c.name} × ${qty} allocated to you`, '#inventory');
  } else if (decision === 'reject') {
    await db.query("UPDATE component_requests SET status='Rejected', reviewer_note=$1 WHERE id=$2", [note || '', cr.id]);
    await notify(cr.member_id, 'component', 'Component request rejected', note || '', '#inventory');
  } else {
    await db.query("UPDATE component_requests SET status='Clarification requested', reviewer_note=$1 WHERE id=$2", [note || '', cr.id]);
  }
  res.json({ ok: true });
});
router.post('/component-requests/:id/return', requireAuth, async (req, res) => {
  const cr = await db.get('SELECT * FROM component_requests WHERE id=$1', [req.params.id]);
  if (!cr || cr.status !== 'Allocated') return res.status(400).json({ error: 'Only an allocated request can be returned' });
  const qty = cr.allocated_quantity || cr.quantity;
  const condition = req.body.condition || 'Good';
  await db.query('UPDATE components SET quantity_allocated=quantity_allocated-$1, quantity_available=quantity_available+$2 WHERE id=$3',
    [qty, condition === 'Good' ? qty : 0, cr.component_id]);
  if (condition !== 'Good') await db.query('UPDATE components SET condition=$1 WHERE id=$2', [condition, cr.component_id]);
  await db.query("UPDATE component_requests SET status='Returned' WHERE id=$1", [cr.id]);
  await db.query("INSERT INTO inventory_transactions (component_id, member_id, kind, quantity, note, created_at) VALUES ($1,$2,'Return',$3,$4,$5)", [cr.component_id, req.user.id, qty, 'Condition: ' + condition, db.nowIso()]);
  res.json({ ok: true });
});
router.post('/inventory-transactions', requireAuth, async (req, res) => {
  const { componentId, kind, quantity, note } = req.body || {};
  const c = await db.get('SELECT * FROM components WHERE id=$1', [componentId]);
  if (!c) return res.status(404).json({ error: 'Component not found' });
  await db.query('INSERT INTO inventory_transactions (component_id, member_id, kind, quantity, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [componentId, req.user.id, kind, quantity || 1, note || '', db.nowIso()]);
  res.json({ ok: true });
});

// ---------- procurement: Member/Lead -> Prajwal -> Tapaskar Sir ----------
router.post('/procurements', requireAuth, async (req, res) => {
  const b = req.body || {};
  if (!b.name || !b.quantity || !b.justification) return res.status(400).json({ error: 'Component, quantity and technical justification are required' });
  const similar = await db.all('SELECT * FROM components WHERE LOWER(name) LIKE $1', [`%${b.name.toLowerCase()}%`]);
  const r = await db.query(`INSERT INTO procurements (name, manufacturer, model, quantity, project_id, subsystem, justification, inventory_note, datasheet, product_link, vendor, unit_price, total_price, required_by, priority, requester_id, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [b.name, b.manufacturer || '', b.model || '', b.quantity, b.projectId || null, b.subsystem || '', b.justification, b.inventoryNote || '', b.datasheet || '', b.productLink || '', b.vendor || '', b.unitPrice || null, b.totalPrice || null, b.requiredBy || null, b.priority || 'Normal', req.user.id, db.nowIso()]);
  const prajwal = await db.get("SELECT * FROM members WHERE name='Prajwal'");
  if (prajwal) await notify(prajwal.id, 'procurement', `Procurement: ${b.name}`, `${req.user.name} submitted a purchase request`, '#procurement');
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId, inventoryWarning: similar.length ? `Similar component already in inventory: ${similar.map((s) => s.name).join(', ')} — check before buying` : null });
});
router.post('/procurements/:id/prajwal', requireAuth, async (req, res) => {
  if (!(req.user.name === 'Prajwal' || canAdmin(req.user))) return res.status(403).json({ error: 'Prajwal or Admin only' });
  const p = await db.get('SELECT * FROM procurements WHERE id=$1', [req.params.id]);
  if (!p) return res.status(404).json({ error: 'Request not found' });
  const { action, note, quantity, requesterConfirmed } = req.body || {};
  if (action === 'forward') {
    await db.query("UPDATE procurements SET stage='Forwarded to Tapaskar Sir', prajwal_review=$1 WHERE id=$2", [note || '', p.id]);
    const tap = await db.get("SELECT * FROM members WHERE name LIKE 'Dr Rakesh%'");
    if (tap) await notify(tap.id, 'procurement', `Procurement forwarded: ${p.name}`, 'Prajwal forwarded a request for your review', '#procurement');
  } else if (action === 'clarification') {
    await db.query("UPDATE procurements SET stage='Returned for Clarification', prajwal_review=$1 WHERE id=$2", [note || '', p.id]);
    await notify(p.requester_id, 'procurement', 'Procurement clarification requested', note || '', '#procurement');
  } else if (action === 'change-quantity') {
    if (!requesterConfirmed) return res.status(400).json({ error: 'Quantity can only change with the requester’s recorded confirmation' });
    await db.query('UPDATE procurements SET quantity=$1, total_price=unit_price*$1 WHERE id=$2', [quantity, p.id]);
  } else {
    await db.query("UPDATE procurements SET stage='Under Prajwal''s Review', prajwal_review=$1 WHERE id=$2", [note || '', p.id]);
  }
  res.json({ ok: true });
});
router.post('/procurements/:id/tapaskar', requireAuth, async (req, res) => {
  if (!(req.user.name.startsWith('Dr Rakesh') || canAdmin(req.user))) return res.status(403).json({ error: 'Tapaskar Sir or Admin only' });
  const p = await db.get('SELECT * FROM procurements WHERE id=$1', [req.params.id]);
  if (!p) return res.status(404).json({ error: 'Request not found' });
  const { action, note, finalCost } = req.body || {};
  const stageMap = { approve: 'Approved', reject: 'Rejected', clarification: 'Returned for Clarification', return: 'Returned to Prajwal', quotation: 'Awaiting Approval', ordered: 'Ordered', received: 'Received', closed: 'Closed' };
  const stage = stageMap[action] || 'Awaiting Approval';
  await db.query('UPDATE procurements SET stage=$1, tapaskar_review=$2, final_cost=$3 WHERE id=$4', [stage, note || '', finalCost ?? p.final_cost, p.id]);
  await notify(p.requester_id, 'procurement', `Procurement ${stage}: ${p.name}`, note || '', '#procurement');
  await audit(req.user.id, 'procurement_' + action, `${p.name} → ${stage}`);
  res.json({ ok: true, stage });
});
router.post('/procurements/:id/receive-inventory', requireAuth, async (req, res) => {
  const p = await db.get('SELECT * FROM procurements WHERE id=$1', [req.params.id]);
  if (!p || p.stage !== 'Received') return res.status(400).json({ error: 'Only a Received procurement can be stocked into inventory — approval alone does not add stock' });
  const b = req.body || {};
  const r = await db.query(`INSERT INTO components (name, manufacturer, model, quantity_owned, quantity_available, condition, location, datasheet, source, project_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [p.name, p.manufacturer, p.model, b.quantity || p.quantity, b.quantity || p.quantity, b.condition || 'Good', b.location || '', p.datasheet, 'Procurement: ' + p.name, p.project_id]);
  res.json({ ok: true, componentId: r.rows[0]?.id ?? r.insertId });
});

// ---------- passport / skills ----------
router.post('/skills', requireAuth, async (req, res) => {
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: 'Skill name is required' });
  const r = await db.query('INSERT INTO skills (member_id, name, status, evidence, project_id, task_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [req.user.id, b.name, b.status || 'Self-reported', b.evidence || '', b.projectId || null, b.taskId || null]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/skills/:id/verify', requireAuth, async (req, res) => {
  const s = await db.get('SELECT * FROM skills WHERE id=$1', [req.params.id]);
  if (!s) return res.status(404).json({ error: 'Skill not found' });
  const target = await db.get('SELECT * FROM members WHERE id=$1', [s.member_id]);
  const allowed = canAdmin(req.user) || req.user.role === 'faculty' || (req.user.role === 'lead' && req.user.domain === target.domain);
  if (!allowed) return res.status(403).json({ error: 'Only a lead of that domain, faculty or admin can verify a skill' });
  await db.query("UPDATE skills SET status='Verified', reviewer_id=$1, verified_at=$2, review_note=$3 WHERE id=$4", [req.user.id, db.nowIso(), req.body.note || '', s.id]);
  await notify(s.member_id, 'passport', `Skill verified: ${s.name}`, `Verified by ${req.user.name} from actual evidence`, '#passport');
  res.json({ ok: true });
});
router.post('/skills/:id/request-evidence', requireAuth, async (req, res) => {
  await db.query("UPDATE skills SET status='In progress', review_note=$1 WHERE id=$2", [req.body.note || 'More evidence requested', req.params.id]);
  res.json({ ok: true });
});
router.post('/passport-feedback', requireAuth, async (req, res) => {
  if (!canAdmin(req.user) && !['lead', 'faculty', 'mentor'].includes(req.user.role)) return res.status(403).json({ error: 'Leads / faculty / admin only' });
  await db.query('INSERT INTO passport_feedback (member_id, author_id, text, kind, created_at) VALUES ($1,$2,$3,$4,$5)',
    [req.body.memberId, req.user.id, req.body.text, req.body.kind || 'feedback', db.nowIso()]);
  res.json({ ok: true });
});
router.post('/members/:id/photo', requireAuth, upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Photo file is required' });
  const target = await db.get('SELECT * FROM members WHERE id=$1', [req.params.id]);
  if (!target) return res.status(404).json({ error: 'Member not found' });
  const allowed = Number(req.params.id) === req.user.id || canAdmin(req.user) || req.user.role === 'lead' || req.user.role === 'faculty';
  if (!allowed) return res.status(403).json({ error: 'Not allowed' });
  // Identity is assigned by the uploader (who selects the member), never guessed from the image.
  await db.query('UPDATE members SET photo=$1 WHERE id=$2', [`/uploads/${req.file.filename}`, target.id]);
  res.json({ ok: true, photo: `/uploads/${req.file.filename}` });
});

// ---------- time ledger ----------
router.post('/ledger/start', requireAuth, async (req, res) => {
  const b = req.body || {};
  const r = await db.query(`INSERT INTO ledger_sessions (member_id, project_id, task_id, description, started_at, status)
    VALUES ($1,$2,$3,$4,$5,'Active') RETURNING id`,
    [req.user.id, b.projectId || null, b.taskId || null, b.description || '', db.nowIso()]);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/ledger/:id/stop', requireAuth, async (req, res) => {
  const s = await db.get('SELECT * FROM ledger_sessions WHERE id=$1', [req.params.id]);
  if (!s || s.member_id !== req.user.id) return res.status(403).json({ error: 'Not your session' });
  const mins = Math.round((Date.now() - new Date(s.started_at).getTime()) / 60000);
  await db.query("UPDATE ledger_sessions SET ended_at=$1, duration_minutes=$2, outcome=$3, evidence=$4, status='Submitted' WHERE id=$5",
    [db.nowIso(), mins, req.body.outcome || '', req.body.evidence || '', s.id]);
  res.json({ ok: true, durationMinutes: mins });
});

// ---------- GitHub (public sync — honest, no fabricated activity) ----------
router.post('/github/link-public', requireAuth, async (req, res) => {
  const { username } = req.body || {};
  if (!username) return res.status(400).json({ error: 'GitHub username is required' });
  try {
    const u = await gh.verifyUser(username);
    await db.query('UPDATE members SET github_username=$1, github_id=$2, github_avatar=$3, github_status=$4 WHERE id=$5',
      [u.username, u.github_id, u.avatar, 'public-linked', req.user.id]);
    res.json({ ok: true, status: 'public-linked', github: u });
  } catch (e) { res.status(502).json({ error: 'GitHub lookup failed: ' + e.message }); }
});
router.post('/github/sync', requireAuth, async (req, res) => {
  const memberId = req.body.memberId || req.user.id;
  if (memberId !== req.user.id && !canAdmin(req.user)) return res.status(403).json({ error: 'Only the member or an admin' });
  const m = await db.get('SELECT * FROM members WHERE id=$1', [memberId]);
  if (!m || !m.github_username) return res.status(400).json({ error: 'No GitHub username linked for this member' });
  try {
    const repos = await gh.listRepos(m.github_username);
    const events = await gh.publicEvents(m.github_username);
    let stored = 0;
    for (const repo of repos) {
      await db.query(`INSERT INTO github_repos (member_id, full_name, html_url, description, last_synced_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT(member_id, full_name) DO UPDATE SET html_url=excluded.html_url, description=excluded.description, last_synced_at=excluded.last_synced_at`,
        [m.id, repo.full_name, repo.html_url, repo.description || '', db.nowIso()]);
    }
    for (const ev of events) {
      const r = await db.query(`INSERT INTO github_events (member_id, repo, kind, title, url, delivery_id, created_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(delivery_id) DO NOTHING RETURNING id`,
        [m.id, ev.repo?.name || '', ev.type, `${ev.type} in ${ev.repo?.name || ''}`, `https://github.com/${ev.repo?.name || ''}`, String(ev.id), ev.created_at || db.nowIso()]);
      if (r.rows.length) stored++;
    }
    await db.query('UPDATE members SET github_status=$1 WHERE id=$2', ['public-linked', m.id]);
    res.json({ ok: true, repos: repos.length, events: events.length, stored });
  } catch (e) { res.status(502).json({ error: 'GitHub sync failed: ' + e.message }); }
});
router.post('/github/disconnect', requireAuth, async (req, res) => {
  await db.query("UPDATE members SET github_username=NULL, github_id=NULL, github_avatar=NULL, github_status='disconnected' WHERE id=$1", [req.user.id]);
  res.json({ ok: true });
});
router.get('/github/lookup', requireAuth, async (req, res) => {
  const { user, repo } = req.query;
  try {
    if (repo) { const r = await gh.gh(`/repos/${repo}`); return res.json({ repo: r }); }
    const u = await gh.verifyUser(user);
    res.json({ user: u });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
router.get('/github/oauth-start', (req, res) => {
  if (!process.env.GITHUB_CLIENT_ID) return res.json({ configured: false, message: 'GitHub sign-in is not set up yet. Public-profile sync still works.' });
  res.json({ configured: true, clientId: process.env.GITHUB_CLIENT_ID });
});

// ---------- Mission Control add-on (Members & Leads only) ----------
// Chidanand's ARC-club site (https://chidanand26.github.io/ARC-club/) is a
// public static GitHub Pages site: 8 core learning paths, 7 domain tracks,
// the MicroDuck 8-week roadmap, 7 domain teams, daily log / streak, and the
// semester plan. Its content lives in that repo's frontend/data.json and is
// fetched client-side by its own app.js — viewing it needs no backend, and
// ARC OS does not copy its content or its login. This endpoint is the
// server-side gate for surfacing it inside ARC OS: only Members and Leads
// (plus the two admin accounts, who are also members/leads in their
// domains) may open it here. Faculty and Mentor get 403 — the tab is also
// hidden for them in the frontend, but the frontend never grants access
// by itself. Note: the site itself is public, so the gate controls what
// ARC OS shows, not who can open the public link directly.
const MISSION_CONTROL_URL = 'https://chidanand26.github.io/ARC-club/';
const MC_DATA_URL = process.env.MISSION_CONTROL_DATA_URL || 'https://chidanand26.github.io/ARC-club/data.json';
function canSeeMissionControl(u) {
  return ['member', 'lead', 'super_admin', 'admin'].includes(u.role);
}
// Learning is personalised by domain (Lax, 2026-11-29): a member sees
// ONLY their own domain's learning path. Teams, members and everybody's
// work stay visible to everyone — this filtering is for learning only.
// The club site's public data.json has one domainPaths entry per
// domain, so the server fetches it and returns only the entry matching
// the signed-in user's domain, plus the core paths shared by every
// member. The full site is never embedded (its iframe would show all
// domains at once); it is linked, labelled as the full club site.
// Fetched live and cached 10 minutes; if the club site cannot be
// reached, the endpoint still answers with the track name only.
const MC_DOMAIN_KEYWORDS = {
  'Mechanical Design and CAD': 'mechanical',
  'Electronics and Embedded Systems': 'electronics',
  'Control Systems and Mechatronics': 'control',
  'Perception': 'perception',
  'AI and ML': 'ai',
  'ROS, Simulation and Digital Twin': 'ros',
  'Drones and Autonomous Navigation': 'navigation',
};
function mcDomainMatch(entryDomain, userDomain) {
  const kw = MC_DOMAIN_KEYWORDS[userDomain];
  const e = String(entryDomain || '').toLowerCase();
  if (kw) return e.includes(kw);
  return e === String(userDomain || '').toLowerCase();
}
let mcCache = null, mcCacheAt = 0;
async function mcLoadData() {
  if (mcCache && Date.now() - mcCacheAt < 10 * 60 * 1000) return mcCache;
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(MC_DATA_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error('club site returned ' + res.status);
    const data = await res.json();
    mcCache = data; mcCacheAt = Date.now();
    return data;
  } finally { clearTimeout(to); }
}
router.get('/mission-control', requireAuth, async (req, res) => {
  if (!canSeeMissionControl(req.user)) return res.status(403).json({ error: 'Mission Control is for Members and Leads only' });
  const domain = req.user.domain;
  let data = null;
  try { data = await mcLoadData(); } catch (_) { data = null; }
  const track = data && Array.isArray(data.domainPaths)
    ? data.domainPaths.find((p) => mcDomainMatch(p.domain, domain)) : null;
  const corePaths = data && Array.isArray(data.coreLevels)
    ? data.coreLevels.map((c) => ({ level: c.level, title: c.title, name: c.name, url: c.url, note: c.note })) : [];
  res.json({
    ok: true,
    url: MISSION_CONTROL_URL,
    repo: 'https://github.com/Chidanand26/ARC-club',
    title: 'ARC · Mission Control',
    summary: `Learning for your domain — ${domain}. Only your domain's learning is shown here.`,
    domain,
    live: !!data,
    domainTrack: track ? {
      domain: track.domain, slug: track.slug || '', note: track.note || '', startHere: track.startHere || '',
      resources: (track.resources || []).map((r) => ({ title: r.title, provider: r.provider || '', url: r.url, level: r.level || '', cost: r.cost || '', why: r.why || '' })),
    } : null,
    corePaths,
    contents: [
      `Your domain learning path — ${track ? track.domain : domain}`,
      'Eight core learning paths every member works through',
    ],
  });
});

// ---------- Intelligence Core (rule-based, grounded in real records only) ----------
router.get('/intelligence', requireAuth, async (req, res) => {
  const tasks = await db.all('SELECT * FROM tasks');
  const blockers = await db.all("SELECT * FROM blockers WHERE status='Open'");
  const comps = await db.all('SELECT * FROM components');
  const procs = await db.all('SELECT * FROM procurements');
  const findings = [];
  for (const t of tasks.filter((x) => x.status === 'Blocked')) findings.push({ type: 'blocker', text: `Task ${t.key} "${t.title}" is Blocked`, ref: t.key });
  for (const t of tasks.filter((x) => x.due_date && new Date(x.due_date) < new Date() && !['Completed', 'Reviewed'].includes(x.status))) findings.push({ type: 'overdue', text: `Task ${t.key} "${t.title}" is overdue`, ref: t.key });
  for (const b of blockers) findings.push({ type: 'blocker', text: `Open blocker: ${b.title}`, ref: null });
  for (const c of comps.filter((x) => x.quantity_available === 0)) findings.push({ type: 'stock', text: `Out of stock: ${c.name}`, ref: null });
  const dupes = {};
  for (const p of procs) dupes[p.name.toLowerCase()] = (dupes[p.name.toLowerCase()] || 0) + 1;
  for (const [n, c] of Object.entries(dupes)) if (c > 1) findings.push({ type: 'duplicate', text: `Duplicate procurement requests for "${n}" (${c})`, ref: null });
  res.json({ findings, summary: findings.length ? `${findings.length} item(s) need attention.` : 'No blockers, overdue tasks, stock-outs or duplicate purchases found.' });
});
router.post('/ask', requireAuth, async (req, res) => {
  // JARVIS Club Data Intelligence — the whole engine lives in jarvis.js.
  // It queries only the existing database, enforces permissions
  // server-side, and never fabricates data that is not recorded.
  const { askArc } = require('./jarvis');
  const mem = require('./memory');
  try {
    const settings = await mem.getSettings(req.user.id);
    const temp = req.body.temp === true || settings.tempMode;
    const memOn = settings.memoryEnabled && !temp;
    const out = await askArc(req.user, req.body.question || '');
    // Conversational layer, VOICE ONLY: when the question came from
    // voice (wake word or Talk to ARC), Gemini rephrases the grounded
    // record answer into natural spoken JARVIS English. Gemini never
    // generates facts — it only rephrases out.answer. With no
    // GEMINI_API_KEY set, or if the call fails, the record answer is
    // served unchanged (conversational: false). Typed questions skip
    // this and stay exactly as the engine wrote them. Navigation
    // (nav / direct / links) is never touched by the rephrase.
    // Personalization: the rephrase also receives this user's own
    // saved memory/personality block (style only — never facts), and
    // a formal tone for official business. No memory → no block.
    if (req.body.voice === true) {
      const { rephraseWithGemini } = require('./gemini');
      const firstName = String(req.user.name || '').replace(/^Dr\s+/i, '').split(' ')[0];
      const persona = (settings.personalityEnabled && !temp)
        ? await mem.personaBlock(req.user.id, req.body.question || '') : '';
      const spoken = await rephraseWithGemini({ question: req.body.question || '', recordAnswer: out.answer, firstName, domain: req.user.domain, persona });
      if (spoken) { out.answer = spoken; out.conversational = true; }
      else out.conversational = false;
    }
    // Personal memory learning — cheap, synchronous parts only, so
    // the answer is not delayed. Gemini extraction (slow, optional)
    // runs after the response, fire-and-forget.
    const forgetAll = mem.parseForget(req.body.question || '')?.scope === 'all';
    if (memOn && !forgetAll) {
      await mem.recordTurn(req.user.id, req.body.question || '', out.answer).catch(() => {});
      // Pattern learning must not fire on memory commands themselves
      // ("remember this: always explain code..." is already stored
      // explicitly — learning it again as a weak inferred pattern
      // would duplicate it, and a correction sentence would bump the
      // very pattern it contradicts).
      if (!mem.isMemoryCommand(req.body.question || '')) {
        await mem.notePattern(req.user.id, req.body.question || '').catch(() => {});
      }
      setImmediate(() => { mem.extractWithGemini(req.user.id, req.body.question || '', out.answer).catch(() => {}); });
    }
    res.json(out);
  } catch (e) {
    res.status(500).json({ answer: 'I could not read the club records just now. Please try again.' });
  }
});

// ---------- Personal JARVIS memory — the user's OWN data only ----------
// Every endpoint here scopes to req.user.id. There is no memberId
// parameter and no role bypass: a faculty member, a lead, or an
// admin asking for someone else's memory gets only their own —
// there is simply no route that returns another member's memory.
router.get('/jarvis/memory', requireAuth, async (req, res) => {
  const mem = require('./memory');
  const settings = await mem.getSettings(req.user.id);
  const memories = await mem.listMemories(req.user.id);
  const turns = await mem.recentTurns(req.user.id, 10);
  res.json({
    settings,
    memories,
    turns: turns.map((t) => ({ id: t.id, question: t.question, answer: String(t.answer).slice(0, 300), topic: t.topic, created_at: t.created_at })),
    counts: { memories: memories.length, turns: turns.length },
  });
});
router.post('/jarvis/memory', requireAuth, async (req, res) => {
  const mem = require('./memory');
  const { category, key, value } = req.body || {};
  if (!value || String(value).trim().length < 4) return res.status(400).json({ error: 'A memory needs a few words' });
  if (String(value).length > 300) return res.status(400).json({ error: 'Keep a memory to 300 characters' });
  const stored = await mem.upsertMemory(req.user.id, { category: mem.CATEGORIES.includes(category) ? category : 'explicit', kind: 'explicit', key: (key && /^[a-z0-9_]{2,60}$/.test(key)) ? key : mem.slugKey(value, 4), value: String(value).trim(), confidence: 1.0 });
  if (stored && stored.refused) return res.status(400).json({ error: `I don't store that — it looks like ${stored.refused}` });
  res.json({ ok: true, memory: stored });
});
router.put('/jarvis/memory/:id', requireAuth, async (req, res) => {
  const mem = require('./memory');
  const { value } = req.body || {};
  if (!value || String(value).trim().length < 4) return res.status(400).json({ error: 'A memory needs a few words' });
  const row = await db.get('SELECT * FROM jarvis_memories WHERE id=$1 AND member_id=$2', [req.params.id, req.user.id]);
  if (!row) return res.status(404).json({ error: 'No such memory in your profile' });
  const reason = mem.sensitiveReason(value);
  if (reason) return res.status(400).json({ error: `I don't store that — it looks like ${reason}` });
  await db.query(`UPDATE jarvis_memories SET value=$1, kind='explicit', confidence=1.0, updated_at=$2 WHERE id=$3 AND member_id=$4`,
    [String(value).trim(), db.nowIso(), req.params.id, req.user.id]);
  res.json({ ok: true });
});
router.delete('/jarvis/memory/:id', requireAuth, async (req, res) => {
  const mem = require('./memory');
  const gone = await mem.deleteMemory(req.user.id, req.params.id);
  if (!gone) return res.status(404).json({ error: 'No such memory in your profile' });
  res.json({ ok: true, deleted: gone.value });
});
router.post('/jarvis/memory/clear', requireAuth, async (req, res) => {
  const mem = require('./memory');
  await mem.clearProfile(req.user.id);
  res.json({ ok: true, message: 'Your personal JARVIS memory and conversation history are deleted. Club records are untouched.' });
});
router.post('/jarvis/memory/history/clear', requireAuth, async (req, res) => {
  const mem = require('./memory');
  await mem.clearHistory(req.user.id);
  res.json({ ok: true, message: 'Your conversation history is deleted. Saved personalization memories are kept.' });
});
router.post('/jarvis/memory/settings', requireAuth, async (req, res) => {
  const mem = require('./memory');
  const next = await mem.updateSettings(req.user.id, {
    memoryEnabled: req.body.memoryEnabled,
    personalityEnabled: req.body.personalityEnabled,
    tempMode: req.body.tempMode,
  });
  res.json({ ok: true, settings: next });
});
// ---------- time ledger (read) ----------
router.get('/ledger', requireAuth, async (req, res) => {
  const u = req.user;
  const all = await db.all('SELECT * FROM ledger_sessions ORDER BY started_at DESC');
  const visible = all.filter((s) => {
    if (s.member_id === u.id) return true;
    if (['super_admin', 'admin', 'faculty', 'mentor'].includes(u.role)) return true;
    if (u.role === 'lead') {
      // Leads see their own domain's sessions.
      return true; // filtered below by member domain lookup
    }
    return false;
  });
  const members = await db.all('SELECT * FROM members');
  const byId = new Map(members.map((m) => [m.id, m]));
  const rows = visible.filter((s) => {
    if (s.member_id === u.id) return true;
    if (['super_admin', 'admin', 'faculty', 'mentor'].includes(u.role)) return true;
    const m = byId.get(s.member_id);
    return !!m && m.domain === u.domain;
  }).map((s) => ({ ...s, member_name: byId.get(s.member_id)?.name || '—' }));
  res.json({ sessions: rows });
});
router.post('/notifications/read', requireAuth, async (req, res) => {
  await db.query('UPDATE notifications SET read=1 WHERE member_id=$1', [req.user.id]);
  res.json({ ok: true });
});
router.post('/resources', requireAuth, async (req, res) => {
  if (!canAdmin(req.user)) return res.status(403).json({ error: 'Admin only' });
  const r = await db.query('INSERT INTO resources (name, kind, location, instructions) VALUES ($1,$2,$3,$4) RETURNING id', [req.body.name, req.body.kind || '', req.body.location || '', req.body.instructions || '']);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
router.post('/reservations', requireAuth, async (req, res) => {
  const { resourceId, startsAt, endsAt, purpose } = req.body || {};
  const clash = await db.get('SELECT * FROM reservations WHERE resource_id=$1 AND NOT (ends_at <= $2 OR starts_at >= $3)', [resourceId, startsAt, endsAt]);
  if (clash) return res.status(409).json({ error: 'That resource is already booked at that time' });
  const r = await db.query('INSERT INTO reservations (resource_id, member_id, starts_at, ends_at, purpose) VALUES ($1,$2,$3,$4,$5) RETURNING id', [resourceId, req.user.id, startsAt, endsAt, purpose || '']);
  res.json({ ok: true, id: r.rows[0]?.id ?? r.insertId });
});
