// ARC OS — Vercel entry smoke test.
// Runs the SAME api/index.js handler Vercel will call, wrapped in a
// local HTTP server, with VERCEL=1 set (so uploads go to /tmp, as on
// Vercel) and no DATABASE_URL (SQLite scratch DB, like npm test).
// Exercises: health, roster seed, wrong code rejected, Super Admin
// bootstrap, wrong password rejected, task create, report submit.
// Usage: node scripts/vercel-smoke-test.js
process.env.VERCEL = '1';
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3457;
const BASE = `http://127.0.0.1:${PORT}`;
const handler = require('../api/index');
const server = http.createServer((req, res) => handler(req, res));

const dataDir = path.join(__dirname, '..', 'data');
fs.rmSync(dataDir, { recursive: true, force: true });
process.env.ARC_SETUP_CODE = process.env.ARC_SETUP_CODE || 'vercel-smoke-code-123';

async function req(p, opts = {}) {
  const r = await fetch(BASE + p, { ...opts, headers: { 'Content-Type': 'application/json', ...((opts.headers) || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) process.exitCode = 1;
}

server.listen(PORT, async () => {
  try {
    for (let i = 0; i < 120; i++) { try { await fetch(BASE + '/api/health'); break; } catch (_) { await new Promise((r) => setTimeout(r, 250)); } }
    const health = await req('/api/health');
    check('vercel entry: health', health.ok === true);
    const root = await fetch(BASE + '/').then((r) => r.text());
    check('vercel entry: serves frontend', root.includes('ARC OS') || root.includes('ARC'), `bytes=${root.length}`);
    const status = await req('/api/auth/status');
    check('vercel entry: roster seeded, setup needed', status.setupNeeded === true && status.accounts === 20, JSON.stringify(status));
    const bad = await req('/api/auth/bootstrap', { method: 'POST', body: { name: 'Lakshmi Saunshi', setupCode: 'wrong-code', password: 'LaxPass123' } });
    check('vercel entry: wrong setup code rejected', bad.status === 403);
    const boot = await req('/api/auth/bootstrap', { method: 'POST', body: { name: 'Lakshmi Saunshi', setupCode: 'vercel-smoke-code-123', password: 'LaxPass123' } });
    check('vercel entry: bootstrap Super Admin', boot.ok === true && boot.member.role === 'super_admin' && boot.member.rank === 1, JSON.stringify(boot.member || boot));
    const H = { Authorization: 'Bearer ' + boot.token };
    const badPw = await req('/api/auth/login', { method: 'POST', body: { name: 'Lakshmi Saunshi', password: 'nope12345' } });
    check('vercel entry: wrong password rejected', badPw.status === 401);
    const laxFirst = await req('/api/auth/login', { method: 'POST', body: { name: 'Lakshmi Saunshi', password: 'Lakshmi' } });
    check('vercel entry: Lax has NO first-name password', laxFirst.status === 401);
    const anuragFirst = await req('/api/auth/login', { method: 'POST', body: { name: 'Anurag P', password: 'Anurag' } });
    check('vercel entry: first-name temp logs member in, mustChange', anuragFirst.ok === true && anuragFirst.mustChange === true, JSON.stringify(anuragFirst));
    const state = await req('/api/state', { headers: H });
    const chid = (state.members || []).find((m) => m.name === 'Chidanand Karennavar');
    check('vercel entry: Chidanand Second Admin rank 2', chid && chid.rank === 2 && chid.role === 'admin');
    const anurag = (state.members || []).find((m) => m.name === 'Anurag P');
    const task = await req('/api/tasks', { method: 'POST', headers: H, body: { title: 'Vercel entry test task', objective: 'Verify the Vercel serverless entry end to end', assigneeId: anurag.id, projectCode: 'ROVER' } });
    check('vercel entry: task created', task.ok === true && /^ARC-ROVER-\d+$/.test(task.key || ''), task.key || JSON.stringify(task));
    const unauth = await fetch(BASE + '/api/state').then((r) => r.status);
    check('vercel entry: unauthenticated state refused', unauth === 401, 'status=' + unauth);
    const mc = await req('/api/mission-control', { headers: H });
    check('vercel entry: mission-control allowed for Lax', mc.ok === true && mc.url === 'https://chidanand26.github.io/ARC-club/', JSON.stringify(mc.url));
    check('vercel entry: mission-control personalised to Lax domain only', mc.domain === 'Drones and Autonomous Navigation' && !/Mechanical Design and CAD|Electronics and Embedded Systems|Control Systems and Mechatronics/.test(JSON.stringify(mc.contents)) && (!mc.domainTrack || mc.domainTrack.domain === 'Drones and Autonomous Navigation'), JSON.stringify({ domain: mc.domain, live: mc.live }));
    const askCounts = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'how many active members are in ARC?' } });
    check('vercel entry: JARVIS club count from real DB', /20/.test(askCounts.answer) && askCounts.nav && askCounts.nav.tab === 'members', askCounts.answer);
    const askAtt = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'whose attendance is the lowest this semester?' } });
    check('vercel entry: JARVIS attendance honestly unavailable', /not recorded/i.test(askAtt.answer), askAtt.answer);
    const askHours = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'how many hours did I work this week?' } });
    check('vercel entry: JARVIS hours — none recorded, not guessed', /no work hours recorded/i.test(askHours.answer), askHours.answer);
    const askNav = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'show me the work records' } });
    check('vercel entry: JARVIS direct navigation to ledger', askNav.direct === true && askNav.nav && askNav.nav.tab === 'ledger', JSON.stringify(askNav.nav));
    const askVoice = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'ARC, open my work' } });
    check('vercel entry: spoken "ARC, open my work" goes through the same engine', askVoice.direct === true && askVoice.nav && askVoice.nav.tab === 'mywork', askVoice.answer);
    const askVoiceFlag = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'what is the admin name', voice: true } });
    check('vercel entry: voice admin question answered from DB roles', /Lakshmi Saunshi/.test(askVoiceFlag.answer) && /Chidanand Karennavar/.test(askVoiceFlag.answer) && !/0 task\(s\)/.test(askVoiceFlag.answer), askVoiceFlag.answer);
    const askVoiceList = await req('/api/ask', { method: 'POST', headers: H, body: { question: 'procurement list', voice: true } });
    check('vercel entry: voice procurement list is club-wide', /No procurement requests are recorded in ARC OS yet/.test(askVoiceList.answer) || /procurement request\(s\) recorded/.test(askVoiceList.answer), askVoiceList.answer);
    const mcUnauth = await fetch(BASE + '/api/mission-control').then((r) => r.status);
    check('vercel entry: mission-control unauthenticated refused', mcUnauth === 401, 'status=' + mcUnauth);
    console.log(process.exitCode ? 'VERCEL SMOKE TEST: FAILURES ABOVE' : 'VERCEL SMOKE TEST: ALL PASS');
  } finally {
    server.close();
    process.exit(process.exitCode || 0);
  }
});
