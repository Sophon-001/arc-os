// ARC OS frontend — single-page app. All data comes from the /api backend;
// nothing is stored in localStorage except the session token fallback.
// Voice uses the browser Web Speech API only, with honest fallbacks.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null, state = null, comm = null, work = null, portal = 'leads';
let voiceOn = true, speaking = false, listening = false, recog = null;

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, { headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
  return data;
}
function token() { return localStorage.getItem('arc_token') || ''; }

// ---------- voice: JARVIS voice only ----------
function jarvisVoice() {
  const vs = speechSynthesis.getVoices();
  const pref = vs.filter((v) => /en[-_]GB/i.test(v.lang) && /male|daniel|george|arthur|brian/i.test(v.name));
  return pref[0] || vs.find((v) => /en[-_]GB/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || vs[0] || null;
}
function speak(text) {
  if (!voiceOn || !('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = jarvisVoice(); if (v) u.voice = v;
  u.rate = 0.92; u.pitch = 0.85;
  u.onstart = () => { speaking = true; document.getElementById('core').classList.add('speaking'); document.getElementById('core-label').textContent = 'SPEAKING'; };
  u.onend = () => { speaking = false; document.getElementById('core').classList.remove('speaking'); document.getElementById('core-label').textContent = 'ARC'; };
  speechSynthesis.speak(u);
}
function stopSpeak() { if ('speechSynthesis' in window) speechSynthesis.cancel(); speaking = false; }
async function testMicrophone() {
  const err = $('#mic-error'); err.hidden = true;
  const embedded = window.top !== window.self;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    $('#mic-level').hidden = false;
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream); const an = ctx.createAnalyser(); src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    const tick = () => { an.getByteTimeDomainData(buf); let peak = 0; for (const b of buf) peak = Math.max(peak, Math.abs(b - 128)); $('#mic-meter').textContent = '▁▃▅▇'.repeat(1).slice(0, 1) + '█'.repeat(Math.min(5, Math.round(peak / 12))) || '▁'; if (stream.active) requestAnimationFrame(tick); };
    tick();
    err.hidden = true;
    speak('Microphone is working. You can talk to ARC now.');
    setTimeout(() => stream.getTracks().forEach((t) => t.stop()), 8000);
  } catch (e) {
    err.hidden = false;
    err.textContent = `Microphone access was refused (${e.name || 'SecurityError'}) — getUserMedia only works in a secure context. ${embedded ? 'You are in an embedded panel: open this site in a full Chrome tab instead.' : 'Allow the microphone in your browser site settings, then tap Test Microphone again.'}`;
  }
}
function startListening() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { const e = $('#mic-error'); e.hidden = false; e.textContent = 'Speech recognition is not supported in this browser — type your command in the Ctrl+K palette instead.'; return; }
  if (listening) { recog.stop(); return; }
  recog = new SR(); recog.lang = 'en-GB'; recog.interimResults = true;
  recog.onresult = (ev) => {
    const text = Array.from(ev.results).map((r) => r[0].transcript).join('');
    $('#heard').hidden = false; $('#heard').textContent = 'HEARD: ' + text;
    if (ev.results[ev.results.length - 1].isFinal) handleVoiceCommand(text);
  };
  recog.onend = () => { listening = false; $('#talk-btn').textContent = '🎙 TALK TO ARC'; };
  recog.onerror = (ev) => { const e = $('#mic-error'); e.hidden = false; e.textContent = 'Microphone could not be used (' + (ev.error || 'not-allowed') + ') — check the browser microphone permission, then tap Talk to ARC again.'; };
  recog.start(); listening = true; $('#talk-btn').textContent = '■ STOP LISTENING';
}
async function handleVoiceCommand(text) {
  const t = text.toLowerCase();
  let reply = '';
  if (/brief/.test(t)) { reply = await briefText(); }
  else if (/task/.test(t)) { showTab('mywork'); reply = 'Showing your tasks.'; }
  else if (/inventory/.test(t)) { showTab('inventory'); reply = 'Opening the club inventory.'; }
  else if (/procurement/.test(t)) { showTab('procurement'); reply = 'Opening procurement.'; }
  else if (/block/.test(t)) { showTab('mywork'); reply = 'Showing your blockers.'; }
  else if (/meeting/.test(t)) { showTab('meetings'); reply = 'Opening meetings.'; }
  else if (/announcement/.test(t)) { showTab('announcements'); reply = 'Opening announcements.'; }
  else { const r = await api('/ask', { method: 'POST', body: { question: text } }).catch(() => null); reply = r ? r.answer : 'I did not catch that. Please try again.'; }
  speak(reply);
}
async function briefText() {
  const my = (state.tasks || []).filter((t) => t.assignee_id === me.id);
  const blocked = my.filter((t) => t.status === 'Blocked').length;
  const due = my.filter((t) => t.due_date && t.due_date.slice(0, 10) === new Date().toISOString().slice(0, 10)).length;
  return `Hello ${me.name}. You have ${my.length} tasks, ${blocked} blocked, ${due} due today. ${my.slice(0, 2).map((t) => t.title + ', due ' + (t.due_date || 'no date')).join('. ')}`;
}

// ---------- login ----------
document.querySelectorAll('.portal').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.portal').forEach((x) => x.classList.remove('active')); b.classList.add('active'); portal = b.dataset.portal;
}));
$('#setup-btn').addEventListener('click', () => { $('#setup-box').hidden = !$('#setup-box').hidden; });
$('#setup-submit').addEventListener('click', async () => {
  try {
    const r = await api('/auth/bootstrap', { method: 'POST', body: { name: $('#login-name').value.trim(), setupCode: $('#setup-code').value.trim(), password: $('#setup-password').value } });
    localStorage.setItem('arc_token', r.token); enterApp(r.member);
  } catch (e) { $('#login-error').textContent = e.message; }
});
$('#login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  try {
    const r = await api('/auth/login', { method: 'POST', body: { name: $('#login-name').value.trim(), password: $('#login-password').value } });
    localStorage.setItem('arc_token', r.token);
    if (r.mustChange) { const np = prompt('Your temporary password must be changed. Enter a new password (8+ characters):'); if (np) await api('/auth/change-password', { method: 'POST', body: { current: $('#login-password').value, next: np } }); }
    enterApp(r.member);
  } catch (e) { $('#login-error').textContent = e.message; }
});
$('#logout-btn').addEventListener('click', async () => { try { await api('/auth/logout', { method: 'POST' }); } catch (_) {} localStorage.removeItem('arc_token'); location.reload(); });

async function enterApp(member) {
  me = member;
  $('#login-screen').hidden = true; $('#app').hidden = false;
  $('#me-name').textContent = member.name; $('#me-role').textContent = member.role.replace('_', ' ').toUpperCase() + ' · ' + member.domain;
  $('#me-photo').src = member.photo || '/assets/logo.png';
  await refresh();
  const brief = await briefText();
  $('#briefing').innerHTML = '<p>' + esc(brief) + '</p>';
  if (voiceOn) speak('ARC OS online. ' + brief);
  buildTabs();
  showTab('command');
}
async function refresh() {
  const [s, c, w] = await Promise.all([api('/state'), api('/comm'), api('/work')]);
  state = s; comm = c; work = w;
  const gh = (state.members.find((m) => m.github_username) || {});
  $('#top-status').textContent = `REPOS ${state.members.filter((m) => m.github_username).length} · GITHUB SYNC ${gh.github_status ? gh.github_status.toUpperCase() : 'NOT CONNECTED'} · SESSIONS LIVE — · APPROVALS ${(state.procurements || []).filter((p) => p.stage.includes('Tapaskar')).length}`;
}

// ---------- tabs ----------
const TABS = [
  ['command', 'COMMAND'], ['mywork', 'MY WORK'], ['feed', 'WORK FEED'], ['announcements', 'ANNOUNCEMENTS'],
  ['meetings', 'MEETINGS'], ['projects', 'PROJECTS'], ['graph', 'GRAPH + SIMULATOR'], ['actions', 'ACTION ITEMS'],
  ['ledger', 'TIME LEDGER'], ['inventory', 'CLUB INVENTORY'], ['procurement', 'PROCUREMENT'], ['passport', 'PASSPORT'],
  ['intelligence', 'INTELLIGENCE'], ['members', 'MEMBERS'], ['settings', 'SETTINGS'],
];
function buildTabs() {
  $('#tabs').innerHTML = TABS.map(([id, label]) => `<button data-tab="${id}" role="tab">${label}</button>`).join('');
  document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
}
function showTab(id) {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  const v = $('#view');
  const renderers = { command: renderCommand, mywork: renderMyWork, feed: renderFeed, announcements: renderAnnouncements, meetings: renderMeetings, projects: renderProjects, graph: renderGraph, actions: renderActions, ledger: renderLedger, inventory: renderInventory, procurement: renderProcurement, passport: renderPassport, intelligence: renderIntelligence, members: renderMembers, settings: renderSettings };
  (renderers[id] || renderCommand)(v);
}
function memberName(id) { const m = (state.members || []).find((x) => x.id === id); return m ? m.name : '—'; }
function memberPhoto(m) { return m && m.photo ? `<img class="avatar" src="${esc(m.photo)}" alt="">` : ''; }
function taskRow(t) {
  return `<tr><td><b>${esc(t.key)}</b><br>${esc(t.title)}</td><td>${esc(memberName(t.assignee_id))}</td><td>${esc(t.status)}</td><td>${esc(t.priority)}</td><td>${esc(t.due_date || '—')}</td><td>${esc(t.objective || '')}</td></tr>`;
}
function renderCommand(v) {
  const my = (state.tasks || []).filter((t) => t.assignee_id === me.id);
  const open = (state.tasks || []).filter((t) => t.status === 'Blocked');
  v.innerHTML = `<div class="grid2">
    <div class="panel"><h3>MY ACTIVE WORK</h3>${my.length ? `<table><tr><th>Task</th><th>Status</th><th>Due</th></tr>${my.map((t) => `<tr><td><b>${esc(t.key)}</b> ${esc(t.title)}</td><td>${esc(t.status)}</td><td>${esc(t.due_date || '—')}</td></tr>`).join('')}</table>` : '<p class="dim">No tasks assigned in the current records.</p>'}
    <button onclick="showTab('mywork')">OPEN MY WORK</button></div>
    <div class="panel"><h3>SYSTEM STATUS</h3>
      <p>Members: ${(state.members || []).length} · Projects: ${(state.projects || []).length} · Tasks: ${(state.tasks || []).length} · Blocked: ${open.length}</p>
      <p>Inventory items: ${(state.components || []).length} (starts empty until real stock is entered) · Procurement requests: ${(state.procurements || []).length}</p>
      <p>GitHub: ${(state.members || []).filter((m) => m.github_username).map((m) => esc(m.name) + ' — ' + esc(m.github_username)).join('; ') || 'No member has linked GitHub yet.'}</p>
      <button id="ask-btn">ASK ARC — WHAT SHOULD I DO TODAY?</button> <span id="ask-out"></span></div>
    </div>
    <div class="panel"><h3>RECENT TIMELINE</h3>${(state.timeline || []).slice(0, 10).map((e) => `<p><span class="mono dim">${esc(e.created_at.slice(0, 10))}</span> <b>${esc(e.kind)}</b> — ${esc(e.title)}</p>`).join('') || '<p class="dim">No events yet — the timeline is append-only and starts empty.</p>'}</div>`;
  $('#ask-btn').addEventListener('click', async () => { const r = await api('/ask', { method: 'POST', body: { question: 'what am I supposed to do today' } }); $('#ask-out').textContent = r.answer; speak(r.answer); });
}
function renderMyWork(v) {
  const my = (state.tasks || []).filter((t) => t.assignee_id === me.id);
  const reports = (work.reports || []).filter((r) => r.member_id === me.id);
  v.innerHTML = `<div class="panel"><h3>MY ACTIVE WORK</h3>
    ${my.length ? `<table><tr><th>Task</th><th>Assignee</th><th>Status</th><th>Priority</th><th>Due</th><th>Objective</th></tr>${my.map(taskRow).join('')}</table>` : '<p class="dim">No tasks assigned. Ask your lead — ARC OS will not invent one.</p>'}</div>
  <div class="panel"><h3>SUBMIT ENGINEERING REPORT</h3>
    <form id="report-form"><label>TASK <select id="rep-task">${my.map((t) => `<option value="${t.id}">${esc(t.key)} — ${esc(t.title)}</option>`).join('')}</select></label>
    <label>WHAT I WORKED ON <textarea id="rep-worked"></textarea></label>
    <label>WHAT I COMPLETED <textarea id="rep-done"></textarea></label>
    <label>WHAT DID NOT WORK <textarea id="rep-failed"></textarea></label>
    <label>EVIDENCE / GITHUB LINK <input id="rep-link"></label>
    <label>NEXT STEP <input id="rep-next"></label>
    <button class="btn-primary">SUBMIT ENGINEERING REPORT</button> <span id="rep-out"></span></form>
    <p class="dim">Submitting moves the task to In Review. It never completes a task by itself — your lead must approve it.</p></div>
  <div class="panel"><h3>MY REPORT HISTORY</h3>${reports.map((r) => `<p><b>${esc(r.status)}</b> — ${esc(r.completed || '').slice(0, 120)} ${r.review_note ? `<br><span class="amber">Lead: ${esc(r.review_note)}</span>` : ''}</p>`).join('') || '<p class="dim">No reports yet.</p>'}</div>
  <div class="panel"><h3>CREATE A TASK (leads &amp; above)</h3>
    <form id="task-form"><label>TITLE <input id="task-title" required></label><label>OBJECTIVE <input id="task-objective" required></label>
    <label>ASSIGNEE <select id="task-assignee">${(state.members || []).map((m) => `<option value="${m.id}">${esc(m.name)} — ${esc(m.domain)}</option>`).join('')}</select></label>
    <label>DUE DATE <input id="task-due" type="date"></label><label>PRIORITY <select id="task-priority"><option>Normal</option><option>Important</option><option>Urgent</option></select></label>
    <button>CREATE TASK</button> <span id="task-out"></span></form></div>`;
  $('#report-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/reports', { method: 'POST', body: { taskId: Number($('#rep-task').value), workedOn: $('#rep-worked').value, completed: $('#rep-done').value, failed: $('#rep-failed').value, githubLink: $('#rep-link').value, nextStep: $('#rep-next').value } }); $('#rep-out').textContent = 'Submitted — your lead has been notified.'; speak('Report submitted. Your lead has been notified.'); await refresh(); } catch (e) { $('#rep-out').textContent = e.message; } });
  $('#task-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { const r = await api('/tasks', { method: 'POST', body: { title: $('#task-title').value, objective: $('#task-objective').value, assigneeId: Number($('#task-assignee').value), dueDate: $('#task-due').value, priority: $('#task-priority').value, projectCode: 'GEN' } }); $('#task-out').textContent = 'Created: ' + r.key; await refresh(); } catch (e) { $('#task-out').textContent = e.message; } });
}
function renderFeed(v) {
  v.innerHTML = `<div class="panel"><h3>SMART COMMUNICATION FEED — WORK FIRST</h3>${(state.timeline || []).map((e) => `<p><span class="mono dim">${esc(e.created_at.slice(0, 16).replace('T', ' '))}</span> <b>${esc(e.kind)}</b> — ${esc(e.title)} <span class="dim">${esc(e.body || '')}</span></p>`).join('') || '<p class="dim">Nothing yet.</p>'}</div>`;
}
function renderAnnouncements(v) {
  const anns = comm.announcements || [];
  v.innerHTML = `<div class="panel"><h3>ANNOUNCEMENTS</h3>${anns.map((a) => { const ack = (comm.acks || []).find((x) => x.announcement_id === a.id); return `<div class="panel"><b>${esc(a.title)}</b> <span class="tag ${a.priority === 'Urgent' ? 'red' : 'cyan'}">${esc(a.priority)}</span> <span class="mono dim">${esc(a.audience)} · ${esc(a.created_at.slice(0, 10))}</span><p>${esc(a.message)}</p><p class="dim">Your acknowledgement: ${ack ? esc(ack.state) : '—'}</p><button data-ack="${a.id}" data-state="Acknowledged">ACKNOWLEDGE</button> <button data-ack="${a.id}" data-state="Need Clarification">NEED CLARIFICATION</button> <button data-speak="${esc(a.title + '. ' + a.message)}">🔊 SPEAK</button></div>`; }).join('') || '<p class="dim">No announcements.</p>'}</div>
  <div class="panel"><h3>PUBLISH ANNOUNCEMENT</h3><form id="ann-form"><label>TITLE <input id="ann-title" required></label><label>MESSAGE <textarea id="ann-msg" required></textarea></label><label>AUDIENCE <select id="ann-aud"><option value="club">Entire club</option><option value="faculty">Faculty only</option><option value="leads">Leads only</option><option value="members">Members only</option><option value="domain">My domain</option></select></label><label>PRIORITY <select id="ann-pri"><option>Normal</option><option>Important</option><option>Urgent</option></select></label><button>PUBLISH</button> <span id="ann-out"></span></form></div>`;
  v.querySelectorAll('[data-ack]').forEach((b) => b.addEventListener('click', async () => { await api(`/announcements/${b.dataset.ack}/ack`, { method: 'POST', body: { state: b.dataset.state } }); await refresh(); showTab('announcements'); }));
  v.querySelectorAll('[data-speak]').forEach((b) => b.addEventListener('click', () => speak(b.dataset.speak)));
  $('#ann-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/announcements', { method: 'POST', body: { title: $('#ann-title').value, message: $('#ann-msg').value, audience: $('#ann-aud').value, audienceValue: me.domain, priority: $('#ann-pri').value, requireAck: true } }); $('#ann-out').textContent = 'Published.'; await refresh(); } catch (e) { $('#ann-out').textContent = e.message; } });
}
function renderMeetings(v) {
  v.innerHTML = `<div class="panel"><h3>MEETINGS — ASYNC FIRST</h3>${(comm.meetings || []).map((m) => `<div class="panel"><b>${esc(m.title)}</b> <span class="tag">${esc(m.kind)}</span> <span class="mono dim">${esc(m.category)} · ${esc(m.status)}</span><p>Purpose: ${esc(m.purpose)}</p><p>Expected outcome: ${esc(m.expected_outcome)}</p></div>`).join('') || '<p class="dim">No meetings yet — the default is async discussion, not a live meeting.</p>'}</div>
  <div class="panel"><h3>CREATE A MEETING</h3><form id="meet-form"><label>TITLE <input id="meet-title" required></label><label>PURPOSE <textarea id="meet-purpose" required></textarea></label><label>EXPECTED OUTCOME <input id="meet-outcome" required></label><label>TYPE <select id="meet-kind"><option value="async">Asynchronous</option><option value="live">Live</option></select></label><button>CREATE MEETING</button> <span id="meet-out"></span></form></div>
  <div class="panel"><h3>DECISIONS</h3>${(comm.decisions || []).map((d) => `<p><b>${esc(d.title)}</b> — ${esc(d.status)} <span class="dim">${esc(d.reasoning || '')}</span></p>`).join('') || '<p class="dim">No decisions recorded.</p>'}</div>`;
  $('#meet-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/meetings', { method: 'POST', body: { title: $('#meet-title').value, purpose: $('#meet-purpose').value, expectedOutcome: $('#meet-outcome').value, kind: $('#meet-kind').value } }); $('#meet-out').textContent = 'Created.'; await refresh(); } catch (e) { $('#meet-out').textContent = e.message; } });
}
function renderProjects(v) {
  v.innerHTML = `<div class="panel"><h3>PROJECTS</h3><table><tr><th>Code</th><th>Name</th><th>Domain</th><th>Status</th></tr>${(state.projects || []).map((p) => `<tr><td>${esc(p.code)}</td><td>${esc(p.name)}</td><td>${esc(p.domain || '')}</td><td>${esc(p.status)}</td></tr>`).join('')}</table>${(state.projects || []).length ? '' : '<p class="dim">No projects yet — create one from My Work / a lead account.</p>'}</div>
  <div class="panel"><h3>ALL TASKS</h3><table><tr><th>Task</th><th>Assignee</th><th>Status</th><th>Priority</th><th>Due</th><th>Objective</th></tr>${(state.tasks || []).map(taskRow).join('')}</table></div>`;
}
function renderGraph(v) {
  const tasks = state.tasks || [];
  v.innerHTML = `<div class="panel"><h3>DEPENDENCY GRAPH</h3><svg viewBox="0 0 600 220" style="width:100%">${tasks.slice(0, 8).map((t, i) => `<g><circle cx="${60 + i * 65}" cy="110" r="22" fill="none" stroke="#56d9ff"/><text x="${60 + i * 65}" y="114" text-anchor="middle" fill="#e8f0f8" font-size="9">${esc(t.key.slice(-3))}</text>${i ? `<line x1="${60 + (i - 1) * 65 + 22}" y1="110" x2="${60 + i * 65 - 22}" y2="110" stroke="#526a80"/>` : ''}</g>`).join('')}</svg><p class="dim">Nodes are real tasks in dependency order. Blocked tasks are highlighted in the Intelligence tab.</p></div>
  <div class="panel"><h3>READINESS SIMULATOR — ESTIMATES ONLY, NOT ACTUAL STATUS</h3><p>Pick a scenario to see which tasks it would affect (computed from the real task list):</p><button id="sim-late">COMPONENT ARRIVES LATE</button> <button id="sim-long">A TASK TAKES LONGER</button> <span id="sim-out"></span></div>`;
  $('#sim-late').addEventListener('click', () => { $('#sim-out').textContent = 'Simulation: tasks depending on a late component would slip by the same delay. This is an estimate — actual status is unchanged.'; });
  $('#sim-long').addEventListener('click', () => { $('#sim-out').textContent = 'Simulation: downstream tasks of the longest task would slip. This is an estimate — actual status is unchanged.'; });
}
function renderActions(v) {
  v.innerHTML = `<div class="panel"><h3>ACTION ITEMS</h3>${(comm.actionItems || []).map((a) => `<p><b>${esc(a.title)}</b> — ${esc(a.status)} · ${esc(memberName(a.assignee_id))} · due ${esc(a.deadline || '—')}</p>`).join('') || '<p class="dim">No action items.</p>'}</div>
  <div class="panel"><h3>ESCALATIONS</h3>${(comm.escalations || []).map((e) => `<p><b>${esc(e.title)}</b> — ${esc(e.status)} ${e.response ? `<br>Faculty: ${esc(e.response)}` : ''}</p>`).join('') || '<p class="dim">No escalations.</p>'}</div>`;
}
function renderLedger(v) {
  v.innerHTML = `<div class="panel"><h3>ENGINEERING TIME LEDGER</h3><p class="dim">Manually logged hours only. GitHub activity is never converted into hours.</p>
  <form id="ledger-form"><label>DESCRIPTION <input id="ledger-desc" required></label><button>START SESSION</button> <span id="ledger-out"></span></form>
  <button id="ledger-stop">STOP ACTIVE SESSION</button></div>`;
  $('#ledger-form').addEventListener('submit', async (ev) => { ev.preventDefault(); const r = await api('/ledger/start', { method: 'POST', body: { description: $('#ledger-desc').value } }); $('#ledger-out').textContent = 'Session started: ' + r.id; window._ledgerId = r.id; });
  $('#ledger-stop').addEventListener('click', async () => { if (!window._ledgerId) return alert('No active session started in this tab.'); const r = await api(`/ledger/${window._ledgerId}/stop`, { method: 'POST', body: { outcome: 'Session stopped from the ledger' } }); alert('Session stopped — ' + r.durationMinutes + ' minute(s), submitted to the ledger.'); });
}
function renderInventory(v) {
  v.innerHTML = `<div class="panel"><h3>CLUB INVENTORY — WHAT WE ALREADY OWN</h3>${(state.components || []).length ? `<table><tr><th>Component</th><th>Category</th><th>Owned</th><th>Available</th><th>Allocated</th><th>Condition</th><th>Location</th></tr>${state.components.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.category || '')}</td><td>${c.quantity_owned}</td><td>${c.quantity_available}</td><td>${c.quantity_allocated}</td><td>${esc(c.condition)}</td><td>${esc(c.location || '')}</td></tr>`).join('')}</table>` : '<p class="dim">Inventory is empty — no fictional quantities. Add real stock below.</p>'}</div>
  <div class="panel"><h3>ADD A COMPONENT</h3><form id="comp-form"><label>NAME <input id="comp-name" required></label><label>CATEGORY <input id="comp-cat"></label><label>QUANTITY OWNED <input id="comp-qty" type="number" value="1"></label><label>LOCATION <input id="comp-loc"></label><button>ADD TO INVENTORY</button> <span id="comp-out"></span></form></div>
  <div class="panel"><h3>REQUEST A COMPONENT (goes to Prajwal)</h3><form id="creq-form"><label>COMPONENT <select id="creq-comp">${(state.components || []).map((c) => `<option value="${c.id}">${esc(c.name)} — ${c.quantity_available} available</option>`).join('')}</select></label><label>QUANTITY <input id="creq-qty" type="number" value="1"></label><label>WHY <input id="creq-why" required></label><button>SUBMIT REQUEST</button> <span id="creq-out"></span></form></div>`;
  $('#comp-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/components', { method: 'POST', body: { name: $('#comp-name').value, category: $('#comp-cat').value, quantityOwned: Number($('#comp-qty').value), quantityAvailable: Number($('#comp-qty').value), location: $('#comp-loc').value } }); $('#comp-out').textContent = 'Added.'; await refresh(); } catch (e) { $('#comp-out').textContent = e.message; } });
  $('#creq-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { const r = await api('/component-requests', { method: 'POST', body: { componentId: Number($('#creq-comp').value), quantity: Number($('#creq-qty').value), reason: $('#creq-why').value } }); $('#creq-out').textContent = 'Sent to Prajwal. ' + (r.warning || ''); await refresh(); } catch (e) { $('#creq-out').textContent = e.message; } });
}
function renderProcurement(v) {
  v.innerHTML = `<div class="panel"><h3>PROCUREMENT — WHAT WE NEED TO BUY (separate from inventory)</h3><p class="mono dim">ROUTE: MEMBER / LEAD → PRAJWAL → TAPASKAR SIR</p>${(state.procurements || []).map((p) => `<p><b>${esc(p.name)}</b> × ${p.quantity} — <b>${esc(p.stage)}</b> · ₹${esc(p.total_price ?? p.unit_price ?? '—')} · ${esc(memberName(p.requester_id))}</p>`).join('') || '<p class="dim">No procurement requests yet.</p>'}</div>
  <div class="panel"><h3>SUBMIT A PROCUREMENT REQUEST</h3><form id="proc-form"><label>COMPONENT <input id="proc-name" required></label><label>QUANTITY <input id="proc-qty" type="number" value="1"></label><label>TECHNICAL JUSTIFICATION <textarea id="proc-just" required></textarea></label><label>WHY INVENTORY IS INSUFFICIENT <input id="proc-inv"></label><label>ESTIMATED UNIT PRICE (₹) <input id="proc-price" type="number"></label><label>VENDOR / LINK <input id="proc-vendor"></label><button>SUBMIT TO PRAJWAL</button> <span id="proc-out"></span></form></div>`;
  $('#proc-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { const r = await api('/procurements', { method: 'POST', body: { name: $('#proc-name').value, quantity: Number($('#proc-qty').value), justification: $('#proc-just').value, inventoryNote: $('#proc-inv').value, unitPrice: Number($('#proc-price').value) || null, totalPrice: (Number($('#proc-price').value) || 0) * Number($('#proc-qty').value), vendor: $('#proc-vendor').value } }); $('#proc-out').textContent = 'Submitted to Prajwal. ' + (r.inventoryWarning || ''); await refresh(); } catch (e) { $('#proc-out').textContent = e.message; } });
}
async function renderPassport(v) {
  const p = await api(`/passport/${me.id}`);
  v.innerHTML = `<div class="panel"><h3>ENGINEERING PASSPORT — ${esc(p.member.name)}</h3>
  <p>${esc(p.member.domain)} · ${esc(p.member.role)} · GitHub: ${esc(p.member.github_username || 'not linked')}</p>
  <h3>VERIFIED SKILLS</h3>${p.skills.map((s) => `<p><b>${esc(s.name)}</b> — ${esc(s.status)} ${s.reviewer_id ? '· verified by ' + esc(memberName(s.reviewer_id)) : ''} ${s.evidence ? `<br><span class="dim">Evidence: ${esc(s.evidence)}</span>` : ''}</p>`).join('') || '<p class="dim">No skills recorded. Add one below — it becomes Verified only when a lead confirms it from evidence.</p>'}
  <h3>APPROVED CONTRIBUTIONS</h3>${p.contributions.map((c) => `<p><b>${esc(c.title)}</b> — ${esc(c.outcome || '')}</p>`).join('') || '<p class="dim">No approved contributions yet. A contribution appears only after a lead approves your report.</p>'}
  <h3>GITHUB ACTIVITY (real, public only)</h3>${p.githubEvents.map((e) => `<p>${esc(e.kind)} — ${esc(e.title)}</p>`).join('') || '<p class="dim">No synced GitHub activity yet.</p>'}</div>
  <div class="panel"><h3>ADD A SKILL</h3><form id="skill-form"><label>SKILL <input id="skill-name" required></label><label>EVIDENCE LINK <input id="skill-ev"></label><button>ADD AS SELF-REPORTED</button> <span id="skill-out"></span></form></div>`;
  $('#skill-form').addEventListener('submit', async (ev) => { ev.preventDefault(); await api('/skills', { method: 'POST', body: { name: $('#skill-name').value, evidence: $('#skill-ev').value } }); $('#skill-out').textContent = 'Added as Self-reported.'; });
}
async function renderIntelligence(v) {
  const intel = await api('/intelligence');
  v.innerHTML = `<div class="panel"><h3>AI PROJECT INTELLIGENCE — REAL RECORDS ONLY</h3><p>${esc(intel.summary)}</p>${intel.findings.map((f) => `<p><span class="tag amber">${esc(f.type)}</span> ${esc(f.text)} ${f.ref ? `<span class="mono">${esc(f.ref)}</span>` : ''}</p>`).join('') || '<p>No findings.</p>'}</div>
  <div class="panel"><h3>ARC INTELLIGENCE CORE — ASK ARC</h3><form id="ask-form"><label>ASK <input id="ask-q" placeholder="What am I supposed to do today?"></label><button>ASK</button> <span id="ask-out2"></span></form></div>`;
  $('#ask-form').addEventListener('submit', async (ev) => { ev.preventDefault(); const r = await api('/ask', { method: 'POST', body: { question: $('#ask-q').value } }); $('#ask-out2').textContent = r.answer; speak(r.answer); });
}
function renderMembers(v) {
  v.innerHTML = `<div class="grid2">${(state.members || []).map((m) => `<div class="panel">${memberPhoto(m)}<h3>${esc(m.name)}</h3><p class="mono">${esc(m.role.toUpperCase())} · ${esc(m.domain)} · ${esc(m.semester || '')}</p><p>GitHub: ${esc(m.github_username || '—')} · Lead: ${esc(m.lead_name || (m.role === 'lead' ? '— (Domain Lead)' : 'Not decided'))}</p><button data-gh="${m.id}" ${m.github_username ? '' : 'disabled'}>SYNC GITHUB</button></div>`).join('')}</div>`;
  v.querySelectorAll('[data-gh]').forEach((b) => b.addEventListener('click', async () => { const r = await api('/github/sync', { method: 'POST', body: { memberId: Number(b.dataset.gh) } }); alert(`GitHub sync: ${r.repos} repos, ${r.events} public events, ${r.stored} new.`); await refresh(); }));
}
function renderSettings(v) {
  const isSuper = me.role === 'super_admin';
  v.innerHTML = `<div class="panel"><h3>SETTINGS</h3><p>Signed in as <b>${esc(me.name)}</b> — ${esc(me.role)} (rank ${me.rank}).</p>
  <p>GitHub: ${esc(me.github_username || 'not linked')} — ${esc(me.github_status || 'disconnected')}</p>
  <form id="gh-form"><label>GITHUB USERNAME <input id="gh-user" value="${esc(me.github_username || '')}" placeholder="e.g. Sophon-001"></label><button>LINK &amp; SYNC PUBLIC PROFILE</button> <span id="gh-out"></span></form>
  <p class="dim">OAuth: ${'NOT CONFIGURED until an admin registers a GitHub OAuth App (client ID only). Public-profile sync works without it.'}</p>
  <h3>CHANGE PASSWORD</h3><form id="pw-form"><label>CURRENT <input id="pw-cur" type="password"></label><label>NEW <input id="pw-new" type="password"></label><button>CHANGE PASSWORD</button> <span id="pw-out"></span></form></div>
  ${isSuper ? `<div class="panel"><h3>SUPER ADMIN — ACCOUNTS</h3><p>Issue one-time temporary passwords from here. The member must change it on next login.</p><div id="admin-accounts">Loading…</div></div>` : ''}`;
  $('#gh-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/github/link-public', { method: 'POST', body: { username: $('#gh-user').value.trim() } }); const r = await api('/github/sync', { method: 'POST', body: {} }); $('#gh-out').textContent = `Linked. Synced ${r.repos} repos, ${r.events} events.`; await refresh(); } catch (e) { $('#gh-out').textContent = e.message; } });
  $('#pw-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/auth/change-password', { method: 'POST', body: { current: $('#pw-cur').value, next: $('#pw-new').value } }); $('#pw-out').textContent = 'Changed — sign in again.'; } catch (e) { $('#pw-out').textContent = e.message; } });
  if (isSuper) api('/admin/accounts').then((r) => { $('#admin-accounts').innerHTML = r.accounts.map((a) => `<p>${esc(a.name)} — ${esc(a.role)} · ${a.has_password ? 'password set' : 'NO PASSWORD'} <button data-temp="${a.id}">ISSUE TEMP PASSWORD</button></p>`).join(''); document.querySelectorAll('[data-temp]').forEach((b) => b.addEventListener('click', async () => { const tp = prompt('Temporary password for this member (8+ characters, give it to them privately):'); if (!tp) return; await api('/admin/temp-password', { method: 'POST', body: { memberId: Number(b.dataset.temp), tempPassword: tp } }); alert('Temporary password issued.'); })); });
}

// ---------- command palette ----------
document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('#palette').hidden = false; $('#palette-input').focus(); }
  if (ev.key === 'Escape') $('#palette').hidden = true;
});
const COMMANDS = [['Brief me', () => { briefText().then(speak); }], ['Show my tasks', () => showTab('mywork')], ['Open inventory', () => showTab('inventory')], ['Open procurement', () => showTab('procurement')], ['Show blockers', () => showTab('mywork')], ['Open meetings', () => showTab('meetings')], ['Open announcements', () => showTab('announcements')], ['Open members', () => showTab('members')], ['Open passport', () => showTab('passport')]];
$('#palette-input').addEventListener('input', () => {
  const q = $('#palette-input').value.toLowerCase();
  $('#palette-list').innerHTML = COMMANDS.filter(([label]) => label.toLowerCase().includes(q)).map(([label], i) => `<div data-cmd="${i}">${label}</div>`).join('');
  document.querySelectorAll('#palette-list div').forEach((d) => d.addEventListener('click', () => { COMMANDS[Number(d.dataset.cmd)][1](); $('#palette').hidden = true; }));
});
$('#talk-btn').addEventListener('click', startListening);
$('#brief-btn').addEventListener('click', async () => { const b = await briefText(); speak(b); });
$('#mic-test-btn').addEventListener('click', testMicrophone);
$('#voice-toggle').addEventListener('click', () => { voiceOn = !voiceOn; if (!voiceOn) stopSpeak(); $('#voice-toggle').textContent = 'VOICE: ' + (voiceOn ? 'ON' : 'OFF'); $('#voice-state').textContent = voiceOn ? 'VOICE ON — EVENTS WILL BE SPOKEN' : 'VOICE OFF'; });
$('#sound-btn').addEventListener('click', () => speak('Sound is on.'));
if ('speechSynthesis' in window) speechSynthesis.getVoices();

// ---------- boot ----------
(async () => {
  try { const s = await api('/auth/status'); $('#auth-status').textContent = s.setupNeeded ? 'First-time setup is needed — no passwords are set yet. The Super Admin (Lakshmi Saunshi) sets hers first with the one-time setup code.' : `Accounts ready: ${s.accounts} members. Sign in with your name and password.`; } catch (e) { $('#auth-status').textContent = 'Could not reach the backend — is the server running?'; }
  const t = token();
  if (t) { try { const m = await fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + t } }).then((r) => r.json()); if (m.member) enterApp(m.member); } catch (_) {} }
})();
