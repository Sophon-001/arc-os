// ARC OS smoke test — runs the server on a scratch SQLite DB and
// exercises the real API: bootstrap → login → task → report → review
// → component → procurement → intelligence. No passwords in code;
// the setup code comes from ARC_SETUP_CODE (default test-only value).
// Usage: npm test
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = 3456;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, PORT: String(PORT), ARC_SETUP_CODE: process.env.ARC_SETUP_CODE || 'smoke-setup-code-123', SESSION_SECRET: 'smoke-secret-not-for-production' };
// Fresh DB for the test.
const dataDir = path.join(__dirname, '..', 'data');
fs.rmSync(dataDir, { recursive: true, force: true });

const server = spawn('node', [path.join(__dirname, '..', 'server', 'src', 'index.js')], { env, stdio: 'pipe' });
let out = '';
server.stdout.on('data', (d) => { out += d; });
server.stderr.on('data', (d) => { out += d; });

async function req(p, opts = {}) {
  const { headers: oh, body: ob, ...rest } = opts;
  const r = await fetch(BASE + p, { ...rest, headers: { 'Content-Type': 'application/json', ...(oh || {}) }, body: ob ? JSON.stringify(ob) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
}
(async () => {
  // Wait for the server.
  for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/health'); break; } catch (_) { await new Promise((r) => setTimeout(r, 250)); } }
  const health = await req('/api/health');
  check('health', health.ok === true);
  const status = await req('/api/auth/status');
  check('roster seeded, setup needed', status.setupNeeded === true && status.accounts === 20, JSON.stringify(status));
  const bad = await req('/api/auth/bootstrap', { method: 'POST', body: { name: 'Lakshmi Saunshi', setupCode: 'wrong-code', password: 'LaxPass123' } });
  check('wrong setup code rejected', bad.status === 403, bad.error);
  const boot = await req('/api/auth/bootstrap', { method: 'POST', body: { name: 'Lakshmi Saunshi', setupCode: 'smoke-setup-code-123', password: 'LaxPass123' } });
  check('bootstrap Super Admin', boot.ok === true && boot.member.role === 'super_admin', JSON.stringify(boot.member || boot));
  const token = boot.token;
  const H = { Authorization: 'Bearer ' + token };
  const badPw = await req('/api/auth/login', { method: 'POST', body: { name: 'Lakshmi Saunshi', password: 'nope12345' } });
  check('wrong password rejected', badPw.status === 401);
  const state = await req('/api/state', { headers: H });
  check('state requires auth + returns roster', Array.isArray(state.members) && state.members.length === 20, `members=${(state.members || []).length}`);
  const lax = state.members.find((m) => m.name === 'Lakshmi Saunshi');
  const chid = state.members.find((m) => m.name === 'Chidanand Karennavar');
  const anurag = state.members.find((m) => m.name === 'Anurag P');
  check('ranks: Lax 1, Chidanand 2', lax.rank === 1 && chid.rank === 2);
  check('Chidanand GitHub linked in seed', chid.github_username === 'Chidanand26');
  check('Lax GitHub linked in seed', lax.github_username === 'Sophon-001');
  const noAuth = await fetch(BASE + '/api/state').then((r) => r.status);
  check('unauthenticated state refused', noAuth === 401, 'status=' + noAuth);
  const task = await req('/api/tasks', { method: 'POST', headers: H, body: { title: 'Test wheel odometry', objective: 'Implement wheel odometry and verify it against ground truth', assigneeId: anurag.id, projectCode: 'ROVER', priority: 'Important', dueDate: '2026-12-15' } });
  check('task created with key', task.ok === true && /^ARC-ROVER-\d+$/.test(task.key), task.key);
  const report = await req('/api/reports', { method: 'POST', headers: H, body: { taskId: task.id, workedOn: 'Odometry node', completed: 'Node runs, error under 2%', githubLink: 'https://github.com/Sophon-001/sophon_here' } });
  // Note: report must come from the assignee — Lax is the assigner, so this
  // is expected to be refused; use the assignee flow via temp password below.
  check('report by non-assignee refused (server-side)', report.status === 403, report.error || 'ok');
  // Issue Anurag a temp password as Super Admin, log in as him, report, review.
  await req('/api/admin/temp-password', { method: 'POST', headers: H, body: { memberId: anurag.id, tempPassword: 'TempPass123' } });
  const login2 = await req('/api/auth/login', { method: 'POST', body: { name: 'Anurag P', password: 'TempPass123' } });
  check('temp password login works, mustChange', login2.ok === true && login2.mustChange === true);
  const H2 = { Authorization: 'Bearer ' + login2.token };
  const report2 = await req('/api/reports', { method: 'POST', headers: H2, body: { taskId: task.id, workedOn: 'Odometry node', completed: 'Node runs, error under 2%', githubLink: 'https://github.com/Sophon-001/sophon_here' } });
  check('assignee report submitted', report2.ok === true, JSON.stringify(report2));
  const review = await req(`/api/reports/${report2.id}/review`, { method: 'POST', headers: H, body: { decision: 'approve', note: 'Verified against ground truth.' } });
  check('lead/admin review approves', review.ok === true);
  const pass = await req(`/api/passport/${anurag.id}`, { headers: H });
  check('Passport contribution auto-created on approval', Array.isArray(pass.contributions) && pass.contributions.length === 1, `contributions=${(pass.contributions || []).length}`);
  const comp = await req('/api/components', { method: 'POST', headers: H, body: { name: 'Test Sensor', category: 'Sensors', quantityOwned: 3, quantityAvailable: 3, location: 'Lab' } });
  check('component added to inventory', comp.ok === true);
  const proc = await req('/api/procurements', { method: 'POST', headers: H, body: { name: 'Test Motor', quantity: 2, justification: 'Needed for rover drive — no suitable motor in inventory', unitPrice: 1200 } });
  check('procurement submitted to Prajwal', proc.ok === true && proc.inventoryWarning === null, JSON.stringify(proc));
  const intel = await req('/api/intelligence', { headers: H });
  check('intelligence runs on real records', Array.isArray(intel.findings));
  const ask = await req('/api/ask', { method: 'POST', headers: H2, body: { question: 'what am I supposed to do today' } });
  check('Intelligence Core answers from records', typeof ask.answer === 'string' && ask.answer.length > 10, ask.answer);
  console.log('\n' + out.split('\n').slice(0, 5).join('\n'));
  server.kill();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('SMOKE ERROR', e); server.kill(); process.exit(1); });
