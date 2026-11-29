// JARVIS — Club Data Intelligence (add-on, not a new assistant).
// The existing JARVIS voice/interface calls POST /api/ask; this module is
// the brain behind that endpoint. It queries ONLY the existing ARC OS
// database — no duplicate DB, no manually maintained records, no invented
// data. Where ARC OS has no module for something, it says so plainly.
//
// Honest gaps in the current data model (never fabricate these):
//   - Attendance: there is NO attendance table/records in ARC OS, so no
//     attendance percentage, ranking, or "lowest attendance" can be given.
//   - Member status: members have no active/inactive/alumni/pending
//     status recorded — the roster is the current membership (20 people).
//   - Direct messages: there is no DM table. Communication records are
//     task discussions, meeting agenda responses, notifications, and
//     announcements — those are what JARVIS searches.
//   - Faculty availability / calendar: no availability records exist;
//     never assume someone is available because no meeting is recorded.
//   - Subtasks: milestones on a task are the closest thing.
//   - Work hours: ONLY ledger_sessions with a recorded duration count.
//     GitHub activity, messages, and logins are NEVER hours.
//   - "Autonomy team": no such domain exists. Domains are Mechanical
//     Design and CAD, Electronics and Embedded Systems, Control Systems
//     and Mechatronics, Perception, AI and ML, ROS/Simulation/Digital
//     Twin, Drones and Autonomous Navigation.
//   - Names in the spec (e.g. "Shreyas") are examples only. If a name is
//     not on the roster, JARVIS says there is no such member.
const db = require('./db');
const mem = require('./memory');

const DOMAINS = [
  'Mechanical Design and CAD',
  'Electronics and Embedded Systems',
  'Control Systems and Mechatronics',
  'Perception',
  'AI and ML',
  'ROS, Simulation and Digital Twin',
  'Drones and Autonomous Navigation',
];
const DOMAIN_ALIASES = {
  mechanical: 'Mechanical Design and CAD', cad: 'Mechanical Design and CAD',
  electronics: 'Electronics and Embedded Systems', embedded: 'Electronics and Embedded Systems',
  control: 'Control Systems and Mechatronics', mechatronics: 'Control Systems and Mechatronics',
  perception: 'Perception', 'ai': 'AI and ML', ml: 'AI and ML', 'ai and ml': 'AI and ML',
  ros: 'ROS, Simulation and Digital Twin', simulation: 'ROS, Simulation and Digital Twin', 'digital twin': 'ROS, Simulation and Digital Twin',
  drones: 'Drones and Autonomous Navigation', drone: 'Drones and Autonomous Navigation', navigation: 'Drones and Autonomous Navigation',
  autonomy: null, autonomous: null, rover: null,
};

function norm(s) { return String(s || '').toLowerCase().trim(); }
function esc(s) { return String(s ?? ''); }
function dayStr(d) { return d.toISOString().slice(0, 10); }
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function fmtDate(s) { return s ? String(s).slice(0, 10) : 'no date'; }
function fmtMins(mins) {
  const m = Math.round(mins || 0);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h} hour${h === 1 ? '' : 's'} ${r} minute${r === 1 ? '' : 's'}` : `${h} hour${h === 1 ? '' : 's'}`;
}
function inWindow(createdAt, win) {
  if (!win || !win.start) return true;
  const d = new Date(createdAt);
  return d >= win.start && d <= win.end;
}
function parsePeriod(q) {
  const today = startOfDay(new Date());
  const endToday = new Date(today); endToday.setHours(23, 59, 59, 999);
  if (/\byesterday\b/.test(q)) { const s = new Date(today); s.setDate(s.getDate() - 1); const e = new Date(s); e.setHours(23, 59, 59, 999); return { label: 'yesterday', start: s, end: e }; }
  if (/\blast week\b/.test(q)) { const s = new Date(today); const dow = (s.getDay() + 6) % 7; s.setDate(s.getDate() - dow - 7); const e = new Date(s); e.setDate(e.getDate() + 6); e.setHours(23, 59, 59, 999); return { label: 'last week', start: s, end: e }; }
  if (/\bthis week\b/.test(q)) { const s = new Date(today); const dow = (s.getDay() + 6) % 7; s.setDate(s.getDate() - dow); return { label: 'this week', start: s, end: endToday }; }
  if (/\blast 7 days\b|\blast seven days\b|\bpast week\b/.test(q)) { const s = new Date(today); s.setDate(s.getDate() - 6); return { label: 'the last 7 days', start: s, end: endToday }; }
  if (/\bthis month\b/.test(q)) { const s = new Date(today.getFullYear(), today.getMonth(), 1); return { label: 'this month', start: s, end: endToday }; }
  if (/\btoday\b/.test(q)) return { label: 'today', start: today, end: endToday };
  if (/\bthis semester\b/.test(q)) return { label: 'this semester', start: null, end: endToday, note: 'ARC OS does not record a semester start date, so this covers all records held.' };
  return { label: 'all records held', start: null, end: endToday };
}

// ---------- permissions (server-side, same rules as the rest of ARC OS) ----------
// Lax, 2026-11-29 (corrected scope): teams, members and everybody's
// work are visible to everyone. Only LEARNING (Mission Control) is
// personalised by domain — nothing else is filtered by domain here.
// So JARVIS answers about any member, team or work record for any
// signed-in member/lead/faculty. The Mission Control gate (Members &
// Leads only, Faculty/Mentor refused) lives in routes.js, not here.
function isAdmin(u) { return u.role === 'super_admin' || u.role === 'admin'; }
function isFacultyLike(u) { return ['faculty', 'mentor'].includes(u.role); }
// Club-wide stats are for everyone now — see the note above.
function clubWide(u) { return true; }
function visibleMembers(actor, all) {
  return all;
}
function canViewPerson(actor, target) {
  return !!target;
}
function canViewTask(actor, task) {
  return !!task;
}
function canViewReport(actor, rep, tasksById) {
  return !!rep;
}
function findPerson(q, members) {
  const nq = ' ' + norm(q) + ' ';
  // Full name contained in the question ("has Rakesh Sir assigned me…").
  const full = members.filter((m) => nq.includes(' ' + norm(m.name) + ' ') || nq.includes(norm(m.name)));
  if (full.length === 1) return { member: full[0] };
  if (full.length > 1) return { ambiguous: full };
  // Any distinctive name token as its own word ("Rakesh", "Tapaskar",
  // "Srushti", "Prajwal"). "Dr" is not distinctive and is skipped.
  const byToken = members.filter((m) => {
    const tokens = norm(m.name).split(/[\s.]+/).filter((t) => t.length >= 3 && t !== 'dr');
    return tokens.some((t) => new RegExp(`\\b${t}\\b`).test(nq));
  });
  if (byToken.length === 1) return { member: byToken[0] };
  if (byToken.length > 1) return { ambiguous: byToken };
  const byUser = members.filter((m) => nq.includes(norm(m.username)));
  if (byUser.length === 1) return { member: byUser[0] };
  return null;
}
function findProject(q, projects) {
  const nq = norm(q);
  const byCode = projects.find((p) => norm(p.code) === nq || nq.includes(norm(p.code).toLowerCase()));
  if (byCode) return byCode;
  const byName = projects.filter((p) => norm(p.name).includes(nq) || nq.includes(norm(p.name)));
  return byName[0] || null;
}
function findDomain(q) {
  const nq = norm(q);
  for (const [alias, domain] of Object.entries(DOMAIN_ALIASES)) {
    if (domain && nq.includes(alias)) return domain;
  }
  for (const d of DOMAINS) if (nq.includes(norm(d))) return d;
  return null;
}

async function gather() {
  const [members, projects, tasks, milestones, reports, logs, announcements, acks,
    meetings, agendaItems, agendaResponses, decisions, actionItems, escalations,
    blockers, components, componentRequests, inventoryTxns, procurements, skills,
    contributions, passportFeedback, ledger, notifications, timeline, githubEvents, githubRepos,
    resources, reservations, discussions] = await Promise.all([
    db.all('SELECT * FROM members ORDER BY rank, name'),
    db.all('SELECT * FROM projects ORDER BY code'),
    db.all('SELECT * FROM tasks ORDER BY created_at DESC'),
    db.all('SELECT * FROM milestones ORDER BY id'),
    db.all('SELECT * FROM reports ORDER BY created_at DESC'),
    db.all('SELECT * FROM logs ORDER BY created_at DESC'),
    db.all("SELECT * FROM announcements WHERE status='active' ORDER BY created_at DESC"),
    db.all('SELECT * FROM announcement_acks'),
    db.all('SELECT * FROM meetings ORDER BY created_at DESC'),
    db.all('SELECT * FROM agenda_items ORDER BY id'),
    db.all('SELECT * FROM agenda_responses ORDER BY created_at DESC'),
    db.all('SELECT * FROM decisions ORDER BY created_at DESC'),
    db.all('SELECT * FROM action_items ORDER BY created_at DESC'),
    db.all('SELECT * FROM escalations ORDER BY created_at DESC'),
    db.all('SELECT * FROM blockers ORDER BY created_at DESC'),
    db.all('SELECT * FROM components ORDER BY name'),
    db.all('SELECT * FROM component_requests ORDER BY created_at DESC'),
    db.all('SELECT * FROM inventory_transactions ORDER BY created_at DESC LIMIT 100'),
    db.all('SELECT * FROM procurements ORDER BY created_at DESC'),
    db.all('SELECT * FROM skills ORDER BY id'),
    db.all('SELECT * FROM contributions ORDER BY created_at DESC'),
    db.all('SELECT * FROM passport_feedback ORDER BY created_at DESC'),
    db.all('SELECT * FROM ledger_sessions ORDER BY started_at DESC'),
    db.all('SELECT * FROM notifications ORDER BY created_at DESC'),
    db.all('SELECT * FROM timeline ORDER BY created_at DESC LIMIT 100'),
    db.all('SELECT * FROM github_events ORDER BY created_at DESC LIMIT 100'),
    db.all('SELECT * FROM github_repos ORDER BY full_name'),
    db.all('SELECT * FROM resources ORDER BY name'),
    db.all('SELECT * FROM reservations ORDER BY starts_at'),
    db.all('SELECT * FROM task_discussions ORDER BY created_at DESC'),
  ]);
  return { members, projects, tasks, milestones, reports, logs, announcements, acks,
    meetings, agendaItems, agendaResponses, decisions, actionItems, escalations,
    blockers, components, componentRequests, inventoryTxns, procurements, skills,
    contributions, passportFeedback, ledger, notifications, timeline, githubEvents, githubRepos,
    resources, reservations, discussions };
}

function memberName(members, id) { const m = members.find((x) => x.id === id); return m ? m.name : '—'; }
function taskStatusCounts(tasks) {
  const c = {};
  for (const t of tasks) c[t.status] = (c[t.status] || 0) + 1;
  return c;
}
function hoursFor(memberId, ledger, win) {
  const rows = ledger.filter((s) => s.member_id === memberId && s.duration_minutes != null && s.ended_at && inWindow(s.started_at, win));
  const active = ledger.filter((s) => s.member_id === memberId && !s.ended_at);
  return { minutes: rows.reduce((a, s) => a + (s.duration_minutes || 0), 0), sessions: rows, active };
}
function nav(tab, label, filters = {}) { return { tab, label, filters }; }

// ---------- knowing the person (personality layer) ----------
// JARVIS talks to a person it knows: first name, domain, their real
// tasks, hours and contributions. Every personal detail here comes
// from the records — playful wording is fine, invented facts are
// never OK. Nothing jokes about missed deadlines or faculty feedback:
// playful means encouraging, never mocking.
// Conversation memory is in-process only (a Map keyed by member id):
// it remembers the last person talked about so a follow-up like
// "what about him?" resolves. On Vercel it may reset between
// serverless invocations — best effort, never promised as permanent.
const convoMemory = new Map();
function rememberPerson(actor, member) {
  if (!actor || !member) return;
  convoMemory.set(actor.id, { personId: member.id, personName: member.name });
}
function recalledPerson(actor) {
  return (actor && convoMemory.get(actor.id)) || null;
}
function firstNameOf(m) { return String(m && m.name || '').replace(/^Dr\s+/i, '').split(' ')[0] || (m && m.name) || ''; }
function personProfile(actor, d) {
  const mine = d.tasks.filter((t) => t.assignee_id === actor.id);
  const done = mine.filter((t) => ['Completed', 'Reviewed'].includes(t.status));
  const open = mine.filter((t) => !['Completed', 'Reviewed'].includes(t.status));
  const blocked = mine.filter((t) => t.status === 'Blocked');
  const overdue = open.filter((t) => t.due_date && new Date(t.due_date) < new Date());
  const contribs = d.contributions.filter((c) => c.member_id === actor.id);
  const week = parsePeriod('this week');
  const hrsWeek = hoursFor(actor.id, d.ledger, week);
  const hrsAll = hoursFor(actor.id, d.ledger, { label: 'all records held', start: null, end: new Date() });
  return { first: firstNameOf(actor), mine, done, open, blocked, overdue, contribs, hrsWeek, hrsAll };
}
// One short, warm, data-driven line about the user — used in the
// briefing and in "open my work". Deterministic (no randomness, so
// answers stay testable) and never mocking.
function personalLine(p) {
  if (p.mine.length === 0) return 'Your plate is clear right now — no tasks assigned. Either you are ahead of the game, or someone owes you work.';
  if (p.done.length > 0 && p.open.length === 0) return `Everything on your plate is done — ${p.done.length} task(s) closed. Enjoy the quiet, or ask me what the team needs next.`;
  if (p.blocked.length > 0) return `One of your tasks is blocked — say the word and I will open it for you.`;
  if (p.done.length > 0) return `You have already closed ${p.done.length} task(s) — not bad at all.`;
  if (p.hrsWeek.minutes > 0) return `You have logged ${fmtMins(p.hrsWeek.minutes)} of work this week — the ledger remembers, even when the rest of us forget.`;
  if (p.overdue.length > 0) return `${p.overdue.length} task(s) are past their due date — want me to list them?`;
  return 'Your work is lined up and waiting — say the word and I will walk you through it.';
}

// ---------- answer builders ----------
function personWorkAnswer(actor, target, d, win, tasksById) {
  const tasks = d.tasks.filter((t) => t.assignee_id === target.id && canViewTask(actor, t));
  const inWin = tasks.filter((t) => inWindow(t.created_at, win) || ['In progress', 'Blocked', 'Submitted', 'Revision requested'].includes(t.status));
  const reps = d.reports.filter((r) => r.member_id === target.id && canViewReport(actor, r, tasksById) && inWindow(r.created_at, win));
  const contribs = d.contributions.filter((c) => c.member_id === target.id && inWindow(c.created_at, win));
  const logs = d.logs.filter((l) => l.member_id === target.id && inWindow(l.created_at, win));
  const hrs = hoursFor(target.id, d.ledger, win);
  const gh = d.githubEvents.filter((e) => e.member_id === target.id && inWindow(e.created_at, win));
  const counts = taskStatusCounts(inWin);
  const completed = inWin.filter((t) => ['Completed', 'Reviewed'].includes(t.status));
  const pending = inWin.filter((t) => !['Completed', 'Reviewed'].includes(t.status));
  const awaitingReview = reps.filter((r) => r.status === 'Submitted');
  const corrections = reps.filter((r) => r.status === 'Changes requested');
  const approved = reps.filter((r) => r.status === 'Approved');
  const parts = [`${target.name} — ${win.label}.`];
  parts.push(`Recorded work time: ${hrs.minutes > 0 ? fmtMins(hrs.minutes) + ` across ${hrs.sessions.length} recorded session(s)` : 'no work hours recorded'}.` +
    (hrs.active.length ? ` ${hrs.active.length} session(s) still running — not counted yet.` : ''));
  parts.push(`Tasks: ${inWin.length} in scope — ${completed.length} completed, ${pending.length} still pending` +
    (Object.keys(counts).length ? ` (${Object.entries(counts).map(([s, n]) => `${n} ${s}`).join(', ')})` : '') + '.');
  if (completed.length) parts.push(`Completed: ${completed.slice(0, 5).map((t) => `${t.key} "${t.title}"`).join('; ')}${completed.length > 5 ? `, and ${completed.length - 5} more` : ''}.`);
  if (target.id === actor.id && completed.length) parts.push(`Nice going — ${completed.length} of those are already done.`);
  if (pending.length) parts.push(`Still pending: ${pending.slice(0, 5).map((t) => `${t.key} "${t.title}" — ${t.status}${t.due_date ? ', due ' + fmtDate(t.due_date) : ''}`).join('; ')}${pending.length > 5 ? `, and ${pending.length - 5} more` : ''}.`);
  if (reps.length) parts.push(`Reports: ${reps.length} submitted — ${approved.length} approved, ${awaitingReview.length} awaiting lead review, ${corrections.length} with corrections requested.` +
    (corrections.length ? ` Corrections: ${corrections.slice(0, 3).map((r) => r.review_note || '(no note)').join('; ')}.` : ''));
  else parts.push('No reports submitted in this period.');
  if (contribs.length) parts.push(`Approved contributions in the Passport: ${contribs.slice(0, 3).map((c) => `"${c.title}"`).join('; ')}.`);
  if (logs.length) parts.push(`Work log entries: ${logs.length}.`);
  if (gh.length) parts.push(`GitHub shows ${gh.length} public event(s) in this period — these are evidence only, not work hours.`);
  if (!inWin.length && !reps.length && hrs.minutes === 0) parts.push('Nothing is recorded for this person in this period — no tasks, reports, or recorded hours.');
  parts.push('Submitted is not approved, and assigned is not completed — the counts above keep those separate.');
  return {
    answer: parts.join(' '),
    nav: nav('ledger', `Open ${target.name.split(' ')[0]}'s work records`, { memberId: target.id, memberName: target.name, period: win.label }),
    links: inWin.slice(0, 5).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })),
  };
}

function teamWorkAnswer(actor, domain, d, win) {
  const members = d.members.filter((m) => m.domain === domain);
  const tasks = d.tasks.filter((t) => t.domain === domain && canViewTask(actor, t));
  const inWin = tasks.filter((t) => inWindow(t.created_at, win) || ['In progress', 'Blocked', 'Submitted', 'Revision requested'].includes(t.status));
  const completed = inWin.filter((t) => ['Completed', 'Reviewed'].includes(t.status));
  const blocked = inWin.filter((t) => t.status === 'Blocked');
  const overdue = inWin.filter((t) => t.due_date && new Date(t.due_date) < new Date() && !['Completed', 'Reviewed'].includes(t.status));
  const awaiting = d.reports.filter((r) => inWindow(r.created_at, win) && r.status === 'Submitted' && d.tasks.some((t) => t.id === r.task_id && t.domain === domain));
  const hrs = members.reduce((a, m) => a + hoursFor(m.id, d.ledger, win).minutes, 0);
  const parts = [`${domain} — ${win.label}. ${members.length} member(s) in this domain.`];
  parts.push(`${inWin.length} task(s) in scope: ${completed.length} completed, ${inWin.length - completed.length} still open, ${blocked.length} blocked, ${overdue.length} overdue.`);
  if (completed.length) parts.push(`Completed: ${completed.slice(0, 5).map((t) => `${t.key} "${t.title}" (${memberName(d.members, t.assignee_id)})`).join('; ')}.`);
  if (blocked.length) parts.push(`Blocked: ${blocked.slice(0, 3).map((t) => `${t.key} "${t.title}"`).join('; ')}.`);
  if (awaiting.length) parts.push(`${awaiting.length} report(s) awaiting lead review.`);
  parts.push(`Recorded work time across the team: ${hrs > 0 ? fmtMins(hrs) : 'no hours recorded'}.`);
  if (!inWin.length) parts.push('No tasks are recorded for this domain in this period.');
  return {
    answer: parts.join(' '),
    nav: nav('projects', `Open ${domain} work`, { domain, period: win.label }),
    links: inWin.slice(0, 5).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })),
  };
}

function facultyActivityAnswer(actor, person, d) {
  const myId = actor.id;
  const assigned = d.tasks.filter((t) => t.assigner_id === person.id && (t.assignee_id === myId || canViewTask(actor, t)));
  const mine = assigned.filter((t) => t.assignee_id === myId);
  const reviewed = d.reports.filter((r) => r.reviewer_id === person.id && (r.member_id === myId || canViewReport(actor, r, new Map(d.tasks.map((t) => [t.id, t])))));
  const mineReviewed = reviewed.filter((r) => r.member_id === myId);
  const anns = d.announcements.filter((a) => a.author_id === person.id);
  const decs = d.decisions.filter((x) => x.owner_id === person.id || x.approver_id === person.id);
  const responses = d.agendaResponses.filter((r) => r.member_id === person.id);
  const parts = [];
  if (mine.length) {
    parts.push(`${person.name} assigned you ${mine.length} task(s): ${mine.slice(0, 5).map((t) => `${t.key} "${t.title}" — ${t.status}${t.due_date ? ', due ' + fmtDate(t.due_date) : ', no due date'}`).join('; ')}.`);
  } else if (assigned.length) {
    parts.push(`${person.name} assigned ${assigned.length} task(s) in the records I can show you, but none to you directly.`);
  } else {
    parts.push(`No task assigned by ${person.name} was found in the records.`);
  }
  if (mineReviewed.length) parts.push(`They reviewed ${mineReviewed.length} of your report(s): ${mineReviewed.slice(0, 3).map((r) => `${r.status}${r.review_note ? ` — "${r.review_note}"` : ''}`).join('; ')}.`);
  if (anns.length) parts.push(`Announcements from them: ${anns.slice(0, 3).map((a) => `"${a.title}"`).join('; ')}.`);
  if (decs.length) parts.push(`Decisions involving them: ${decs.slice(0, 3).map((x) => `"${x.title}" — ${x.status}`).join('; ')}.`);
  if (responses.length) parts.push(`They responded in ${responses.length} meeting discussion(s).`);
  if (person.name === 'Prajwal') {
    const mineReqs = d.componentRequests.filter((c) => c.member_id === myId);
    if (mineReqs.length) parts.push(`Your component request(s): ${mineReqs.slice(0, 3).map((c) => `${memberName(d.members, c.member_id) === actor.name ? '' : ''}${(d.components.find((x) => x.id === c.component_id) || {}).name || 'component'} × ${c.quantity} — ${c.status}${c.reviewer_note ? ` — "${c.reviewer_note}"` : ''}`).join('; ')}.`);
    const mineProcs = d.procurements.filter((p) => p.requester_id === myId);
    if (mineProcs.length) parts.push(`Your procurement request(s): ${mineProcs.slice(0, 3).map((p) => `"${p.name}" — ${p.stage}${p.prajwal_review ? ` — Prajwal: "${p.prajwal_review}"` : ''}`).join('; ')}.`);
  }
  if (person.name.startsWith('Dr Rakesh')) {
    const mineProcs = d.procurements.filter((p) => p.requester_id === myId);
    if (mineProcs.length) parts.push(`Your procurement request(s): ${mineProcs.slice(0, 3).map((p) => `"${p.name}" — ${p.stage}${p.tapaskar_review ? ` — Tapaskar Sir: "${p.tapaskar_review}"` : ''}`).join('; ')}.`);
  }
  const firstTask = mine[0] || assigned[0];
  return {
    answer: parts.join(' '),
    nav: firstTask ? nav('mywork', `Open task ${firstTask.key}`, { taskId: firstTask.id, taskKey: firstTask.key }) : nav('announcements', 'Open announcements', {}),
    links: mine.slice(0, 5).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })),
  };
}

// ---------- main entry ----------
async function askArc(actor, question) {
  // JARVIS is the voice assistant, and the voice path is primary: a
  // spoken transcript may still carry its wake word ("ARC, open my
  // work"), so strip a leading ARC/ARK here as well as in the
  // frontend — the intent must work the same spoken or typed.
  const raw0 = String(question || '');
  const raw = raw0.replace(/^\s*(hey\s+)?(arc|ark)\b[,\s]*/i, '').trim() || raw0;
  let q = norm(raw);
  // Follow-ups remember the last person talked about: "what about
  // him?" / "and his hours?" resolve to that person. Without a
  // remembered person, the pronoun question is left as-is and the
  // fallback says so honestly.
  const recalled = recalledPerson(actor);
  if (recalled) {
    const name = norm(recalled.personName);
    if (/^(and\s+)?(what|how) about (him|her|them)\??$/.test(q)) q = `what has ${name} done`;
    else if (/\b(his|her|their)\s+hours?\b/.test(q)) q = q.replace(/\b(his|her|their)\s+hours?\b/, `how many hours did ${name} work`);
    else if (/\b(he|she|they)\b/.test(q)) q = q.replace(/\b(he|she|they)\b/, name);
  }
  const d = await gather();
  const profile = personProfile(actor, d);
  const membersById = new Map(d.members.map((m) => [m.id, m]));
  const tasksById = new Map(d.tasks.map((t) => [t.id, t]));
  const win = parsePeriod(q);
  const scopeNote = '';
  const visible = visibleMembers(actor, d.members);

  // 0h. About the app itself — JARVIS must also know ARC OS, not
  // just the club records (Lax, 2026-11-29: "it should answer my
  // questions and know everything about the app or website and full
  // stuff"). How-to and what-is questions about the app are answered
  // from this fixed knowledge of the real app — never invented.
  // Placed before the record branches so "how do I add a task"
  // never falls through to the no-match fallback.
  const appHelp = (topic) => {
    const h = {
      what: 'ARC OS is the ARC Robotics Club\'s workspace — one place for club tasks, engineering reports, inventory and procurement. It has 16 tabs: Command, My Work, Work Feed, Announcements, Meetings, Projects, Graph + Simulator, Action Items, Time Ledger, Club Inventory, Procurement, Passport, Intelligence, Mission Control, Members and Settings.',
      tabs: 'The 16 tabs are: Command (your overview), My Work (your tasks and reports), Work Feed, Announcements, Meetings, Projects, Graph + Simulator, Action Items, Time Ledger (your recorded work hours), Club Inventory, Procurement, Passport (your skills and GitHub), Intelligence (ask me here), Mission Control (your domain learning), Members, and Settings.',
      task: 'To add a task: open the MY WORK tab, scroll down to CREATE A TASK, fill in the title, objective, who it is for, due date and priority, then CREATE TASK. Only leads and above can assign tasks. A task you create goes to the person you picked.',
      project: 'The PROJECTS tab lists projects, but it has no add form yet — projects are created by leads and above. Tell me the code and name and I can explain what to do, or ask Lakshmi to add it.',
      meeting: 'To add a meeting: open the MEETINGS tab, scroll down to CREATE A MEETING, give it a title, purpose and expected outcome, pick Asynchronous or Live, then CREATE MEETING.',
      announcement: 'To add an announcement: open the ANNOUNCEMENTS tab, scroll down to PUBLISH ANNOUNCEMENT, write a title and message, pick who it is for and the priority, then PUBLISH.',
      procurement: 'To request something to buy: open the PROCUREMENT tab and fill in the form at the bottom — name, quantity, vendor, price and why you need it. It goes Member or Lead, then Prajwal, then Tapaskar Sir. Approval is not a purchase — stock is added only when it is received.',
      inventory: 'To add stock: open the CLUB INVENTORY tab and use Add stock below the table. To request a component you need: use the component request form there — it goes to Prajwal.',
      hours: 'To record work time: open the TIME LEDGER tab, start a session with a description of what you are working on, then stop it when you finish — the minutes go on the ledger. Only recorded sessions count as hours; GitHub activity is never counted as hours.',
      report: 'To submit work: open MY WORK, find your task, and use SUBMIT ENGINEERING REPORT — what you worked on, what you completed, what did not work, evidence or a GitHub link, and the next step. Submitting moves the task to In Review — it never completes a task by itself; your lead must approve it.',
      password: 'To change your password: open SETTINGS, find CHANGE PASSWORD, type your current password and the new one (8 or more characters), then CHANGE PASSWORD. If you have forgotten your current password, ask Lakshmi — only she can issue a temporary password.',
      roles: 'Lakshmi Saunshi runs ARC OS. Chidanand Karennavar is the second admin and can manage members, tasks, reviews, inventory and procurement. 5th-sem members are Domain Leads, 3rd-sem are Members. Dr Rakesh Tapaskar is Faculty Mentor and Prajwal is Mentor — neither is an admin.',
      wake: 'To talk to me hands-free: turn HANDS-FREE on in the voice bar, then just say "ARC" followed by your question — for example "ARC, what are my tasks?" I listen for 10 seconds after the wake word, then go back to standby. It only works while this tab is open.',
      login: 'To sign in: pick your path — Faculty, Leads or Members — type your name exactly as it is in the club list, and your password. New members sign in with their first name as a temporary password and must change it on first login.',
      mission: 'Mission Control is your learning hub — open the MISSION CONTROL tab. It shows only your own domain\'s learning paths, plus the 8 core paths from level 1 to 7 and the boss level. Everyone\'s work and tasks are visible to everyone, but learning is personalised to your domain.',
      github: 'To link GitHub: open the MEMBERS tab, find your card and SYNC GITHUB. Your public GitHub activity shows on your Passport as evidence only — it never counts as work hours and never completes a task.',
    };
    return h[topic] || null;
  };
  if (/\b(what is|what'?s|tell me about|explain)\b.*\b(arc os|this app|this site|this website|arc)\b/.test(q) || /^what is (this|arc)/.test(q)) {
    const a = appHelp('what');
    return { answer: a, nav: nav('command', 'Open Command Center', {}) };
  }
  if (/\bwhat (are|is) the tabs\b|\blist (the )?tabs\b|\bwhat tabs\b/.test(q)) {
    return { answer: appHelp('tabs'), nav: nav('command', 'Open Command Center', {}) };
  }
  if (/\bhow (do|can|to) i\b/.test(q) || /\bhow to\b/.test(q)) {
    if (/\btask\b/.test(q)) return { answer: appHelp('task'), nav: nav('mywork', 'Open My Work', {}) };
    if (/\bproject\b/.test(q)) return { answer: appHelp('project'), nav: nav('projects', 'Open projects', {}) };
    if (/\bmeeting\b/.test(q)) return { answer: appHelp('meeting'), nav: nav('meetings', 'Open meetings', {}) };
    if (/\bannouncement\b/.test(q)) return { answer: appHelp('announcement'), nav: nav('announcements', 'Open announcements', {}) };
    if (/\b(procurement|buy|order|purchase)\b/.test(q)) return { answer: appHelp('procurement'), nav: nav('procurement', 'Open procurement', {}) };
    if (/\b(inventory|stock|component)\b/.test(q)) return { answer: appHelp('inventory'), nav: nav('inventory', 'Open inventory', {}) };
    if (/\b(hours?|time|log (my )?work|record (my )?work)\b/.test(q)) return { answer: appHelp('hours'), nav: nav('ledger', 'Open work records', {}) };
    if (/\b(report|submit (my )?work)\b/.test(q)) return { answer: appHelp('report'), nav: nav('mywork', 'Open My Work', {}) };
    if (/\b(password|change my password|forgot (my )?password|reset (my )?password)\b/.test(q)) return { answer: appHelp('password'), nav: nav('settings', 'Open settings', {}) };
    if (/\b(sign in|log in|login)\b/.test(q)) return { answer: appHelp('login'), nav: nav('command', 'Open Command Center', {}) };
    if (/\b(github|sync)\b/.test(q)) return { answer: appHelp('github'), nav: nav('members', 'Open Member Directory', {}) };
    if (/\b(mission control|learn|learning)\b/.test(q)) return { answer: appHelp('mission'), nav: nav('mission', 'Open Mission Control', {}) };
    if (/\b(wake|hands.?free|talk to you|voice)\b/.test(q)) return { answer: appHelp('wake'), nav: nav('intelligence', 'Open Intelligence', {}) };
  }
  if (/\bwho (is|are) (the )?(admin|in charge|running)\b/.test(q)) {
    return { answer: appHelp('roles'), nav: nav('members', 'Open Member Directory', {}) };
  }
  if (/\bhow does (the )?(wake word|hands.?free|voice)\b/.test(q) || /\bwake word\b/.test(q)) {
    return { answer: appHelp('wake'), nav: nav('intelligence', 'Open Intelligence', {}) };
  }
  if (/\bwhat is mission control\b|\bwhat is (the )?mission\b/.test(q)) {
    return { answer: appHelp('mission'), nav: nav('mission', 'Open Mission Control', {}) };
  }

  // 0m. Personal memory commands — handled here, before the club
  // record branches, because they are about THIS user's memory, not
  // the club records. All of it is scoped to the signed-in user's
  // own id; nothing here can read or change another member's memory.
  // When memory is disabled or temporary mode is on, these commands
  // are answered honestly instead of stored ("memory is off").
  const memSettings = await mem.getSettings(actor.id).catch(() => ({ memoryEnabled: true, personalityEnabled: true, tempMode: false }));
  const memOn = memSettings.memoryEnabled && !memSettings.tempMode;
  if (/\bwhat do you remember (about me|about|of me)\b|\bwhat('s| is) in your memory\b|\bwhat have you (learned|remembered) about me\b/.test(q)) {
    if (!memOn) return { answer: 'Personal memory is off right now, so I have nothing saved about you. Turn it back on in Settings → Personal JARVIS Memory and I will start learning how you like to work.', nav: nav('settings', 'Open settings', {}) };
    const mine = await mem.listMemories(actor.id);
    if (!mine.length) return { answer: `I don't have any personal memories saved about you yet, ${profile.first}. Tell me things like "remember this: always explain the code before the commands" or "keep it short", and I will remember them for next time.`, nav: nav('settings', 'Open settings', {}) };
    const byCat = {};
    for (const m of mine) (byCat[m.category] = byCat[m.category] || []).push(m);
    const parts = Object.entries(byCat).map(([c, items]) => `${c}: ${items.map((x) => x.value).join('; ')}`);
    return { answer: `Here is what I remember about you, ${profile.first} — ${mine.length} saved item(s). ${parts.join(' ')} You can view, edit or delete any of these in Settings → Personal JARVIS Memory.`, nav: nav('settings', 'Open settings', {}) };
  }
  if (memOn) {
    const forget = mem.parseForget(raw);
    if (forget) {
      if (forget.scope === 'all') {
        await mem.clearProfile(actor.id);
        return { answer: `Done — I have deleted all of your saved personal memories and conversation history. Your club records (tasks, reports, work) are untouched; only your personal JARVIS memory is gone.`, nav: nav('settings', 'Open settings', {}) };
      }
      if (forget.scope === 'latest') {
        const mine = await mem.listMemories(actor.id);
        if (!mine.length) return { answer: `I don't have anything saved about that to forget — your personal memory is empty.`, nav: nav('settings', 'Open settings', {}) };
        const last = mine[0];
        await mem.deleteMemory(actor.id, last.id);
        return { answer: `Done — I have forgotten "${last.value}". It is deleted, not just hidden.`, nav: nav('settings', 'Open settings', {}) };
      }
      const deleted = await mem.forgetMatching(actor.id, forget.topic);
      if (!deleted.length) return { answer: `I don't have anything saved about "${forget.topic}" to forget.`, nav: nav('settings', 'Open settings', {}) };
      return { answer: `Done — I have forgotten ${deleted.length} saved item(s) about "${forget.topic}": ${deleted.map((m) => `"${m.value}"`).join('; ')}. Each one is deleted, not just hidden.`, nav: nav('settings', 'Open settings', {}) };
    }
    const correction = mem.parseCorrection(raw);
    if (correction) {
      const stored = await mem.upsertMemory(actor.id, { category: correction.category, kind: 'explicit', key: mem.correctionKey(correction.value), value: correction.value, confidence: 1.0 });
      if (stored && stored.refused) return { answer: `I can't save that — it looks like ${stored.refused}, and I don't store those.`, nav: nav('settings', 'Open settings', {}) };
      return { answer: `Noted — I have updated what I remember: "${correction.value}". It replaces the older preference it contradicts.`, nav: nav('settings', 'Open settings', {}) };
    }
    const explicit = mem.parseExplicitInstruction(raw);
    if (explicit) {
      const stored = await mem.upsertMemory(actor.id, { category: explicit.category, kind: 'explicit', key: mem.slugKey(explicit.value, 4), value: explicit.value, confidence: 1.0 });
      if (stored && stored.refused) return { answer: `I can't save that — it looks like ${stored.refused}, and I don't store those.`, nav: nav('settings', 'Open settings', {}) };
      return { answer: `Remembered: "${explicit.value}". I will use that from now on — and you can change or delete it any time in Settings → Personal JARVIS Memory.`, nav: nav('settings', 'Open settings', {}) };
    }
    // "continue from where we left off with the rover" — retrieve
    // THIS user's earlier turns and work memories on that topic.
    // Never pretend to remember what was not saved.
    if (/\b(continue|pick up|resume)\b/.test(q) || /\bwhere (did )?we left off\b/.test(q) || /\bfrom where we left off\b/.test(q)) {
      const cont = await mem.findContinuity(actor.id, raw);
      if (!cont) return { answer: `I don't have anything saved about that to continue from — no earlier conversation or note on that topic in your personal memory. Tell me what you were working on and I will pick it up from there.`, nav: nav('command', 'Open Command Center', {}) };
      const bits = [];
      for (const t of cont.turns) bits.push(`Last time you asked "${t.question}" and I answered "${String(t.answer).slice(0, 200)}"`);
      for (const m of cont.memories) bits.push(`Your note: "${m.value}"`);
      return { answer: `Picking up where we left off: ${bits.join(' ')} What next?`, nav: nav('command', 'Open Command Center', {}) };
    }
  } else if (/\b(remember|forget)\b/.test(q) && !/\bremember (me|my name|who)\b/.test(q)) {
    return { answer: 'Personal memory is off right now (or this is a temporary conversation), so I am not saving that. Turn memory back on in Settings → Personal JARVIS Memory if you want me to remember it.', nav: nav('settings', 'Open settings', {}) };
  }

  // 0. Attendance — ARC OS has no attendance records at all.
  if (/\battend/.test(q)) {
    return {
      answer: 'Attendance is not recorded in ARC OS — there is no attendance module and no attendance records, so I cannot tell you whose attendance is lowest or highest, or give any attendance percentage. I will not rank members on data that does not exist. If the club starts recording attendance, I will be able to answer this.',
      nav: nav('members', 'Open Member Directory', {}),
    };
  }

  // 0b. Who is the admin / faculty / mentor / lead, or who is a named
  // person — read from the member roles in the database, never
  // hardcoded. "what is the admin name" used to fall through to the
  // generic briefing because no branch matched it. The word "admin"
  // is used in answers; the label "Super Admin" is never shown.
  if (/\b(who|name|what)\b/.test(q) && /\badmin\b/.test(q)) {
    const admins = d.members.filter((m) => isAdmin(m)).sort((a, b) => (a.rank || 99) - (b.rank || 99));
    if (!admins.length) return { answer: 'No admin is recorded in ARC OS.', nav: nav('members', 'Open Member Directory', {}) };
    const first = admins[0];
    const rest = admins.slice(1);
    const answer = rest.length
      ? `The admin is ${first.name}. ${rest.map((m) => `${m.name} is the second admin`).join('; ')}.`
      : `The admin is ${first.name}.`;
    rememberPerson(actor, first);
    return { answer, nav: nav('members', 'Open Member Directory', { memberId: first.id, memberName: first.name }), direct: /\b(open|show|take me to|go to|view|display)\b/.test(q) };
  }
  if (/\b(who|name|what)\b/.test(q) && /\bfaculty\b/.test(q)) {
    const fac = d.members.filter((m) => m.role === 'faculty');
    if (!fac.length) return { answer: 'No faculty member is recorded in ARC OS.', nav: nav('members', 'Open Member Directory', {}) };
    rememberPerson(actor, fac[0]);
    return { answer: `The faculty mentor is ${fac[0].name}.`, nav: nav('members', 'Open Member Directory', { memberId: fac[0].id, memberName: fac[0].name }), direct: /\b(open|show|take me to|go to|view|display)\b/.test(q) };
  }
  if (/\b(who|name|what)\b/.test(q) && /\bmentor\b/.test(q)) {
    const men = d.members.filter((m) => m.role === 'mentor');
    if (!men.length) return { answer: 'No mentor is recorded in ARC OS.', nav: nav('members', 'Open Member Directory', {}) };
    rememberPerson(actor, men[0]);
    return { answer: `The mentor is ${men[0].name}.`, nav: nav('members', 'Open Member Directory', { memberId: men[0].id, memberName: men[0].name }), direct: /\b(open|show|take me to|go to|view|display)\b/.test(q) };
  }
  if (/\bwho\b/.test(q) && /\blead\b/.test(q)) {
    const domain = findDomain(q) || actor.domain;
    const leads = d.members.filter((m) => m.role === 'lead' && m.domain === domain);
    if (!leads.length) return { answer: `No lead is recorded for ${domain}.`, nav: nav('members', 'Open Member Directory', {}) };
    return { answer: `The lead${leads.length > 1 ? 's' : ''} for ${domain} ${leads.length > 1 ? 'are' : 'is'} ${leads.map((m) => m.name).join(', ')}.`, nav: nav('members', 'Open Member Directory', {}) };
  }
  // "who is <person>" — a short identity from the roster, not a work
  // history (that needs a work word, handled below).
  if (/\bwho is\b|\btell me about\b/.test(q)) {
    const pq = findPerson(q, visible);
    if (pq && pq.member) {
      const m = pq.member;
      const roleWords = m.role === 'lead' ? 'Domain Lead' : m.role === 'faculty' ? 'Faculty' : m.role === 'mentor' ? 'Mentor' : isAdmin(m) ? 'admin' : 'member';
      const done = d.tasks.filter((t) => t.assignee_id === m.id && ['Completed', 'Reviewed'].includes(t.status)).length;
      const mine = d.tasks.filter((t) => t.assignee_id === m.id).length;
      rememberPerson(actor, m);
      return { answer: `${m.name} is a ${roleWords} in ${m.domain}, ${m.semester}${mine ? `, with ${mine} task(s) recorded, ${done} completed.` : '.'}`, nav: nav('members', 'Open Member Directory', { memberId: m.id, memberName: m.name }) };
    }
    if (pq && pq.ambiguous) return { answer: `More than one member matches that name: ${pq.ambiguous.map((m) => m.name).join(', ')}. Please say the full name.` };
  }

  // 0c. Member list — club-wide. "who are the members" / "list all
  // members" is a list question, not a personal one. A navigation
  // command ("show me all members") is left to the nav branch below,
  // which opens the directory directly.
  if (/\bmembers\b/.test(q) && /\b(list|all|who|what)\b/.test(q) && !/\bhow many\b/.test(q) && !/\b(open|show|take me to|go to|view|display)\b/.test(q)) {
    const list = d.members;
    if (!list.length) return { answer: 'No members are recorded in ARC OS yet.', nav: nav('members', 'Open Member Directory', {}) };
    return { answer: `${list.length} member(s) in ARC: ${list.slice(0, 10).map((m) => `${m.name} (${m.domain})`).join('; ')}${list.length > 10 ? `, and ${list.length - 10} more` : ''}.`, nav: nav('members', 'Open Member Directory', {}) };
  }
  // A command is a command: it navigates FIRST and says what it
  // opened. It must never fall through to the generic briefing —
  // that was the "open my work just tells me what it knows" bug.
  const navIntent = /\b(open|show|take me to|go to|view|display)\b/.test(q);
  if (navIntent) {
    if (/\bmy work\b|\bmy tasks?\b/.test(q)) {
      const mine = d.tasks.filter((t) => t.assignee_id === actor.id);
      const open = mine.filter((t) => !['Completed', 'Reviewed'].includes(t.status));
      return { answer: `${profile.first}, opening your work — you have ${mine.length} task(s), ${open.length} still open${open.length ? ': ' + open.slice(0, 3).map((t) => `${t.key} "${t.title}" — ${t.status}`).join('; ') + '.' : '.'} ${personalLine(profile)}`, nav: nav('mywork', 'Open my work', { memberId: actor.id, memberName: actor.name }), direct: true };
    }
    if (/\bwork feed\b/.test(q)) return { answer: 'Opening the work feed.', nav: nav('feed', 'Open work feed', {}), direct: true };
    if (/\bcommand center\b|\bdashboard\b/.test(q)) return { answer: 'Opening the Command Center.', nav: nav('command', 'Open Command Center', {}), direct: true };
    if (/\bsettings\b/.test(q)) return { answer: 'Opening settings.', nav: nav('settings', 'Open settings', {}), direct: true };
    if (/\bmy team\b/.test(q)) {
      const tw = teamWorkAnswer(actor, actor.domain, d, win);
      return { answer: `Opening your team — ${tw.answer}`, nav: nav('projects', 'Open my team', { domain: actor.domain, period: win.label }), direct: true };
    }
    if (/\bwork records?\b|\btime ledger\b|\bmy hours\b|\bhours\b/.test(q) && !/\bhow many hours\b/.test(q)) {
      const person = findPerson(q.replace(/\b(open|show|take me to|go to|view|display|the|work records?|time ledger|my hours|hours)\b/g, ' '), visible);
      const target = person && person.member ? person.member : actor;
      if (person && person.ambiguous) return { answer: `More than one member matches that name: ${person.ambiguous.map((m) => m.name).join(', ')}. Please say the full name.` };
      return { answer: `Opening the work records${target.id === actor.id ? '' : ' for ' + target.name}.`, nav: nav('ledger', 'Open work records', { memberId: target.id, memberName: target.name, period: win.label }), direct: true };
    }
    if (/\bmission control\b|\blearning paths?\b/.test(q)) {
      const allowed = ['member', 'lead', 'super_admin', 'admin'].includes(actor.role);
      return allowed
        ? { answer: 'Opening Mission Control.', nav: nav('mission', 'Open Mission Control', {}), direct: true }
        : { answer: 'Mission Control is for Members and Leads only.', nav: null };
    }
    if (/\bmember directory\b|\bmembers\b/.test(q)) {
      const person = findPerson(q, visible);
      return { answer: person && person.member ? `Opening the member directory for ${person.member.name}.` : 'Opening the member directory.', nav: nav('members', 'Open Member Directory', person && person.member ? { memberId: person.member.id, memberName: person.member.name } : {}), direct: true };
    }
    if (/\bpassport\b/.test(q)) {
      const person = findPerson(q.replace(/\b(open|show|take me to|go to|view|display|the|passport)\b/g, ' '), visible);
      const target = person && person.member ? person.member : actor;
      return { answer: `Opening the Engineering Passport${target.id === actor.id ? '' : ' for ' + target.name}.`, nav: nav('passport', 'Open Passport', { memberId: target.id, memberName: target.name }), direct: true };
    }
    if (/\bmeeting/.test(q)) {
      const m = d.meetings.find((x) => q.includes(norm(x.title).slice(0, 20)) || norm(x.title).includes(q.replace(/.*meeting\s*/i, '').trim()));
      const next = d.meetings.filter((x) => x.scheduled_at && new Date(x.scheduled_at) >= new Date()).sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at))[0];
      const target = m || next;
      return { answer: target ? `Opening the meeting "${target.title}".` : 'Opening meetings — no meeting with a confirmed time was found.', nav: nav('meetings', 'Open meetings', target ? { meetingId: target.id } : {}), direct: true };
    }
    if (/\btasks?\b/.test(q)) {
      const keyMatch = raw.match(/ARC-[A-Z]+-\d+/i);
      let task = keyMatch ? d.tasks.find((t) => t.key.toUpperCase() === keyMatch[0].toUpperCase()) : null;
      if (!task && /faculty/.test(q)) {
        task = d.tasks.filter((t) => { const a = membersById.get(t.assigner_id); return a && a.role === 'faculty' && canViewTask(actor, t); })[0];
        if (!task) return { answer: 'No matching task was found in the records I can show you.' };
      }
      // A list command ("show me the tasks", "show me all tasks") is
      // club-wide unless the user says "my" — it opens the work feed
      // with the list in the answer, not one personal task.
      if (!task && !/\bmy\b/.test(q) && (/\btasks\b/.test(q) || /\blist\b/.test(q) || /\ball\b/.test(q))) {
        const list = d.tasks.filter((t) => canViewTask(actor, t));
        if (!list.length) return { answer: 'No tasks are recorded in ARC OS yet.', nav: nav('feed', 'Open work feed', {}), direct: true };
        return { answer: `${list.length} task(s) recorded: ${list.slice(0, 5).map((t) => `${t.key} "${t.title}" — ${t.status} (${memberName(d.members, t.assignee_id)})`).join('; ')}${list.length > 5 ? `, and ${list.length - 5} more` : ''}.`, nav: nav('feed', 'Open work feed', {}), direct: true };
      }
      if (!task) task = d.tasks.filter((t) => t.assignee_id === actor.id && canViewTask(actor, t)).sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
      if (!task) return { answer: 'No matching task was found in the records I can show you.' };
      return { answer: `Opening task ${task.key} "${task.title}" — ${task.status}.`, nav: nav('mywork', `Open task ${task.key}`, { taskId: task.id, taskKey: task.key }), direct: true };
    }
    if (/\bcomponent\b/.test(q)) return { answer: 'Opening the club inventory.', nav: nav('inventory', 'Open inventory', {}), direct: true };
    if (/\bprocurement\b/.test(q)) return { answer: 'Opening procurement.', nav: nav('procurement', 'Open procurement', {}), direct: true };
    if (/\bannouncement/.test(q)) return { answer: 'Opening announcements.', nav: nav('announcements', 'Open announcements', {}), direct: true };
    if (/\bintelligence\b/.test(q)) return { answer: 'Opening Project Intelligence.', nav: nav('intelligence', 'Open Intelligence', {}), direct: true };
    // A navigation command that matched no specific target: say what
    // can be opened, instead of answering with a generic briefing.
    return { answer: 'I can open your work, the work feed, the Command Center, meetings, members, Mission Control, inventory, procurement, your Passport, or settings. Say, for example, "open my work".', nav: nav('command', 'Open Command Center', {}) };
  }

  // 2. Hours — recorded ledger time only, never GitHub/messages/logins.
  if (/\bhour/.test(q)) {
    let target = actor;
    const selfRef = /\bmy\b|\bi\b/.test(q);
    const cleaned = q.replace(/\bhow many hours? did\b|\bhow many hours?\b|\bhours?\b|\bwork\b|\bthis week\b|\btoday\b|\byesterday\b|\bthis month\b|\blast 7 days\b|\blast week\b|\bthis semester\b|\bdid\b|\bdoes\b/g, ' ').trim();
    const personAny = cleaned ? findPerson(cleaned, d.members) : null;
    if (personAny && personAny.ambiguous) return { answer: `More than one member matches that name: ${personAny.ambiguous.map((m) => m.name).join(', ')}. Please say the full name.` };
    if (personAny && personAny.member) {
      target = personAny.member;
    }
    else if (!selfRef && cleaned) {
      // A name was given but matches nobody on the roster.
      return { answer: `There is no member called "${cleaned.replace(/\s+/g, ' ').trim()}" in ARC OS. I can only report hours for members on the roster.` };
    }
    const hrs = hoursFor(target.id, d.ledger, win);
    rememberPerson(actor, target);
    const sessions = hrs.sessions;
    const byTask = {};
    for (const s of sessions) { const k = s.task_id ? (tasksById.get(s.task_id)?.key || 'task') : 'no task'; byTask[k] = (byTask[k] || 0) + (s.duration_minutes || 0); }
    const answer = hrs.minutes > 0
      ? `${target.name} recorded ${fmtMins(hrs.minutes)} of engineering work ${win.label === 'all records held' ? 'in the records held' : win.label}, across ${sessions.length} recorded session(s)${Object.keys(byTask).length ? ` — ${Object.entries(byTask).map(([k, m]) => `${k}: ${fmtMins(m)}`).join('; ')}` : ''}.${hrs.active.length ? ` ${hrs.active.length} session(s) are still running and are not counted yet.` : ''} This is recorded ledger time only — GitHub activity is never counted as hours.`
      : `${target.name} has no work hours recorded ${win.label === 'all records held' ? 'in the records held' : win.label}. No hours are recorded — I will not guess a number from GitHub, messages, or logins.${hrs.active.length ? ` ${hrs.active.length} session(s) are still running.` : ''}`;
    return { answer, nav: nav('ledger', `Open ${target.name.split(' ')[0]}'s work records`, { memberId: target.id, memberName: target.name, period: win.label }) };
  }

  // 3. Person work history. (Everybody's work is visible to everyone —
  // Lax, 2026-11-29 — so there is no "outside your team" refusal here.)
  const personQ = findPerson(q, visible);
  if (personQ && personQ.member && /\b(work|done|did|worked|contributed|contribution|report\w*|submitted|hours|today|week|yesterday|month|semester|last 7|pending|completed)\b/.test(q)) {
    rememberPerson(actor, personQ.member);
    return personWorkAnswer(actor, personQ.member, d, win, tasksById);
  }
  if (personQ && personQ.ambiguous && /\b(work|done|report|hours)\b/.test(q)) {
    return { answer: `More than one member matches that name: ${personQ.ambiguous.map((m) => m.name).join(', ')}. Please say the full name.` };
  }
  if (/\bshreyas\b/.test(q)) return { answer: 'There is no member called Shreyas in ARC OS. I can only report on members on the roster.' };

  // 4. Team work — "my team" or a domain name.
  if (/\bmy team\b/.test(q) || (findDomain(q) && /\b(team|completed|done|work|this week|today|ready)\b/.test(q))) {
    const domain = findDomain(q) || actor.domain;
    if (!domain) return { answer: 'There is no "autonomy team" in ARC OS. The domains are: ' + DOMAINS.join('; ') + '.' };
    if (/\bautonomy\b/.test(q)) return { answer: 'There is no "autonomy team" in ARC OS. The domains are: ' + DOMAINS.join('; ') + '. The closest is Perception (Chidanand Karennavar and Anurag P) or Drones and Autonomous Navigation.' };
    return teamWorkAnswer(actor, domain, d, win);
  }
  if (/\bautonomy team\b/.test(q)) return { answer: 'There is no "autonomy team" in ARC OS. The domains are: ' + DOMAINS.join('; ') + '.' };

  // 5. Faculty / lead activity — assigned, feedback, reviewed, deadlines,
  // decisions. (Plain "sent me a message" is handled by the messages
  // search below, so "message" is not a trigger here.)
  const facultyPerson = findPerson(q, d.members.filter((m) => ['faculty', 'mentor', 'lead', 'super_admin', 'admin'].includes(m.role)));
  if (/\bmy lead\b/.test(q) && !facultyPerson) {
    const lead = d.members.find((m) => m.role === 'lead' && m.domain === actor.domain);
    if (lead) return facultyActivityAnswer(actor, lead, d);
  }
  if (facultyPerson && facultyPerson.member && /\b(assign\w*|feedback|review\w*|deadline\w*|decision\w*|told|given|done|regarding|about)\b/.test(q)) {
    rememberPerson(actor, facultyPerson.member);
    return facultyActivityAnswer(actor, facultyPerson.member, d);
  }

  // 5b. Task list as a question ("what tasks are there", "list the
  // tasks") — club-wide unless the user says "my". ("show me the
  // tasks" is a command and is handled in the nav branch above.)
  if (/\btasks?\b/.test(q) && !/\bmy\b/.test(q) && !/\bhow many\b/.test(q) && /\b(list|all|what|which|are there)\b/.test(q)) {
    const list = d.tasks.filter((t) => canViewTask(actor, t));
    if (!list.length) return { answer: 'No tasks are recorded in ARC OS yet.', nav: nav('feed', 'Open work feed', {}) };
    return { answer: `${list.length} task(s) recorded: ${list.slice(0, 5).map((t) => `${t.key} "${t.title}" — ${t.status} (${memberName(d.members, t.assignee_id)})`).join('; ')}${list.length > 5 ? `, and ${list.length - 5} more` : ''}.`, nav: nav('feed', 'Open work feed', {}) };
  }

  // 5c. "My tasks" as a QUESTION ("what are my tasks", "do I have
  // any tasks") — the question form fell through to the no-match
  // fallback while the command form ("show my tasks") worked, so
  // Lax's "what are my tasks" got "I don't have an answer" live
  // (2026-11-29, after the Gemini fix push). Same answer as the
  // command form: the user's own tasks, or the clear plate.
  if (/\bmy (tasks?|work)\b/.test(q)) {
    const mine = d.tasks.filter((t) => t.assignee_id === actor.id);
    const open = mine.filter((t) => !['Completed', 'Reviewed'].includes(t.status));
    return { answer: `${profile.first}, you have ${mine.length} task(s), ${open.length} still open${open.length ? ': ' + open.slice(0, 3).map((t) => `${t.key} "${t.title}" — ${t.status}`).join('; ') + '.' : '.'} ${personalLine(profile)}`, nav: nav('mywork', 'Open my work', { memberId: actor.id, memberName: actor.name }), direct: true };
  }

  // 6. Component request status / list. A list question ("component
  // requests", "what component requests are there") is club-wide;
  // only "my component request" is personal.
  if (/\bcomponent requests?\b/.test(q) || (/\bcomponent\b/.test(q) && /\b(status|approved|pending|my|request)\b/.test(q))) {
    const personal = /\bmy\b/.test(q);
    const list = personal ? d.componentRequests.filter((c) => c.member_id === actor.id) : d.componentRequests;
    if (!list.length) return { answer: personal ? 'No component request is recorded for you. Requests go to Prajwal and start as "Pending Prajwal\'s Review".' : 'No component requests are recorded in ARC OS yet.', nav: nav('inventory', 'Open inventory', {}) };
    if (!personal) {
      return {
        answer: `${list.length} component request(s) recorded: ${list.slice(0, 5).map((c) => `${(d.components.find((x) => x.id === c.component_id) || {}).name || 'a component'} × ${c.quantity} — ${c.status} (requested by ${memberName(d.members, c.member_id)})`).join('; ')}${list.length > 5 ? `, and ${list.length - 5} more` : ''}.`,
        nav: nav('inventory', 'Open inventory', {}),
      };
    }
    const r = list[0];
    const comp = d.components.find((c) => c.id === r.component_id);
    return {
      answer: `Your component request: ${(comp || {}).name || 'a component'} × ${r.quantity} — ${r.status}${r.allocated_quantity ? `, ${r.allocated_quantity} allocated` : ''}${r.reviewer_note ? ` — note: "${r.reviewer_note}"` : ''}${r.return_date ? ` — return by ${fmtDate(r.return_date)}` : ''}. Requested ${fmtDate(r.created_at)}.`,
      nav: nav('inventory', 'Open component request', { componentId: r.component_id }),
      links: [{ type: 'component', title: (comp || {}).name || 'component' }],
    };
  }

  // 7. Procurement status / list. A list question ("procurement list",
  // "show me procurement" is a command, handled above) is club-wide;
  // only "my procurement" is personal. The live answer used to say
  // "No procurement request is recorded for you" when the club-wide
  // list was simply empty — that framing was wrong.
  if (/\bprocurement\b/.test(q)) {
    const personal = /\bmy\b|\bfor me\b/.test(q);
    const list = personal ? d.procurements.filter((p) => p.requester_id === actor.id) : d.procurements;
    if (!list.length) return { answer: personal ? 'No procurement request is recorded for you. Procurement goes Member/Lead → Prajwal → Tapaskar Sir.' : 'No procurement requests are recorded in ARC OS yet.', nav: nav('procurement', 'Open procurement', {}) };
    if (!personal) {
      return {
        answer: `${list.length} procurement request(s) recorded: ${list.slice(0, 5).map((p) => `"${p.name}" × ${p.quantity} — ${p.stage} (requested by ${memberName(d.members, p.requester_id)})`).join('; ')}${list.length > 5 ? `, and ${list.length - 5} more` : ''}.`,
        nav: nav('procurement', 'Open procurement', {}),
      };
    }
    const p = list[0];
    return {
      answer: `Your procurement request "${p.name}" × ${p.quantity} is at stage: ${p.stage}.${p.prajwal_review ? ` Prajwal: "${p.prajwal_review}".` : ''}${p.tapaskar_review ? ` Tapaskar Sir: "${p.tapaskar_review}".` : ''} Approval is not a purchase and an order is not a receipt — stock is added only when it is received.`,
      nav: nav('procurement', 'Open procurement request', { procurementId: p.id }),
      links: [{ type: 'procurement', title: p.name }],
    };
  }

  // 8. Meetings / schedules / availability.
  if (/\bmeeting/.test(q) || /\bavailable\b/.test(q) || /\bmentoring session\b/.test(q)) {
    if (/\bavailable\b/.test(q) || /\bmentoring session\b/.test(q)) {
      return { answer: 'ARC OS does not record faculty availability or a calendar, so I cannot say whether anyone is available today. No meeting is a record of availability — I will not assume someone is free because no meeting is recorded.', nav: nav('meetings', 'Open meetings', {}) };
    }
    const upcoming = d.meetings.filter((m) => m.scheduled_at && new Date(m.scheduled_at) >= new Date()).sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
    const todayMs = d.meetings.filter((m) => m.scheduled_at && fmtDate(m.scheduled_at) === dayStr(new Date()));
    const noTime = d.meetings.filter((m) => !m.scheduled_at);
    const last = d.meetings[0];
    if (/\blast meeting\b|\bwhat happened\b/.test(q) && last) {
      const decs = d.decisions.filter((x) => x.meeting_id === last.id);
      return { answer: `The last meeting recorded is "${last.title}" (${fmtDate(last.created_at)}, ${last.kind}, status ${last.status}). Purpose: ${last.purpose}. ${last.minutes ? 'Minutes: ' + last.minutes.slice(0, 200) : 'No minutes are recorded yet.'} ${decs.length ? 'Decisions: ' + decs.map((x) => `"${x.title}" — ${x.status}`).join('; ') + '.' : 'No decisions are linked to it.'}`, nav: nav('meetings', 'Open meetings', { meetingId: last.id }) };
    }
    if (!d.meetings.length) return { answer: 'No meetings are recorded in ARC OS — none lined up, none scheduled this week, and no past meetings with minutes.', nav: nav('meetings', 'Open meetings', {}) };
    const parts = [];
    if (todayMs.length) parts.push(`Today: ${todayMs.map((m) => `"${m.title}"${m.scheduled_at ? ' at ' + m.scheduled_at.slice(11, 16) : ' (no confirmed time)'}`).join('; ')}.`);
    else parts.push('No meetings today.');
    if (upcoming.length) parts.push(`Lined up: ${upcoming.slice(0, 3).map((m) => `"${m.title}" on ${fmtDate(m.scheduled_at)} (${m.kind}, ${m.status})`).join('; ')}.`);
    else parts.push('No meetings with a confirmed future time are lined up.');
    if (noTime.length) parts.push(`${noTime.length} meeting(s) have no confirmed time yet.`);
    return { answer: parts.join(' '), nav: nav('meetings', 'Open meetings', upcoming[0] ? { meetingId: upcoming[0].id } : {}) };
  }

  // 9. Messages / communication search.
  if (/\b(messag\w*|mention\w*|replied|reply|sent|missed|while i was away)\b/.test(q)) {
    const person = findPerson(q, visible);
    const keyword = q.replace(/\b(has|have|did|anyone|messages?|messaged|sent|any|me|my|about|mention|mentioned|replied|reply|what|was|is|the|a|an)\b/g, ' ').trim();
    const hits = [];
    for (const disc of d.discussions) {
      if (!canViewTask(actor, tasksById.get(disc.task_id) || {})) continue;
      if (keyword && norm(disc.body).includes(keyword)) hits.push({ where: 'task discussion', text: disc.body, by: memberName(d.members, disc.member_id), when: disc.created_at, taskId: disc.task_id });
      else if (person && person.member && disc.member_id === person.member.id) hits.push({ where: 'task discussion', text: disc.body, by: person.member.name, when: disc.created_at, taskId: disc.task_id });
    }
    for (const r of d.agendaResponses) {
      if (keyword && norm(r.response).includes(keyword)) hits.push({ where: 'meeting response', text: r.response, by: memberName(d.members, r.member_id), when: r.created_at });
      else if (person && person.member && r.member_id === person.member.id) hits.push({ where: 'meeting response', text: r.response, by: person.member.name, when: r.created_at });
    }
    for (const n of d.notifications.filter((x) => x.member_id === actor.id)) {
      if (keyword && (norm(n.title + ' ' + n.body).includes(keyword))) hits.push({ where: 'notification to you', text: n.title + ' — ' + n.body, by: '', when: n.created_at });
    }
    for (const a of d.announcements) {
      if (keyword && norm(a.title + ' ' + a.message).includes(keyword)) hits.push({ where: 'announcement', text: a.title + ' — ' + a.message, by: memberName(d.members, a.author_id), when: a.created_at });
    }
    if (!hits.length) {
      return { answer: `No matching message was found in the records I can search (task discussions, meeting responses, your notifications, and announcements). ARC OS has no direct-message records, so a private message would not be here. If you mean a specific person or topic, say the name or the exact words.`, nav: nav('feed', 'Open work feed', {}) };
    }
    const h = hits.slice(0, 3);
    return {
      answer: `${hits.length} matching communication record(s) found: ${h.map((x) => `${x.where}${x.by ? ' from ' + x.by : ''} (${fmtDate(x.when)}): "${x.text.slice(0, 160)}"`).join(' ')}`,
      nav: nav('feed', 'Open work feed', {}),
      links: h.filter((x) => x.taskId).map((x) => ({ type: 'task', taskId: x.taskId, title: 'Related task' })),
    };
  }

  // 10. Cross-module: project delay / readiness.
  if (/\b(delay|delayed|delaying|why is|ready for|milestone)\b/.test(q)) {
    const proj = findProject(q, d.projects) || (/\brover\b/.test(q) ? d.projects.find((p) => /rover/i.test(p.name + p.code)) : null);
    if (!proj) {
      const list = d.projects.length ? `Recorded projects: ${d.projects.map((p) => `${p.code} "${p.name}"`).join('; ')}.` : 'No projects are recorded in ARC OS yet.';
      return { answer: `I cannot analyse a delay for that project because no project with that name or code is recorded. ${list} If you mean a different project, give me its code or name.`, nav: nav('projects', 'Open projects', {}) };
    }
    const tasks = d.tasks.filter((t) => t.project_id === proj.id && canViewTask(actor, t));
    const overdue = tasks.filter((t) => t.due_date && new Date(t.due_date) < new Date() && !['Completed', 'Reviewed'].includes(t.status));
    const blocked = tasks.filter((t) => t.status === 'Blocked');
    const awaiting = d.reports.filter((r) => r.status === 'Submitted' && tasks.some((t) => t.id === r.task_id));
    const openBlockers = d.blockers.filter((b) => b.status === 'Open' && tasks.some((t) => t.id === b.task_id));
    const pendingComps = d.componentRequests.filter((c) => c.project_id === proj.id && c.status.includes('Pending'));
    const pendingProcs = d.procurements.filter((p) => p.project_id === proj.id && !['Received', 'Closed', 'Rejected'].includes(p.stage));
    const parts = [`${proj.code} "${proj.name}": ${tasks.length} task(s), ${tasks.filter((t) => ['Completed', 'Reviewed'].includes(t.status)).length} completed.`];
    if (overdue.length) parts.push(`Overdue: ${overdue.map((t) => `${t.key} "${t.title}" (due ${fmtDate(t.due_date)})`).join('; ')}.`);
    if (blocked.length) parts.push(`Blocked tasks: ${blocked.map((t) => `${t.key} "${t.title}"`).join('; ')}.`);
    if (openBlockers.length) parts.push(`Open blockers: ${openBlockers.map((b) => b.title).join('; ')}.`);
    if (awaiting.length) parts.push(`${awaiting.length} report(s) awaiting lead review.`);
    if (pendingComps.length) parts.push(`${pendingComps.length} component request(s) still pending.`);
    if (pendingProcs.length) parts.push(`${pendingProcs.length} procurement request(s) not yet received: ${pendingProcs.map((p) => `"${p.name}" — ${p.stage}`).join('; ')}.`);
    if (!overdue.length && !blocked.length && !openBlockers.length && !awaiting.length && !pendingComps.length && !pendingProcs.length) parts.push('Nothing in the records explains a delay — no overdue or blocked tasks, no open blockers, no pending reviews, components, or procurement.');
    return { answer: parts.join(' '), nav: nav('projects', `Open ${proj.code}`, { projectId: proj.id, projectCode: proj.code }), links: [...overdue, ...blocked].slice(0, 5).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })) };
  }

  // 11. Club statistics — calculated from the actual database.
  // Everybody's work and membership is visible to everyone (Lax,
  // 2026-11-29), so these counts are club-wide for every role.
  if (/\bhow many\b/.test(q) || /\bwhich members have not been assigned\b/.test(q)) {
    const scopeMembers = d.members;
    const leads = scopeMembers.filter((m) => m.role === 'lead').length;
    const faculty = d.members.filter((m) => m.role === 'faculty').length;
    const mentors = d.members.filter((m) => m.role === 'mentor').length;
    const projects = d.projects;
    const tasks = d.tasks;
    if (/\bwhich members have not been assigned\b/.test(q)) {
      const assigned = new Set(d.tasks.map((t) => t.assignee_id));
      const unassigned = scopeMembers.filter((m) => !assigned.has(m.id) && !isFacultyLike(m));
      return { answer: unassigned.length ? `${unassigned.length} member(s) have no task assigned in the records: ${unassigned.map((m) => `${m.name} (${m.domain})`).join('; ')}.` : 'Every member in scope has at least one task assigned in the records.', nav: nav('members', 'Open Member Directory', {}) };
    }
    if (/\btask/.test(q)) {
      const done = tasks.filter((t) => ['Completed', 'Reviewed'].includes(t.status)).length;
      return { answer: `There are ${tasks.length} task(s) recorded${scopeNote}, ${done} completed.`, nav: nav('feed', 'Open work feed', {}) };
    }
    if (/\bproject/.test(q)) {
      const perProject = projects.map((p) => {
        const assignees = new Set(d.tasks.filter((t) => t.project_id === p.id).map((t) => t.assignee_id));
        return `${p.code} "${p.name}": ${assignees.size} member(s) assigned`;
      });
      return { answer: `There ${projects.length === 1 ? 'is' : 'are'} ${projects.length} project(s)${scopeNote}. ${perProject.slice(0, 5).join('; ')}${perProject.length > 5 ? `, and ${perProject.length - 5} more` : ''}.`, nav: nav('projects', 'Open projects', {}) };
    }
    if (/\blead/.test(q)) return { answer: `There are ${leads} lead(s)${scopeNote}. ARC OS does not record inactive or alumni status, so this counts the current roster.`, nav: nav('members', 'Open Member Directory', {}) };
    if (/\bfaculty\b/.test(q)) return { answer: `There ${faculty === 1 ? 'is' : 'are'} ${faculty} faculty member(s) registered, plus ${mentors} mentor(s).`, nav: nav('members', 'Open Member Directory', {}) };
    if (/\bteam\b/.test(q) || /\bdomain\b/.test(q)) {
      const domain = findDomain(q);
      if (domain) { const n = d.members.filter((m) => m.domain === domain).length; return { answer: `There are ${n} people in ${domain}.`, nav: nav('members', 'Open Member Directory', {}) }; }
    }
    return { answer: `There are ${scopeMembers.length} active members in ARC${scopeNote}. That is the current roster — ARC OS does not record inactive, alumni, or pending members separately, so I cannot split them out. Leads: ${leads}. Faculty: ${faculty}. Mentors: ${mentors}.`, nav: nav('members', 'Open Member Directory', {}) };
  }

  // 12. "What's happening" — prioritised overview from real records.
  if (/\bwhat'?s happening\b|\bwhat is happening\b|\bclub overview\b|\bcatch me up\b/.test(q)) {
    const overdue = d.tasks.filter((t) => t.due_date && new Date(t.due_date) < new Date() && !['Completed', 'Reviewed'].includes(t.status) && canViewTask(actor, t));
    const blocked = d.tasks.filter((t) => t.status === 'Blocked' && canViewTask(actor, t));
    const awaiting = d.reports.filter((r) => r.status === 'Submitted');
    const myTasks = d.tasks.filter((t) => t.assignee_id === actor.id);
    const parts = [`Club overview from the records${scopeNote}: ${d.tasks.length} task(s) recorded, ${overdue.length} overdue, ${blocked.length} blocked, ${awaiting.length} report(s) awaiting review, ${d.announcements.length} active announcement(s), ${d.meetings.length} meeting(s) recorded.`];
    if (myTasks.length) parts.push(`Your tasks: ${myTasks.slice(0, 3).map((t) => `${t.key} "${t.title}" — ${t.status}`).join('; ')}.`);
    if (overdue.length) parts.push(`Overdue: ${overdue.slice(0, 3).map((t) => `${t.key} "${t.title}"`).join('; ')}.`);
    if (d.announcements.length) parts.push(`Latest announcement: "${d.announcements[0].title}".`);
    return { answer: parts.join(' '), nav: nav('command', 'Open Command Center', {}), links: myTasks.slice(0, 3).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })) };
  }

  // 13. Preserved original behaviours (today / blockers / feedback / announcements / team).
  const myTasks = d.tasks.filter((t) => t.assignee_id === actor.id);
  const myReports = d.reports.filter((r) => r.member_id === actor.id);
  const myBlockers = d.blockers.filter((b) => b.status === 'Open' && b.reporter_id === actor.id);
  const anns = d.announcements.slice(0, 5);
  if (/\btoday\b|\bdo today\b|\bsupposed to\b|\bbrief\b/.test(q)) {
    const today = myTasks.filter((t) => t.due_date && fmtDate(t.due_date) === dayStr(new Date()));
    // The briefing is the one place the generic summary belongs — and
    // it is personal: JARVIS greets the user by name, in their domain,
    // and says something real about their own work.
    const hello = `Hello ${profile.first}. ${actor.domain ? `Your ${actor.domain} work, at a glance. ` : ''}${personalLine(profile)}`;
    return {
      answer: myTasks.length
        ? `${hello} You have ${myTasks.length} active task(s). ${myTasks.slice(0, 3).map((t) => `${t.key} "${t.title}" — ${t.status}, due ${t.due_date || 'no date'}. Objective: ${t.objective || ''}`).join(' ')} ${today.length ? `${today.length} due today.` : 'None due today.'}`
        : `${hello} You have no tasks assigned. Ask your lead to assign one.`,
      nav: nav('mywork', 'Open my work', { memberId: actor.id, memberName: actor.name }),
      links: myTasks.slice(0, 3).map((t) => ({ type: 'task', key: t.key, title: t.title, taskId: t.id })),
    };
  }
  if (/\bblock/.test(q)) {
    return { answer: myBlockers.length ? `You have ${myBlockers.length} open blocker(s): ${myBlockers.map((b) => b.title).join('; ')}.` : 'No open blockers are recorded for you.', nav: nav('mywork', 'Open my work', { memberId: actor.id, memberName: actor.name }) };
  }
  if (/\bfeedback\b|\bcorrection/.test(q)) {
    const corr = myReports.filter((r) => r.status === 'Changes requested');
    return { answer: corr.length ? `Your lead requested corrections on ${corr.length} report(s): ${corr.map((r) => r.review_note || '(no note)').join('; ')}` : 'No correction requests are recorded for you.', nav: nav('mywork', 'Open my work', { memberId: actor.id, memberName: actor.name }) };
  }
  if (/\bannouncement/.test(q)) {
    return { answer: anns.length ? `Latest announcements: ${anns.map((a) => a.title).join('; ')}.` : 'No announcements are recorded.', nav: nav('announcements', 'Open announcements', {}) };
  }

  // Fallback: say plainly what could not be found. The generic
  // 0-tasks briefing used to be the answer here — so "what is the
  // admin name" got "you have 0 task(s)..." instead of an answer.
  // That briefing belongs ONLY to "brief me" / "what's happening"
  // above; an unrecognised question must never receive it.
  return {
    answer: `I don't have an answer for "${raw.slice(0, 80)}" in the club records — I couldn't match it to a member, task, meeting, request, or topic I know. I can answer questions about members and roles ("who is the admin?"), your work and tasks, hours from the time ledger, meetings, component requests, the procurement list, announcements, and your domain learning. Try one of those, or say "brief me" for an overview.`,
    nav: nav('command', 'Open Command Center', {}),
  };
}

module.exports = { askArc, DOMAINS, parsePeriod, hoursFor, findPerson, findProject };
