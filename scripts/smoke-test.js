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
  // Wait for the server (fresh-DB seeding hashes 19 first-name
  // temporary passwords; allow up to 30 s for a slow cold start).
  for (let i = 0; i < 120; i++) { try { await fetch(BASE + '/api/health'); break; } catch (_) { await new Promise((r) => setTimeout(r, 250)); } }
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
  // First-name temporary passwords (Lax: first name only, for now).
  // Lax's own account is the exception — no first-name password for her.
  const laxFirst = await req('/api/auth/login', { method: 'POST', body: { name: 'Lakshmi Saunshi', password: 'Lakshmi' } });
  check('first-name temps: Lax has NO first-name password', laxFirst.status === 401, laxFirst.error || 'logged in');
  const srijaLogin = await req('/api/auth/login', { method: 'POST', body: { name: 'Srija', password: 'Srija' } });
  check('first-name temps: 5-char first name logs in, mustChange', srijaLogin.ok === true && srijaLogin.mustChange === true, JSON.stringify(srijaLogin));
  const HS = { Authorization: 'Bearer ' + srijaLogin.token };
  const rakeshLogin = await req('/api/auth/login', { method: 'POST', body: { name: 'Dr Rakesh Tapaskar', password: 'Rakesh' } });
  check('first-name temps: Rakesh (not "Dr") logs in', rakeshLogin.ok === true && rakeshLogin.mustChange === true);
  const drLogin = await req('/api/auth/login', { method: 'POST', body: { name: 'Dr Rakesh Tapaskar', password: 'Dr' } });
  check('first-name temps: "Dr" is not a password', drLogin.status === 401);
  const firstNames = state.members.map((m) => m.name.replace(/^Dr\.?\s+/i, '').split(/\s+/)[0]);
  check('first-name temps: all 20 first names unique', new Set(firstNames).size === 20, firstNames.join(','));
  const shortNames = state.members.filter((m) => m.name !== 'Lakshmi Saunshi').map((m) => m.name.replace(/^Dr\.?\s+/i, '').split(/\s+/)[0]).filter((f) => f.length < 8);
  check('first-name temps: 15 of 19 others are under 8 chars (only Chidanand, Pavanashree, Mrutyunjay, Sampoorna are 8+; Lax at 7 makes 16 of 20 overall)', shortNames.length === 15, `${shortNames.length} short: ${shortNames.join(',')}`);
  const changed = await req('/api/auth/change-password', { method: 'POST', headers: HS, body: { current: 'Srija', next: 'SrijaNew123' } });
  check('first-name temps: forced change to 8+ password works', changed.ok === true, JSON.stringify(changed));
  const srijaNew = await req('/api/auth/login', { method: 'POST', body: { name: 'Srija', password: 'SrijaNew123' } });
  check('first-name temps: new password works, old first name does not', srijaNew.ok === true && (await req('/api/auth/login', { method: 'POST', body: { name: 'Srija', password: 'Srija' } })).status === 401);
  const fnp = await req('/api/admin/first-name-passwords', { method: 'POST', headers: H, body: {} });
  check('admin: Lax issues first-name temps to all without a real password', fnp.ok === true && fnp.issued.length === 18 && fnp.skipped.includes('Lakshmi Saunshi') && fnp.skipped.includes('Srija'), `issued=${(fnp.issued || []).length} skipped=${(fnp.skipped || []).join(',')}`);
  const chidLogin = await req('/api/auth/login', { method: 'POST', body: { name: 'Chidanand Karennavar', password: 'Chidanand' } });
  check('first-name temps: Chidanand logs in with first name', chidLogin.ok === true);
  const HC = { Authorization: 'Bearer ' + chidLogin.token };
  const chidHack = await req('/api/admin/temp-password', { method: 'POST', headers: HC, body: { memberId: lax.id, tempPassword: 'HackPass123' } });
  check('admin: Chidanand CANNOT change Lax password (403)', chidHack.status === 403, chidHack.error || 'allowed');
  const chidAccounts = await req('/api/admin/accounts', { headers: HC });
  check('admin: Chidanand cannot list accounts (403)', chidAccounts.status === 403);
  const chidFnp = await req('/api/admin/first-name-passwords', { method: 'POST', headers: HC, body: {} });
  check('admin: Chidanand cannot issue first-name temps (403)', chidFnp.status === 403);
  const shortTemp = await req('/api/admin/temp-password', { method: 'POST', headers: H, body: { memberId: anurag.id, tempPassword: 'short' } });
  check('admin: arbitrary short temp password still rejected (8+ rule kept)', shortTemp.status === 400, shortTemp.error || 'allowed');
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
  // Mission Control add-on: Members & Leads only, server-side.
  const mcLax = await req('/api/mission-control', { headers: H });
  check('mission-control: Lax allowed', mcLax.ok === true && mcLax.url === 'https://chidanand26.github.io/ARC-club/', JSON.stringify(mcLax.url));
  const mcMember = await req('/api/mission-control', { headers: H2 });
  check('mission-control: member (Anurag) allowed', mcMember.ok === true, JSON.stringify(mcMember));
  const mcUnauth = await fetch(BASE + '/api/mission-control').then((r) => r.status);
  check('mission-control: unauthenticated refused', mcUnauth === 401, 'status=' + mcUnauth);
  // Faculty (Tapaskar) and Mentor (Prajwal) must get 403.
  for (const [fname, label] of [['Dr Rakesh Tapaskar', 'faculty'], ['Prajwal', 'mentor']]) {
    const fm = state.members.find((m) => m.name === fname);
    await req('/api/admin/temp-password', { method: 'POST', headers: H, body: { memberId: fm.id, tempPassword: 'TempPass123' } });
    const flogin = await req('/api/auth/login', { method: 'POST', body: { name: fname, password: 'TempPass123' } });
    const HF = { Authorization: 'Bearer ' + flogin.token };
    const mcF = await req('/api/mission-control', { headers: HF });
    check(`mission-control: ${label} (${fname}) refused`, mcF.status === 403, mcF.error || 'ok');
  }
  // JARVIS Club Data Intelligence upgrade — real records, real names only.
  const askQ = async (question, headers) => req('/api/ask', { method: 'POST', headers: headers || H, body: { question } });
  const aCounts = await askQ('how many active members are in ARC?');
  check('jarvis: club count from real DB', /20/.test(aCounts.answer) && aCounts.nav && aCounts.nav.tab === 'members', aCounts.answer);
  const aAtt = await askQ('whose attendance is the lowest this semester?');
  check('jarvis: attendance honestly unavailable', /not recorded/i.test(aAtt.answer) && !/lowest attendance percentage at \d/.test(aAtt.answer), aAtt.answer);
  const task2 = await req('/api/tasks', { method: 'POST', headers: H, body: { title: 'Test sensor calibration', objective: 'Calibrate the test sensor and record the readings', assigneeId: anurag.id, projectCode: 'ROVER', dueDate: '2026-12-20' } });
  check('jarvis setup: second task created', task2.ok === true, task2.key);
  const report3 = await req('/api/reports', { method: 'POST', headers: H2, body: { taskId: task2.id, workedOn: 'Sensor calibration', completed: 'Readings recorded' } });
  check('jarvis setup: second report submitted (awaiting review)', report3.ok === true, JSON.stringify(report3));
  const sess = await req('/api/ledger/start', { method: 'POST', headers: H2, body: { description: 'Odometry work' } });
  check('jarvis setup: ledger session started', sess.ok === true, JSON.stringify(sess));
  const { DatabaseSync } = require('node:sqlite');
  const sq = new DatabaseSync(path.join(dataDir, 'arc-os.db'));
  sq.prepare("UPDATE ledger_sessions SET started_at = datetime('now', '-150 minutes') WHERE id = ?").run(sess.id);
  sq.close();
  const stop = await req(`/api/ledger/${sess.id}/stop`, { method: 'POST', headers: H2, body: { outcome: 'Odometry done' } });
  check('jarvis setup: ledger stop records 150 minutes', stop.durationMinutes === 150, 'durationMinutes=' + stop.durationMinutes);
  const aHours = await askQ('how many hours did Anurag P work this week?', H2);
  check('jarvis: hours from recorded ledger only', /2 hours 30 minutes/.test(aHours.answer) && aHours.nav && aHours.nav.tab === 'ledger', aHours.answer);
  const aWork = await askQ('what has Anurag P worked on today?', H2);
  check('jarvis: work history details, submitted not approved', /awaiting lead review/.test(aWork.answer) && /Test sensor calibration|Test wheel odometry/.test(aWork.answer), aWork.answer);
  const aShreyas = await askQ('has Shreyas done any work today?');
  check('jarvis: unknown name not fabricated', /no member called Shreyas/i.test(aShreyas.answer), aShreyas.answer);
  const aAuto = await askQ('what has the autonomy team done this week?');
  check('jarvis: no autonomy team invented', /no "autonomy team"/i.test(aAuto.answer), aAuto.answer);
  const aRakesh = await askQ('has Rakesh Sir assigned me anything?', H2);
  check('jarvis: faculty activity — no assignment found', /No task assigned by Dr Rakesh Tapaskar/.test(aRakesh.answer), aRakesh.answer);
  const aPrajwalMsg = await askQ('has Prajwal sent me any messages?', H2);
  check('jarvis: messages search — none found, no fabrication', /No matching message was found/.test(aPrajwalMsg.answer), aPrajwalMsg.answer);
  const aMeet = await askQ('are there any meetings lined up?');
  check('jarvis: meetings — none recorded', /No meetings are recorded/.test(aMeet.answer) && aMeet.nav && aMeet.nav.tab === 'meetings', aMeet.answer);
  const creq = await req('/api/component-requests', { method: 'POST', headers: H2, body: { componentId: comp.id, quantity: 1, reason: 'Need for rover test' } });
  check('jarvis setup: component request created', creq.ok === true, JSON.stringify(creq));
  const aComp = await askQ('what is the current status of my component request?', H2);
  check('jarvis: component request status + nav', /Pending Prajwal/.test(aComp.answer) && aComp.nav && aComp.nav.tab === 'inventory', aComp.answer);
  const proc2 = await req('/api/procurements', { method: 'POST', headers: H2, body: { name: 'Test Sensor Module', quantity: 1, justification: 'Needed for calibration' } });
  check('jarvis setup: procurement created', proc2.ok === true, JSON.stringify(proc2));
  const aProc = await askQ('what is the current status of my procurement request?', H2);
  check('jarvis: procurement status + nav', /Submitted to Prajwal/.test(aProc.answer) && aProc.nav && aProc.nav.tab === 'procurement', aProc.answer);
  const proj = await req('/api/projects', { method: 'POST', headers: H, body: { code: 'ROVER', name: 'Rover', domain: 'Perception' } });
  check('jarvis setup: project ROVER created', proj.ok === true, JSON.stringify(proj));
  const taskB = await req('/api/tasks', { method: 'POST', headers: H, body: { title: 'Rover drive test', objective: 'Drive the rover and record failures', assigneeId: anurag.id, projectId: proj.id, projectCode: 'ROVER' } });
  check('jarvis setup: blocked task created', taskB.ok === true, taskB.key);
  await req(`/api/tasks/${taskB.id}/status`, { method: 'POST', headers: H2, body: { status: 'Blocked' } });
  const aDelay = await askQ('what is delaying the rover project?');
  check('jarvis: cross-module delay analysis', /Blocked/.test(aDelay.answer) && /ROVER/.test(aDelay.answer), aDelay.answer);
  const aNav = await askQ('show me the work records', H2);
  check('jarvis: direct navigation to work records', aNav.direct === true && aNav.nav && aNav.nav.tab === 'ledger', JSON.stringify(aNav.nav));
  const aAttNav = await askQ('take me to the attendance record');
  check('jarvis: attendance navigation refused honestly', /not recorded/i.test(aAttNav.answer), aAttNav.answer);
  const aPerm = await askQ('how many hours did Srushti Joshi work this week?', H2);
  check('jarvis: permission — member cannot see other-domain hours', /outside your team/.test(aPerm.answer), aPerm.answer);
  const tap = state.members.find((m) => m.name === 'Dr Rakesh Tapaskar');
  await req('/api/admin/temp-password', { method: 'POST', headers: H, body: { memberId: tap.id, tempPassword: 'TempPass123' } });
  const tapLogin = await req('/api/auth/login', { method: 'POST', body: { name: 'Dr Rakesh Tapaskar', password: 'TempPass123' } });
  const HT = { Authorization: 'Bearer ' + tapLogin.token };
  const aFac = await askQ('how many active members are in ARC?', HT);
  check('jarvis: faculty gets club-wide count', /20 active members/.test(aFac.answer), aFac.answer);
  const aOpenFac = await askQ('open the task assigned by faculty', H2);
  check('jarvis: open faculty task — none found, not fabricated', /No matching task was found/.test(aOpenFac.answer), aOpenFac.answer);
  const aTeam = await askQ('what has my team completed today?', H2);
  check('jarvis: my team = own domain', /Perception/.test(aTeam.answer), aTeam.answer);
  // Wake-word detection: pure function extracted from the served app.js.
  const appJsText = await fetch(BASE + '/app.js').then((r) => r.text());
  const fnSrc = appJsText.match(/function detectWakeWord[\s\S]*?\n\}/);
  check('wake-word: detectWakeWord present in frontend', !!fnSrc);
  const detectWakeWord = fnSrc ? eval('(' + fnSrc[0] + ')') : null;
  check('wake-word: "ARC" triggers', !!detectWakeWord && detectWakeWord('ARC') !== null && detectWakeWord('ARC').command === '');
  check('wake-word: "ARC, how many meetings" triggers with command', !!detectWakeWord && /how many meetings/.test(detectWakeWord('ARC, how many meetings do I have today?').command));
  check('wake-word: "archive" does not trigger', !!detectWakeWord && detectWakeWord('archive this') === null);
  check('wake-word: "shark" does not trigger', !!detectWakeWord && detectWakeWord('shark') === null);
  check('wake-word: "hey arc" triggers', !!detectWakeWord && detectWakeWord('hey arc') !== null);
  check('wake-word: "arcade" does not trigger', !!detectWakeWord && detectWakeWord('arcade') === null);
  const indexHtml = await fetch(BASE + '/').then((r) => r.text());
  check('hands-free: toggle, states and interrupt present, no always-listening claim', appJsText.includes('handsfree-btn') && appJsText.includes('HANDS-FREE') && appJsText.includes('hf-state') && appJsText.includes('hf-interrupt-btn') && indexHtml.includes('INTERRUPT') && !/always listening/i.test(appJsText) && indexHtml.includes('stores no background audio'));
  check('frontend: ask answers render navigation actions', appJsText.includes('showAskAnswer') && appJsText.includes('navigateTo') && appJsText.includes('navFilter'));
  check('frontend: ledger view lists recorded sessions', appJsText.includes('/ledger') && appJsText.includes('Recorded time'));
  const appJs = await fetch(BASE + '/app.js').then((r) => r.text());
  check('frontend: Mission Control tab + gate present, no admin label in tab code', appJs.includes('MISSION CONTROL') && appJs.includes('/mission-control') && appJs.includes('canMissionControl'), `bytes=${appJs.length}`);
  check('frontend: first-name temp button + endpoint in Settings', appJs.includes('firstname-btn') && appJs.includes('SET FIRST-NAME TEMP PASSWORDS FOR ALL') && appJs.includes('/admin/first-name-passwords'));
  check('frontend: no "Super Admin" label in served app.js', !appJs.includes('Super Admin'));
  console.log('\n' + out.split('\n').slice(0, 5).join('\n'));
  server.kill();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('SMOKE ERROR', e); server.kill(); process.exit(1); });
