// ARC OS frontend — single-page app. All data comes from the /api backend;
// nothing is stored in localStorage except the session token fallback.
// Voice uses the browser Web Speech API only, with honest fallbacks.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let me = null, state = null, comm = null, work = null, portal = 'leads';
let voiceOn = true, speaking = false, listening = false, recog = null;

async function api(path, opts = {}) {
  // A hung request must fail instead of hanging a tab forever: on the
  // live host the first call can take 10–15 s (serverless cold start +
  // database wake), and a request that never returns left panels blank
  // with no feedback. 25 s is generous for a cold start and still
  // fails fast enough to show a real error panel.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    // Send the session token as well as relying on the cookie: the
    // token is stored in localStorage on login, and if the cookie does
    // not stick (blocked cookies, embedded context, serverless
    // Set-Cookie quirks) every data call would 401 "Login required"
    // and every tab would render with no data. The server accepts the
    // Bearer token exactly like the cookie, so this is the same
    // session — just not dependent on the cookie alone.
    const auth = token() ? { Authorization: 'Bearer ' + token() } : {};
    const res = await fetch('/api' + path, { headers: { 'Content-Type': 'application/json', ...auth, ...(opts.headers || {}) }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('The server took too long to respond — it may be waking up. Try again.');
    throw e;
  } finally { clearTimeout(timer); }
}
function token() { return localStorage.getItem('arc_token') || ''; }

// ---------- voice: JARVIS voice only ----------
function jarvisVoice() {
  const vs = speechSynthesis.getVoices();
  const pref = vs.filter((v) => /en[-_]GB/i.test(v.lang) && /male|daniel|george|arthur|brian/i.test(v.name));
  return pref[0] || vs.find((v) => /en[-_]GB/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || vs[0] || null;
}
function speak(text, onDone) {
  if (!voiceOn || !('speechSynthesis' in window)) { if (onDone) onDone(); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  const v = jarvisVoice(); if (v) u.voice = v;
  u.rate = 0.92; u.pitch = 0.85;
  u.onstart = () => { speaking = true; document.getElementById('core').classList.add('speaking'); document.getElementById('core-label').textContent = 'SPEAKING'; };
  u.onend = () => { speaking = false; document.getElementById('core').classList.remove('speaking'); document.getElementById('core-label').textContent = 'ARC'; if (onDone) onDone(); };
  u.onerror = () => { speaking = false; if (onDone) onDone(); };
  speechSynthesis.speak(u);
}
function stopSpeak() { if ('speechSynthesis' in window) speechSynthesis.cancel(); speaking = false; }

// ---------- wake word: "ARC" (hands-free) ----------
// Browser route: the Web Speech API (continuous recognition) — the same
// engine ARC OS already uses. Honest limits, shown in the UI:
//  * In Chrome, SpeechRecognition sends audio to Google's speech service
//    while hands-free is on. ARC OS itself never stores or uploads
//    background audio, and it records nothing before the wake word.
//  * The browser can suspend recognition when the page is hidden or the
//    tab is inactive — hands-free then shows PAUSED, never "listening".
//  * It does not work when the site is closed. A native app / dedicated
//    on-device wake-word engine (e.g. Porcupine) would be needed for
//    fully on-device, always-on detection; this website cannot do that.
function detectWakeWord(text) {
  // Standalone "arc" (or "ark", the common mis-hearing) as its own word.
  // "archive", "arcade", "shark", "search" must NOT trigger.
  const t = ' ' + String(text || '').toLowerCase().replace(/[^a-z\s]/g, ' ') + ' ';
  const m = t.match(/\b(arc|ark)\b\s*(.*)$/);
  if (!m) return null;
  return { command: (m[2] || '').trim() };
}
let handsFree = false, hfState = 'off', hfRecog = null, hfFollowupUntil = 0, hfPausedByHidden = false, hfWatchdog = null, hfLastHeardAt = 0;
function hfHeardNow() { hfLastHeardAt = Date.now(); const n = $('#hf-note'); if (n && hfState === 'listening') n.textContent = 'Hands-free is ON — JARVIS is LISTENING.'; }
function setHfState(s, label) {
  hfState = s;
  if (s === 'listening') hfLastHeardAt = Date.now(); // fresh 10 s grace before the flat-mic hint can fire
  const el = $('#hf-state'); if (el) { el.hidden = false; el.textContent = 'HANDS-FREE: ' + (label || s.toUpperCase()); }
  const btn = $('#handsfree-btn'); if (btn) btn.textContent = 'HANDS-FREE: ' + (handsFree ? 'ON' : 'OFF');
  // Say plainly what hands-free does right now — when it is OFF,
  // saying "ARC" does nothing, and the note must say so.
  const note = $('#hf-note');
  if (note) note.textContent = s === 'off'
    ? 'Hands-free is OFF — tap HANDS-FREE to turn it on, then say "ARC". Saying ARC now will not wake JARVIS; use the TALK TO ARC button instead.'
    : s === 'standby'
      ? 'Hands-free is ON — say "ARC" to wake JARVIS. Say "ARC" again after it finishes, or keep talking within 10 seconds.'
      : s === 'paused'
        ? 'Hands-free is PAUSED — the page was hidden or listening was paused. It resumes when the page is active again.'
        : 'Hands-free is ON — JARVIS is ' + (label || s) + '.';
}
function hfStartRecognizer() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return false;
  try { if (hfRecog) hfRecog.stop(); } catch (_) {}
  hfRecog = new SR(); hfRecog.lang = 'en-GB'; hfRecog.continuous = true; hfRecog.interimResults = true;
  hfRecog.onresult = (ev) => {
    if (!handsFree || hfState === 'off' || hfState === 'paused') return;
    hfHeardNow(); // any transcript means the mic is actually hearing
    if (speaking) return; // do not hear our own voice back
    const text = Array.from(ev.results).map((r) => r[0].transcript).join(' ');
    const last = ev.results[ev.results.length - 1];
    const isFinal = last && last.isFinal;
    if (hfState === 'standby') {
      const hit = detectWakeWord(text);
      if (hit) {
        setHfState('activated', 'ACTIVATED');
        const cmd = hit.command;
        speak("I'm listening.", () => {
          if (!handsFree) return;
          setHfState('listening', 'LISTENING');
          if (cmd) hfHandleCommand(cmd);
          else hfFollowupUntil = Date.now() + 15000; // wait for the command
        });
      }
      return;
    }
    // listening / follow-up window: a final transcript is a command.
    if ((hfState === 'listening' || Date.now() < hfFollowupUntil) && isFinal && text.trim()) {
      hfHandleCommand(text.trim());
    }
  };
  hfRecog.onend = () => { if (handsFree && hfState !== 'off' && hfState !== 'paused') { try { hfRecog.start(); } catch (_) {} } };
  hfRecog.onerror = (ev) => {
    if (ev.error === 'aborted') return;
    const e = $('#mic-error');
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
      e.hidden = false; e.textContent = 'Hands-free needs microphone permission. Allow the microphone in your browser settings, then try again.';
      disableHandsFree();
    } else if (ev.error === 'audio-capture') {
      e.hidden = false; e.textContent = 'Hands-free could not find a microphone. Plug in or enable a microphone, then turn hands-free on again.';
      disableHandsFree();
    } else if (ev.error === 'network') {
      e.hidden = false; e.textContent = 'The speech service could not be reached. Check your connection — hands-free stays on and will retry.';
    }
    // 'no-speech' is normal silence while waiting for the wake word:
    // no message, no disable — the watchdog below covers a flat mic.
  };
  try { hfRecog.start(); return true; } catch (_) { return false; }
}
async function hfHandleCommand(text) {
  setHfState('processing', 'PROCESSING');
  hfFollowupUntil = 0;
  const r = await api('/ask', { method: 'POST', body: { question: text, voice: true } }).catch(() => null);
  const reply = r ? r.answer : 'I did not catch that. Please try again.';
  showAskAnswer($('#jarvis-answer'), r);
  // A direct command ("open my work") navigates NOW, before the spoken
  // reply finishes — waiting for speech to end first made it look as
  // if the command had been ignored.
  if (r && r.direct && r.nav) navigateTo(r.nav);
  speak(reply, () => {
    if (!handsFree) return;
    // Follow-up window: the next command needs no wake word.
    hfFollowupUntil = Date.now() + 10000;
    setHfState('standby', 'STANDBY — SAY "ARC"');
    setTimeout(() => { if (handsFree && hfState === 'standby' && Date.now() >= hfFollowupUntil) setHfState('standby', 'STANDBY — SAY "ARC"'); }, 10500);
  });
}
async function enableHandsFree() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { const e = $('#mic-error'); e.hidden = false; e.textContent = 'Hands-free is not supported in this browser — use the Talk button instead.'; return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop()); // permission only; recognition uses its own mic access
  } catch (_) {
    const e = $('#mic-error'); e.hidden = false; e.textContent = 'Hands-free needs microphone permission. Allow the microphone, then try again.';
    return;
  }
  handsFree = true; hfPausedByHidden = false;
  setHfState('standby', 'STANDBY — SAY "ARC"');
  if (!hfStartRecognizer()) { disableHandsFree(); return; }
  // Flat-mic watchdog: after the wake word, JARVIS sits on LISTENING
  // while it waits for the command. The live check showed it stuck
  // there for 20 s with a flat mic level and no feedback at all. If
  // nothing is heard within 10 s of entering LISTENING, say so in the
  // note instead of staying silent. STANDBY is exempt — waiting
  // quietly for "ARC" is its normal state.
  if (hfWatchdog) clearInterval(hfWatchdog);
  hfWatchdog = setInterval(() => {
    if (handsFree && hfState === 'listening' && Date.now() - hfLastHeardAt > 10000) {
      const n = $('#hf-note');
      if (n) n.textContent = "Listening, but I haven't heard anything yet — speak now, or check that your microphone is on and selected in Chrome. If the mic level stays flat, use TEST MICROPHONE to check it.";
    }
  }, 2000);
  speak('Hands-free on. Say ARC when you need me.');
}
function disableHandsFree() {
  handsFree = false; hfFollowupUntil = 0;
  if (hfWatchdog) { clearInterval(hfWatchdog); hfWatchdog = null; }
  try { if (hfRecog) hfRecog.stop(); } catch (_) {}
  stopSpeak();
  setHfState('off', 'OFF');
  const el = $('#hf-state'); if (el) el.hidden = true;
}
function pauseHandsFree() { if (!handsFree) return; hfPausedByHidden = false; try { if (hfRecog) hfRecog.stop(); } catch (_) {} setHfState('paused', 'PAUSED'); }
function resumeHandsFree() { if (!handsFree) return; setHfState('standby', 'STANDBY — SAY "ARC"'); hfStartRecognizer(); }
function interruptJarvis() { stopSpeak(); if (handsFree) { hfFollowupUntil = 0; setHfState('standby', 'STANDBY — SAY "ARC"'); } }
document.addEventListener('visibilitychange', () => {
  if (!handsFree) return;
  if (document.hidden) { hfPausedByHidden = true; try { if (hfRecog) hfRecog.stop(); } catch (_) {} setHfState('paused', 'PAUSED — PAGE HIDDEN'); }
  else if (hfPausedByHidden) { hfPausedByHidden = false; resumeHandsFree(); }
});
async function testMicrophone() {
  const err = $('#mic-error'); err.hidden = true;
  const result = $('#mic-result'); result.hidden = true; result.textContent = '';
  const embedded = window.top !== window.self;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    $('#mic-level').hidden = false;
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const src = ctx.createMediaStreamSource(stream); const an = ctx.createAnalyser(); src.connect(an);
    const buf = new Uint8Array(an.fftSize);
    // Measure the loudest audio seen over the test window, so the
    // result is a verdict, not a silent meter: the live check showed
    // the meter sitting flat for 20 s with no message at all.
    let peakSeen = 0;
    const tick = () => {
      an.getByteTimeDomainData(buf);
      let peak = 0; for (const b of buf) peak = Math.max(peak, Math.abs(b - 128));
      peakSeen = Math.max(peakSeen, peak);
      const level = Math.min(5, Math.round(peak / 12));
      $('#mic-meter').textContent = '█'.repeat(level) || '▁';
      if (stream.active) requestAnimationFrame(tick);
    };
    tick();
    result.hidden = false;
    result.textContent = 'Microphone test running — speak now, I am measuring for 8 seconds…';
    setTimeout(() => {
      stream.getTracks().forEach((t) => t.stop());
      // Silence reads ~0–2, normal speech reads well above 10.
      result.textContent = peakSeen >= 8
        ? `Microphone working — I heard audio (peak level ${Math.min(5, Math.round(peakSeen / 12))}/5). You can talk to ARC now.`
        : 'No audio detected in 8 seconds — your microphone may be muted, unplugged, or not the one Chrome is using. Check the microphone permission for this site and the mic chosen in Chrome settings, then test again.';
      if (peakSeen >= 8) speak('Microphone is working. You can talk to ARC now.');
    }, 8000);
  } catch (e) {
    err.hidden = false;
    err.textContent = embedded ? 'Microphone access was refused. Open this site in a full Chrome tab, not the embedded panel.' : 'Microphone access was refused. Allow the microphone in your browser settings, then try again.';
  }
}
let talkWatchdog = null, talkLastHeardAt = 0;
function stopTalkWatchdog() { if (talkWatchdog) { clearInterval(talkWatchdog); talkWatchdog = null; } }
function startListening() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { const e = $('#mic-error'); e.hidden = false; e.textContent = 'Speech recognition is not supported in this browser — type your command in the Ctrl+K palette instead.'; return; }
  if (listening) { recog.stop(); return; }
  recog = new SR(); recog.lang = 'en-GB'; recog.interimResults = true;
  talkLastHeardAt = Date.now();
  const result = $('#mic-result'); result.hidden = false; result.textContent = 'Listening… speak now.';
  recog.onresult = (ev) => {
    talkLastHeardAt = Date.now();
    result.hidden = true;
    const text = Array.from(ev.results).map((r) => r[0].transcript).join('');
    $('#heard').hidden = false; $('#heard').textContent = 'HEARD: ' + text;
    if (ev.results[ev.results.length - 1].isFinal) handleVoiceCommand(text);
  };
  recog.onend = () => { listening = false; stopTalkWatchdog(); $('#talk-btn').textContent = '🎙 TALK TO ARC'; };
  recog.onerror = (ev) => {
    stopTalkWatchdog();
    const e = $('#mic-error'); e.hidden = false;
    e.textContent = ev.error === 'not-allowed' || ev.error === 'service-not-allowed'
      ? 'Microphone permission was refused. Allow the microphone for this site in Chrome settings, then try again.'
      : ev.error === 'audio-capture'
        ? 'No microphone was found. Plug in or enable a microphone, then try again.'
        : ev.error === 'network'
          ? 'The speech service could not be reached. Check your connection, then try again.'
          : ev.error === 'no-speech'
            ? 'No speech was detected. Speak clearly into the microphone, then try again.'
            : 'Microphone could not be used — check the browser microphone permission, then try again.';
  };
  // Never sit on LISTENING with a flat mic and no feedback: the live
  // check showed exactly that for 20 s. If nothing is heard within
  // 8 s, say so plainly instead of staying silent.
  talkWatchdog = setInterval(() => {
    if (listening && Date.now() - talkLastHeardAt > 8000) {
      result.hidden = false;
      result.textContent = "Listening, but I haven't heard anything yet — speak now, or check that your microphone is on and selected in Chrome.";
    }
  }, 2000);
  recog.start(); listening = true; $('#talk-btn').textContent = '■ STOP LISTENING';
}
async function handleVoiceCommand(text) {
  // JARVIS is the voice assistant: every spoken command goes through
  // the SAME intelligence engine as a typed question (POST /api/ask,
  // server/src/jarvis.js) — records first, then an answer, then direct
  // navigation. There are no canned local replies here any more: the
  // old local branches ("Showing your tasks.", "Opening inventory.")
  // answered without ever querying the records, which is why spoken
  // commands got shallow answers while typed ones worked.
  // The manual Talk button hears the wake word too ("ARC, open my
  // work") — strip a leading ARC/ARK so the command itself is heard.
  const cleaned = text.replace(/^\s*(hey\s+)?(arc|ark)\b[,\s]*/i, '').trim() || text;
  // voice: true — the server runs the Gemini conversational layer on
  // the grounded record answer for spoken commands (typed questions
  // do not send this flag). Without a GEMINI_API_KEY the record
  // answer is returned unchanged.
  const r = await api('/ask', { method: 'POST', body: { question: cleaned, voice: true } }).catch(() => null);
  const reply = r ? r.answer : 'I did not catch that. Please try again.';
  if (r) {
    showAskAnswer($('#jarvis-answer'), r);
    if (r.direct && r.nav) navigateTo(r.nav);
  }
  speak(reply);
}
// ---------- direct navigation from JARVIS answers ----------
// Every /api/ask answer may carry nav {tab, label, filters}. Clicking the
// action opens the exact tab/record with those filters applied — never
// just the general dashboard when a specific record exists.
let navFilter = null, currentTab = 'command';
function navigateTo(navObj) {
  if (!navObj) return;
  navFilter = navObj.filters || {};
  showTab(navObj.tab);
}
function clearNav() { navFilter = null; showTab(currentTab); }
function navBanner(label) {
  if (!navFilter || !Object.keys(navFilter).length) return '';
  const what = label || navFilter.memberName || navFilter.taskKey || navFilter.projectCode || navFilter.period || '';
  return `<p class="nav-banner">Showing: ${esc(what)} <button onclick="clearNav()">CLEAR</button></p>`;
}
function showAskAnswer(el, r) {
  if (!el || !r) return;
  el.hidden = false;
  el.innerHTML = `<p>${esc(r.answer)}</p>` + (r.nav ? `<button id="jarvis-nav-btn">${esc(r.nav.label || 'OPEN')}</button>` : '');
  const b = el.querySelector('#jarvis-nav-btn');
  if (b) b.addEventListener('click', () => navigateTo(r.nav));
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
  // The login screen must disappear completely once signed in.
  $('#login-screen').hidden = true; $('#session-check').hidden = true; $('#app').hidden = false;
  $('#me-name').textContent = member.name; $('#me-role').textContent = displayIdentity(member);
  $('#me-photo').src = member.photo || '/assets/logo.png';
  buildTabs();
  // Show a loading panel at once — the first data load can take
  // 10–15 s on the live host (cold start + database wake), and until
  // now the panel sat blank for that whole time with no feedback.
  $('#view').innerHTML = '<div class="panel"><h3>LOADING…</h3><p class="dim">Loading the club records. This can take a few seconds the first time the site wakes up.</p></div>';
  // Load the club data BEFORE the first render. Every tab renderer
  // reads state/comm/work, and rendering with them still null throws
  // on state.tasks — that was the "only Settings opens" bug: the
  // first showTab('command') threw, enterApp aborted before refresh()
  // ever ran, state stayed null forever, and every tab after that
  // threw too. Settings is the one tab that only reads `me`, so it
  // was the only tab that worked.
  try { await refresh(); } catch (e) { $('#briefing').innerHTML = '<p>Could not load your briefing. Try refreshing the page.</p>'; }
  showTab('command');
  try {
    const brief = await briefText();
    $('#briefing').innerHTML = '<p>' + esc(brief) + '</p>';
    if (voiceOn) speak('ARC OS online. ' + brief);
  } catch (e) { $('#briefing').innerHTML = '<p>Could not load your briefing. Try refreshing the page.</p>'; }
}
async function refresh() {
  // One failing endpoint must not wipe out the others: load each
  // independently, keep whatever succeeded, and only fail outright
  // when the roster itself (state) could not be loaded.
  const [s, c, w, led] = await Promise.all([
    api('/state').catch(() => null), api('/comm').catch(() => null),
    api('/work').catch(() => null), api('/ledger').catch(() => ({ sessions: [] })),
  ]);
  if (s) state = s;
  if (c) comm = c;
  if (w) { work = w; work.ledger = (led.sessions || []); }
  if (!state) throw new Error('Could not load the club records');
  // The header used to show the sync status of only the FIRST linked
  // member ("GITHUB SYNC DISCONNECTED") — and no sync had ever run, so
  // that is what Lax saw, reading it as "the GitHub connection is
  // missing". Show honest counts instead: how many usernames are
  // linked, and how many have actually been synced. A username being
  // linked is not a sync — repos/activity only appear after someone
  // taps SYNC GITHUB (Members tab) or LINK & SYNC (Settings).
  const ghLinked = state.members.filter((m) => m.github_username);
  const ghSynced = ghLinked.filter((m) => m.github_status === 'public-linked');
  $('#top-status').textContent = `REPOS ${ghLinked.length} · GITHUB SYNC ${ghSynced.length} OF ${ghLinked.length} SYNCED · APPROVALS ${(state.procurements || []).filter((p) => p.stage.includes('Tapaskar')).length}`;
}

// ---------- tabs ----------
const TABS = [
  ['command', 'COMMAND'], ['mywork', 'MY WORK'], ['feed', 'WORK FEED'], ['announcements', 'ANNOUNCEMENTS'],
  ['meetings', 'MEETINGS'], ['projects', 'PROJECTS'], ['graph', 'GRAPH + SIMULATOR'], ['actions', 'ACTION ITEMS'],
  ['ledger', 'TIME LEDGER'], ['inventory', 'CLUB INVENTORY'], ['procurement', 'PROCUREMENT'], ['passport', 'PASSPORT'],
  ['intelligence', 'INTELLIGENCE'], ['mission', 'MISSION CONTROL'], ['members', 'MEMBERS'], ['settings', 'SETTINGS'],
];
// Mission Control (Chidanand's ARC-club site) is an add-on for Members and
// Leads only. Faculty and Mentor never see the tab — and the server also
// refuses them at GET /api/mission-control, so hiding the tab is not the
// only check. The two admin accounts are members/leads in their domains,
// so they are included here; no admin label is shown anywhere.
function canMissionControl(m) { return !!m && ['member', 'lead', 'super_admin', 'admin'].includes(m.role); }
function buildTabs() {
  $('#tabs').innerHTML = TABS.filter(([id]) => id !== 'mission' || canMissionControl(me)).map(([id, label]) => `<button data-tab="${id}" role="tab">${label}</button>`).join('');
  document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
}
function showTab(id) {
  currentTab = id;
  if (id === 'mission' && !canMissionControl(me)) { const v = $('#view'); v.innerHTML = '<div class="panel"><h3>MISSION CONTROL</h3><p class="dim">Mission Control is for Members and Leads only.</p></div>'; return; }
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  const v = $('#view');
  const renderers = { command: renderCommand, mywork: renderMyWork, feed: renderFeed, announcements: renderAnnouncements, meetings: renderMeetings, projects: renderProjects, graph: renderGraph, actions: renderActions, ledger: renderLedger, inventory: renderInventory, procurement: renderProcurement, passport: renderPassport, intelligence: renderIntelligence, mission: renderMissionControl, members: renderMembers, settings: renderSettings };
  // Never render a data tab with no data: show a loading panel and
  // retry the load instead of throwing and leaving the tab blank.
  // Settings and Mission Control do not read state/comm/work, so they
  // are exempt. A renderer that still throws shows an error panel
  // with a refresh action — a tab must never silently do nothing.
  if (!state || !comm || !work) {
    if (id === 'settings' || id === 'mission') { (renderers[id])(v); return; }
    v.innerHTML = '<div class="panel"><h3>LOADING…</h3><p class="dim">Loading the club records. If this stays, refresh the page.</p></div>';
    refresh().then(() => { if (currentTab === id) showTab(id); }).catch(() => { if (currentTab === id) v.innerHTML = '<div class="panel"><h3>COULD NOT LOAD</h3><p>The club records did not load.</p><button onclick="location.reload()">REFRESH THE PAGE</button></div>'; });
    return;
  }
  const tabError = (e) => { v.innerHTML = `<div class="panel"><h3>THIS TAB DID NOT LOAD</h3><p>${esc((e && e.message) || 'Something went wrong.')}</p><button onclick="location.reload()">REFRESH THE PAGE</button></div>`; };
  try {
    const out = (renderers[id] || renderCommand)(v);
    if (out && typeof out.catch === 'function') out.catch(tabError);
  } catch (e) { tabError(e); }
}
function memberName(id) { const m = (state.members || []).find((x) => x.id === id); return m ? m.name : '—'; }
// Displayed identity: domain + semester only. Admin roles are never shown as a label.
function displayRole(m) { if (!m) return ''; if (m.role === 'super_admin' || m.role === 'admin') return ''; if (m.role === 'lead') return 'Domain Lead'; if (m.role === 'faculty') return 'Faculty'; if (m.role === 'mentor') return 'Mentor'; return 'Member'; }
function displayIdentity(m) { if (!m) return ''; const seen = new Set(); return [displayRole(m), m.domain, m.semester].filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase())).join(' · '); }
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
      <p>Inventory items: ${(state.components || []).length} · Procurement requests: ${(state.procurements || []).length}</p>
      <p>GitHub: ${(state.members || []).filter((m) => m.github_username).map((m) => esc(m.name) + ' — ' + esc(m.github_username)).join('; ') || 'No member has linked GitHub yet.'}</p>
      <button id="ask-btn">ASK ARC — WHAT SHOULD I DO TODAY?</button> <span id="ask-out"></span></div>
    </div>
    <div class="panel"><h3>RECENT TIMELINE</h3>${(state.timeline || []).slice(0, 10).map((e) => `<p><span class="mono dim">${esc(e.created_at.slice(0, 10))}</span> <b>${esc(e.kind)}</b> — ${esc(e.title)}</p>`).join('') || '<p class="dim">No events yet.</p>'}</div>
    ${canMissionControl(me) ? `<div class="panel"><h3>MISSION CONTROL</h3><p class="dim">Your domain learning path.</p><button onclick="showTab('mission')">OPEN MISSION CONTROL</button></div>` : ''}`;
  $('#ask-btn').addEventListener('click', async () => { const r = await api('/ask', { method: 'POST', body: { question: 'what am I supposed to do today' } }); showAskAnswer($('#ask-out'), r); speak(r.answer); });
}
function renderMyWork(v) {
  let my = (state.tasks || []).filter((t) => t.assignee_id === me.id);
  let banner = '';
  if (navFilter && navFilter.memberId && navFilter.memberId !== me.id) {
    my = (state.tasks || []).filter((t) => t.assignee_id === navFilter.memberId);
    banner = navBanner('Work for ' + (navFilter.memberName || ''));
  }
  if (navFilter && navFilter.taskId) { my = (state.tasks || []).filter((t) => t.id === navFilter.taskId); banner = navBanner('Task ' + (navFilter.taskKey || '')); }
  if (navFilter && navFilter.status) { my = my.filter((t) => t.status === navFilter.status); banner = navBanner('Status: ' + navFilter.status); }
  const reports = (work.reports || []).filter((r) => r.member_id === (navFilter && navFilter.memberId ? navFilter.memberId : me.id));
  v.innerHTML = banner + `<div class="panel"><h3>MY ACTIVE WORK</h3>
    ${my.length ? `<table><tr><th>Task</th><th>Assignee</th><th>Status</th><th>Priority</th><th>Due</th><th>Objective</th></tr>${my.map(taskRow).join('')}</table>` : '<p class="dim">No tasks assigned. Ask your lead.</p>'}</div>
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
  const hl = navFilter && navFilter.meetingId ? navFilter.meetingId : null;
  v.innerHTML = (hl ? navBanner('Meeting') : '') + `<div class="panel"><h3>MEETINGS — ASYNC FIRST</h3>${(comm.meetings || []).map((m) => `<div class="panel${m.id === hl ? ' highlight' : ''}"><b>${esc(m.title)}</b> <span class="tag">${esc(m.kind)}</span> <span class="mono dim">${esc(m.category)} · ${esc(m.status)}${m.scheduled_at ? ' · ' + esc(m.scheduled_at.slice(0, 16).replace('T', ' ')) : ' · no confirmed time'}</span><p>Purpose: ${esc(m.purpose)}</p><p>Expected outcome: ${esc(m.expected_outcome)}</p></div>`).join('') || '<p class="dim">No meetings yet.</p>'}</div>
  <div class="panel"><h3>CREATE A MEETING</h3><form id="meet-form"><label>TITLE <input id="meet-title" required></label><label>PURPOSE <textarea id="meet-purpose" required></textarea></label><label>EXPECTED OUTCOME <input id="meet-outcome" required></label><label>TYPE <select id="meet-kind"><option value="async">Asynchronous</option><option value="live">Live</option></select></label><button>CREATE MEETING</button> <span id="meet-out"></span></form></div>
  <div class="panel"><h3>DECISIONS</h3>${(comm.decisions || []).map((d) => `<p><b>${esc(d.title)}</b> — ${esc(d.status)} <span class="dim">${esc(d.reasoning || '')}</span></p>`).join('') || '<p class="dim">No decisions recorded.</p>'}</div>`;
  $('#meet-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/meetings', { method: 'POST', body: { title: $('#meet-title').value, purpose: $('#meet-purpose').value, expectedOutcome: $('#meet-outcome').value, kind: $('#meet-kind').value } }); $('#meet-out').textContent = 'Created.'; await refresh(); } catch (e) { $('#meet-out').textContent = e.message; } });
}
function renderProjects(v) {
  let projs = state.projects || [];
  let tasks = state.tasks || [];
  let banner = '';
  if (navFilter && navFilter.projectId) { projs = projs.filter((p) => p.id === navFilter.projectId); tasks = tasks.filter((t) => t.project_id === navFilter.projectId); banner = navBanner('Project ' + (navFilter.projectCode || '')); }
  if (navFilter && navFilter.domain) { tasks = tasks.filter((t) => t.domain === navFilter.domain); banner = navBanner(navFilter.domain); }
  v.innerHTML = banner + `<div class="panel"><h3>PROJECTS</h3><table><tr><th>Code</th><th>Name</th><th>Domain</th><th>Status</th></tr>${projs.map((p) => `<tr><td>${esc(p.code)}</td><td>${esc(p.name)}</td><td>${esc(p.domain || '')}</td><td>${esc(p.status)}</td></tr>`).join('')}</table>${projs.length ? '' : '<p class="dim">No projects yet.</p>'}</div>
  <div class="panel"><h3>ALL TASKS</h3><table><tr><th>Task</th><th>Assignee</th><th>Status</th><th>Priority</th><th>Due</th><th>Objective</th></tr>${tasks.map(taskRow).join('')}</table></div>`;
}
function renderGraph(v) {
  const tasks = state.tasks || [];
  v.innerHTML = `<div class="panel"><h3>DEPENDENCY GRAPH</h3><svg viewBox="0 0 600 220" style="width:100%">${tasks.slice(0, 8).map((t, i) => `<g><circle cx="${60 + i * 65}" cy="110" r="22" fill="none" stroke="#56d9ff"/><text x="${60 + i * 65}" y="114" text-anchor="middle" fill="#e8f0f8" font-size="9">${esc(t.key.slice(-3))}</text>${i ? `<line x1="${60 + (i - 1) * 65 + 22}" y1="110" x2="${60 + i * 65 - 22}" y2="110" stroke="#526a80"/>` : ''}</g>`).join('')}</svg><p class="dim">Nodes are tasks in dependency order.</p></div>
  <div class="panel"><h3>READINESS SIMULATOR</h3><p>Pick a scenario to see which tasks it would affect:</p><button id="sim-late">COMPONENT ARRIVES LATE</button> <button id="sim-long">A TASK TAKES LONGER</button> <span id="sim-out"></span></div>`;
  $('#sim-late').addEventListener('click', () => { $('#sim-out').textContent = 'Simulation: tasks depending on a late component would slip by the same delay. (Estimate only.)'; });
  $('#sim-long').addEventListener('click', () => { $('#sim-out').textContent = 'Simulation: downstream tasks of the longest task would slip. (Estimate only.)'; });
}
function renderActions(v) {
  v.innerHTML = `<div class="panel"><h3>ACTION ITEMS</h3>${(comm.actionItems || []).map((a) => `<p><b>${esc(a.title)}</b> — ${esc(a.status)} · ${esc(memberName(a.assignee_id))} · due ${esc(a.deadline || '—')}</p>`).join('') || '<p class="dim">No action items.</p>'}</div>
  <div class="panel"><h3>ESCALATIONS</h3>${(comm.escalations || []).map((e) => `<p><b>${esc(e.title)}</b> — ${esc(e.status)} ${e.response ? `<br>Faculty: ${esc(e.response)}` : ''}</p>`).join('') || '<p class="dim">No escalations.</p>'}</div>`;
}
function renderLedger(v) {
  let sessions = (work.ledger || []);
  let banner = '';
  if (navFilter && navFilter.memberId) { sessions = sessions.filter((s) => s.member_id === navFilter.memberId); banner = navBanner('Work records for ' + (navFilter.memberName || '')); }
  const total = sessions.reduce((a, s) => a + (s.duration_minutes || 0), 0);
  const fmt = (m) => m == null ? '—' : (m < 60 ? m + ' min' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm');
  v.innerHTML = banner + `<div class="panel"><h3>ENGINEERING TIME LEDGER</h3>
  <p>Recorded time${navFilter && navFilter.period ? ' — ' + esc(navFilter.period) : ''}: <b>${fmt(total)}</b> across ${sessions.length} recorded session(s). Only sessions with a recorded duration count — GitHub activity is never hours.</p>
  ${sessions.length ? `<table><tr><th>Member</th><th>Started</th><th>Duration</th><th>Status</th><th>Description</th></tr>${sessions.slice(0, 50).map((s) => `<tr><td>${esc(s.member_name || '')}</td><td>${esc((s.started_at || '').slice(0, 16).replace('T', ' '))}</td><td>${fmt(s.duration_minutes)}</td><td>${esc(s.status)}</td><td>${esc(s.description || '')}</td></tr>`).join('')}</table>` : '<p class="dim">No work hours recorded yet. Start a session below when you begin work, and stop it when you finish — that is the only way hours get recorded.</p>'}</div>
  <div class="panel"><h3>START A SESSION</h3><p class="dim">Log your hours manually.</p>
  <form id="ledger-form"><label>DESCRIPTION <input id="ledger-desc" required></label><button>START SESSION</button> <span id="ledger-out"></span></form>
  <button id="ledger-stop">STOP ACTIVE SESSION</button></div>`;
  $('#ledger-form').addEventListener('submit', async (ev) => { ev.preventDefault(); const r = await api('/ledger/start', { method: 'POST', body: { description: $('#ledger-desc').value } }); $('#ledger-out').textContent = 'Session started: ' + r.id; window._ledgerId = r.id; });
  $('#ledger-stop').addEventListener('click', async () => { if (!window._ledgerId) return alert('No active session started in this tab.'); const r = await api(`/ledger/${window._ledgerId}/stop`, { method: 'POST', body: { outcome: 'Session stopped from the ledger' } }); alert('Session stopped — ' + r.durationMinutes + ' minute(s), submitted to the ledger.'); });
}
function renderInventory(v) {
  let comps = state.components || [];
  let banner = '';
  if (navFilter && navFilter.componentId) { comps = comps.filter((c) => c.id === navFilter.componentId); banner = navBanner('Component'); }
  v.innerHTML = banner + `<div class="panel"><h3>CLUB INVENTORY — WHAT WE ALREADY OWN</h3>${comps.length ? `<table><tr><th>Component</th><th>Category</th><th>Owned</th><th>Available</th><th>Allocated</th><th>Condition</th><th>Location</th></tr>${comps.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.category || '')}</td><td>${c.quantity_owned}</td><td>${c.quantity_available}</td><td>${c.quantity_allocated}</td><td>${esc(c.condition)}</td><td>${esc(c.location || '')}</td></tr>`).join('')}</table>` : '<p class="dim">Inventory is empty. Add stock below.</p>'}</div>
  <div class="panel"><h3>ADD A COMPONENT</h3><form id="comp-form"><label>NAME <input id="comp-name" required></label><label>CATEGORY <input id="comp-cat"></label><label>QUANTITY OWNED <input id="comp-qty" type="number" value="1"></label><label>LOCATION <input id="comp-loc"></label><button>ADD TO INVENTORY</button> <span id="comp-out"></span></form></div>
  <div class="panel"><h3>REQUEST A COMPONENT (goes to Prajwal)</h3><form id="creq-form"><label>COMPONENT <select id="creq-comp">${(state.components || []).map((c) => `<option value="${c.id}">${esc(c.name)} — ${c.quantity_available} available</option>`).join('')}</select></label><label>QUANTITY <input id="creq-qty" type="number" value="1"></label><label>WHY <input id="creq-why" required></label><button>SUBMIT REQUEST</button> <span id="creq-out"></span></form></div>`;
  $('#comp-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/components', { method: 'POST', body: { name: $('#comp-name').value, category: $('#comp-cat').value, quantityOwned: Number($('#comp-qty').value), quantityAvailable: Number($('#comp-qty').value), location: $('#comp-loc').value } }); $('#comp-out').textContent = 'Added.'; await refresh(); } catch (e) { $('#comp-out').textContent = e.message; } });
  $('#creq-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { const r = await api('/component-requests', { method: 'POST', body: { componentId: Number($('#creq-comp').value), quantity: Number($('#creq-qty').value), reason: $('#creq-why').value } }); $('#creq-out').textContent = 'Sent to Prajwal. ' + (r.warning || ''); await refresh(); } catch (e) { $('#creq-out').textContent = e.message; } });
}
function renderProcurement(v) {
  const hl = navFilter && navFilter.procurementId ? navFilter.procurementId : null;
  v.innerHTML = (hl ? navBanner('Procurement request') : '') + `<div class="panel"><h3>PROCUREMENT</h3><p class="mono dim">ROUTE: MEMBER / LEAD → PRAJWAL → TAPASKAR SIR</p>${(state.procurements || []).map((p) => `<p class="${p.id === hl ? 'highlight' : ''}"><b>${esc(p.name)}</b> × ${p.quantity} — <b>${esc(p.stage)}</b> · ₹${esc(p.total_price ?? p.unit_price ?? '—')} · ${esc(memberName(p.requester_id))}</p>`).join('') || '<p class="dim">No procurement requests yet.</p>'}</div>
  <div class="panel"><h3>SUBMIT A PROCUREMENT REQUEST</h3><form id="proc-form"><label>COMPONENT <input id="proc-name" required></label><label>QUANTITY <input id="proc-qty" type="number" value="1"></label><label>TECHNICAL JUSTIFICATION <textarea id="proc-just" required></textarea></label><label>WHY INVENTORY IS INSUFFICIENT <input id="proc-inv"></label><label>ESTIMATED UNIT PRICE (₹) <input id="proc-price" type="number"></label><label>VENDOR / LINK <input id="proc-vendor"></label><button>SUBMIT TO PRAJWAL</button> <span id="proc-out"></span></form></div>`;
  $('#proc-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { const r = await api('/procurements', { method: 'POST', body: { name: $('#proc-name').value, quantity: Number($('#proc-qty').value), justification: $('#proc-just').value, inventoryNote: $('#proc-inv').value, unitPrice: Number($('#proc-price').value) || null, totalPrice: (Number($('#proc-price').value) || 0) * Number($('#proc-qty').value), vendor: $('#proc-vendor').value } }); $('#proc-out').textContent = 'Submitted to Prajwal. ' + (r.inventoryWarning || ''); await refresh(); } catch (e) { $('#proc-out').textContent = e.message; } });
}
async function renderPassport(v) {
  v.innerHTML = '<div class="panel"><h3>ENGINEERING PASSPORT</h3><p class="dim">Loading…</p></div>';
  const targetId = (navFilter && navFilter.memberId) ? navFilter.memberId : me.id;
  let p;
  try { p = await api(`/passport/${targetId}`); }
  catch (e) { v.innerHTML = '<div class="panel"><h3>ENGINEERING PASSPORT</h3><p class="dim">You cannot view this passport.</p></div>'; return; }
  v.innerHTML = `<div class="panel"><h3>ENGINEERING PASSPORT — ${esc(p.member.name)}</h3>
  <p>${esc(displayIdentity(p.member))} · GitHub: ${esc(p.member.github_username || 'not linked')}</p>
  <h3>VERIFIED SKILLS</h3>${p.skills.map((s) => `<p><b>${esc(s.name)}</b> — ${esc(s.status)} ${s.reviewer_id ? '· verified by ' + esc(memberName(s.reviewer_id)) : ''} ${s.evidence ? `<br><span class="dim">Evidence: ${esc(s.evidence)}</span>` : ''}</p>`).join('') || '<p class="dim">No skills recorded yet.</p>'}
  <h3>APPROVED CONTRIBUTIONS</h3>${p.contributions.map((c) => `<p><b>${esc(c.title)}</b> — ${esc(c.outcome || '')}</p>`).join('') || '<p class="dim">No approved contributions yet.</p>'}
  <h3>GITHUB ACTIVITY (real, public only)</h3>${p.githubEvents.map((e) => `<p>${esc(e.kind)} — ${esc(e.title)}</p>`).join('') || '<p class="dim">No synced GitHub activity yet.</p>'}</div>
  <div class="panel"><h3>ADD A SKILL</h3><form id="skill-form"><label>SKILL <input id="skill-name" required></label><label>EVIDENCE LINK <input id="skill-ev"></label><button>ADD AS SELF-REPORTED</button> <span id="skill-out"></span></form></div>`;
  $('#skill-form').addEventListener('submit', async (ev) => { ev.preventDefault(); await api('/skills', { method: 'POST', body: { name: $('#skill-name').value, evidence: $('#skill-ev').value } }); $('#skill-out').textContent = 'Added as Self-reported.'; });
}
async function renderIntelligence(v) {
  v.innerHTML = '<div class="panel"><h3>PROJECT INTELLIGENCE</h3><p class="dim">Loading…</p></div>';
  const intel = await api('/intelligence');
  v.innerHTML = `<div class="panel"><h3>PROJECT INTELLIGENCE</h3><p>${esc(intel.summary)}</p>${intel.findings.map((f) => `<p><span class="tag amber">${esc(f.type)}</span> ${esc(f.text)} ${f.ref ? `<span class="mono">${esc(f.ref)}</span>` : ''}</p>`).join('') || '<p>No findings.</p>'}</div>
  <div class="panel"><h3>ARC INTELLIGENCE CORE — ASK ARC</h3><form id="ask-form"><label>ASK <input id="ask-q" placeholder="What am I supposed to do today?"></label><button>ASK</button> <span id="ask-out2"></span></form></div>`;
  $('#ask-form').addEventListener('submit', async (ev) => { ev.preventDefault(); const r = await api('/ask', { method: 'POST', body: { question: $('#ask-q').value } }); showAskAnswer($('#ask-out2'), r); speak(r.answer); });
}
async function renderMissionControl(v) {
  v.innerHTML = '<div class="panel"><h3>MISSION CONTROL</h3><p class="dim">Loading your domain learning…</p></div>';
  // Personalised learning ONLY: the server returns the signed-in
  // user's own domain track and the shared core paths — nothing from
  // any other domain. The full club site is NOT embedded here, because
  // its iframe would show every domain's learning at once; it is
  // linked below, clearly labelled as the full club site. Teams,
  // members and everybody's work stay visible to everyone elsewhere
  // in ARC OS — learning is the one thing personalised by domain.
  let mc = null;
  try { mc = await api('/mission-control'); } catch (e) {
    v.innerHTML = '<div class="panel"><h3>MISSION CONTROL</h3><p class="dim">Mission Control is for Members and Leads only.</p></div>';
    return;
  }
  const track = mc.domainTrack;
  v.innerHTML = `<div class="panel"><h3>MISSION CONTROL — YOUR LEARNING · ${esc(mc.domain || '')}</h3>
    <p class="dim">Only your domain's learning is shown here. ${mc.live === false ? 'The live learning details could not be loaded just now, so only the track name is shown below.' : 'Live from the club site.'}</p>
    ${track ? `<h3>YOUR DOMAIN PATH — ${esc(track.domain)}</h3>${track.note ? `<p>${esc(track.note)}</p>` : ''}${track.startHere ? `<p class="dim">Start here: <b>${esc(track.startHere)}</b></p>` : ''}
    ${(track.resources || []).map((r) => `<p><a href="${esc(r.url)}" target="_blank" rel="noopener"><b>${esc(r.title)}</b></a> <span class="dim">· ${esc(r.provider || '')}${r.level ? ' · ' + esc(r.level) : ''}</span><br>${esc(r.why || '')}</p>`).join('') || '<p class="dim">No resources listed for this domain yet.</p>'}` : `<p class="dim">Your domain learning path — ${esc(mc.domain || '')} — could not be loaded live. Use the link below for the full club site.</p>`}
    <h3>CORE LEARNING PATHS — SHARED BY EVERY MEMBER</h3>
    ${(mc.corePaths || []).map((c) => `<p><b>${esc(c.level || '')} — ${esc(c.title || '')}</b> — <a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.name || '')}</a><br><span class="dim">${esc(c.note || '')}</span></p>`).join('') || '<p class="dim">Core paths could not be loaded live.</p>'}
    <p><a href="${esc(mc.url)}" target="_blank" rel="noopener">OPEN THE FULL CLUB MISSION CONTROL SITE IN A NEW TAB ↗</a> <span class="dim">· Source: ${esc(mc.repo)} — that site shows all domains; this page shows only yours.</span></p>
    </div>`;
}
function renderMembers(v) {
  const hl = navFilter && navFilter.memberId ? navFilter.memberId : null;
  v.innerHTML = (hl ? navBanner('Member') : '') + `<div class="grid2">${(state.members || []).map((m) => `<div class="panel${m.id === hl ? ' highlight' : ''}">${memberPhoto(m)}<h3>${esc(m.name)}</h3><p class="mono">${esc(displayIdentity(m))}</p>${(m.role === 'member' || m.role === 'lead') ? `<p>GitHub: ${esc(m.github_username || '—')} · Lead: ${esc(m.lead_name || (m.role === 'lead' ? '— (Domain Lead)' : 'Not decided'))}</p>` : `<p>GitHub: ${esc(m.github_username || '—')}</p>`}<button data-gh="${m.id}" ${m.github_username ? '' : 'disabled'}>SYNC GITHUB</button></div>`).join('')}</div>`;
  v.querySelectorAll('[data-gh]').forEach((b) => b.addEventListener('click', async () => { const r = await api('/github/sync', { method: 'POST', body: { memberId: Number(b.dataset.gh) } }); alert(`GitHub sync: ${r.repos} repos, ${r.events} public events, ${r.stored} new.`); await refresh(); }));
}
function renderSettings(v) {
  const isSuper = me.role === 'super_admin';
  v.innerHTML = `<div class="panel"><h3>SETTINGS</h3><p>Signed in as <b>${esc(me.name)}</b> — ${esc(displayIdentity(me))}.</p>
  <p>GitHub: ${esc(me.github_username || 'not linked')} — ${esc(me.github_status || 'disconnected')}</p>
  <form id="gh-form"><label>GITHUB USERNAME <input id="gh-user" value="${esc(me.github_username || '')}" placeholder="e.g. Sophon-001"></label><button>LINK &amp; SYNC PUBLIC PROFILE</button> <span id="gh-out"></span></form>
  <p class="dim">GitHub sign-in (OAuth) is not set up, and ARC OS does not need it — no GitHub password is ever asked for. Public-profile sync works from your username alone: link it above, then SYNC GITHUB (Members tab) to pull in your public repos and activity. Until a sync runs, the header shows 0 synced — that means "not synced yet", not "not connected".</p>
  <h3>CHANGE PASSWORD</h3><form id="pw-form"><label>CURRENT <input id="pw-cur" type="password"></label><label>NEW <input id="pw-new" type="password"></label><button>CHANGE PASSWORD</button> <span id="pw-out"></span></form></div>
  ${isSuper ? `<div class="panel"><h3>ACCOUNTS</h3><p>Issue one-time temporary passwords from here. The member must change it on next login. You can also set everyone's temporary password to their first name (for now) — except your own account, which you set yourself during first-time setup.</p><p><button id="firstname-btn">SET FIRST-NAME TEMP PASSWORDS FOR ALL</button> <span id="firstname-out"></span></p><div id="admin-accounts">Loading…</div></div>` : ''}`;
  $('#gh-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/github/link-public', { method: 'POST', body: { username: $('#gh-user').value.trim() } }); const r = await api('/github/sync', { method: 'POST', body: {} }); $('#gh-out').textContent = `Linked. Synced ${r.repos} repos, ${r.events} events.`; await refresh(); } catch (e) { $('#gh-out').textContent = e.message; } });
  $('#pw-form').addEventListener('submit', async (ev) => { ev.preventDefault(); try { await api('/auth/change-password', { method: 'POST', body: { current: $('#pw-cur').value, next: $('#pw-new').value } }); $('#pw-out').textContent = 'Changed — sign in again.'; } catch (e) { $('#pw-out').textContent = e.message; } });
  if (isSuper) { $('#firstname-btn').addEventListener('click', async () => { if (!confirm('Set every member\'s temporary password to their first name? Members who already chose a real password are skipped, and your own account is never changed.')) return; try { const r = await api('/admin/first-name-passwords', { method: 'POST', body: {} }); $('#firstname-out').textContent = `Set for ${r.issued.length} member(s).`; } catch (e) { $('#firstname-out').textContent = e.message; } }); api('/admin/accounts').then((r) => { $('#admin-accounts').innerHTML = r.accounts.map((a) => `<p>${esc(a.name)} — ${esc(displayIdentity(a))} · ${a.has_password ? 'password set' : 'no password'} <button data-temp="${a.id}">ISSUE TEMP PASSWORD</button></p>`).join(''); document.querySelectorAll('[data-temp]').forEach((b) => b.addEventListener('click', async () => { const tp = prompt('Temporary password for this member (8+ characters, give it to them privately):'); if (!tp) return; await api('/admin/temp-password', { method: 'POST', body: { memberId: Number(b.dataset.temp), tempPassword: tp } }); alert('Temporary password issued.'); })); }); }
  // Personal JARVIS Memory — this user's OWN saved personalization.
  // Nobody else can see it: not members, not leads, not faculty, not
  // admins. Saved memory (how you like JARVIS to talk and work with
  // you) and conversation history (recent things you asked) are shown
  // and cleared separately.
  // (insertAdjacentHTML, not innerHTML += : the latter would destroy
  // the event listeners attached above on the settings forms.)
  v.insertAdjacentHTML('beforeend', `<div class="panel"><h3>PERSONAL JARVIS MEMORY</h3><p class="dim">What JARVIS remembers about how YOU like to work — your preferences, not club records. Only you can see or change this.</p><div id="jarvis-memory">Loading your memory…</div></div>`);
  renderMemorySection();
}
async function renderMemorySection() {
  const el = $('#jarvis-memory');
  if (!el) return;
  let data;
  try { data = await api('/jarvis/memory'); }
  catch (e) { el.innerHTML = '<p class="dim">Could not load your memory. Try refreshing the page.</p>'; return; }
  const s = data.settings || {};
  const mems = data.memories || [];
  const turns = data.turns || [];
  el.innerHTML = `
  <p><label><input type="checkbox" id="mem-enabled" ${s.memoryEnabled ? 'checked' : ''}> Remember how I like to work (personal memory)</label></p>
  <p><label><input type="checkbox" id="mem-personality" ${s.personalityEnabled ? 'checked' : ''}> Let JARVIS adapt its tone and style to me</label></p>
  <p><label><input type="checkbox" id="mem-temp" ${s.tempMode ? 'checked' : ''}> Temporary conversation — while on, nothing from our chats is saved and saved memory is not used</label></p>
  <span id="mem-settings-out"></span>
  <h3>SAVED MEMORIES (${mems.length})</h3>
  ${mems.map((m) => `<p><b>${esc(m.key)}</b> <span class="tag">${esc(m.category)} · ${esc(m.kind)}${m.kind === 'inferred' ? ' · confidence ' + Number(m.confidence).toFixed(2) : ''}</span><br>${esc(m.value)} <button data-mem-edit="${m.id}">EDIT</button> <button data-mem-del="${m.id}">DELETE</button></p>`).join('') || '<p class="dim">Nothing saved yet. Say "remember this: …" to JARVIS, or add one below.</p>'}
  <form id="mem-add-form"><label>ADD A MEMORY <input id="mem-add-value" placeholder="e.g. always explain the code before the commands" required></label><label>CATEGORY <select id="mem-add-cat"><option value="explicit">Instruction</option><option value="communication">Communication</option><option value="interaction">Interaction style</option><option value="work">Work / project</option></select></label><button>REMEMBER THIS</button> <span id="mem-add-out"></span></form>
  <h3>CONVERSATION HISTORY (${turns.length} recent)</h3>
  <p class="dim">Recent things you asked JARVIS — separate from saved memories. Clearing history does not delete your saved memories.</p>
  ${turns.map((t) => `<p><span class="mono dim">${esc((t.created_at || '').slice(0, 16).replace('T', ' '))}</span> ${esc(t.question)} <span class="dim">— ${esc(t.topic || '')}</span></p>`).join('') || '<p class="dim">No recent conversations.</p>'}
  <p><button id="mem-clear-history">CLEAR CONVERSATION HISTORY</button> <button id="mem-clear-all">CLEAR MY JARVIS MEMORY</button> <span id="mem-clear-out"></span></p>`;
  const saveSettings = async () => {
    try {
      const r = await api('/jarvis/memory/settings', { method: 'POST', body: { memoryEnabled: $('#mem-enabled').checked, personalityEnabled: $('#mem-personality').checked, tempMode: $('#mem-temp').checked } });
      $('#mem-settings-out').textContent = r.settings.tempMode ? 'Temporary conversation is ON — nothing will be saved until you turn it off.' : 'Saved.';
    } catch (e) { $('#mem-settings-out').textContent = e.message; }
  };
  $('#mem-enabled').addEventListener('change', saveSettings);
  $('#mem-personality').addEventListener('change', saveSettings);
  $('#mem-temp').addEventListener('change', saveSettings);
  el.querySelectorAll('[data-mem-del]').forEach((b) => b.addEventListener('click', async () => { await api(`/jarvis/memory/${b.dataset.memDel}`, { method: 'DELETE' }); renderMemorySection(); }));
  el.querySelectorAll('[data-mem-edit]').forEach((b) => b.addEventListener('click', async () => {
    const cur = mems.find((m) => String(m.id) === String(b.dataset.memEdit));
    const nv = prompt('Edit this memory:', cur ? cur.value : '');
    if (!nv) return;
    try { await api(`/jarvis/memory/${b.dataset.memEdit}`, { method: 'PUT', body: { value: nv } }); } catch (e) { alert(e.message); return; }
    renderMemorySection();
  }));
  $('#mem-add-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try { await api('/jarvis/memory', { method: 'POST', body: { category: $('#mem-add-cat').value, value: $('#mem-add-value').value } }); $('#mem-add-out').textContent = 'Remembered.'; renderMemorySection(); }
    catch (e) { $('#mem-add-out').textContent = e.message; }
  });
  $('#mem-clear-history').addEventListener('click', async () => { if (!confirm('Delete your recent conversation history? Your saved memories stay.')) return; await api('/jarvis/memory/history/clear', { method: 'POST', body: {} }); $('#mem-clear-out').textContent = 'Conversation history cleared. Saved memories kept.'; renderMemorySection(); });
  $('#mem-clear-all').addEventListener('click', async () => { if (!confirm('Delete ALL your personal JARVIS memory and conversation history? This cannot be undone. Club records are not affected.')) return; await api('/jarvis/memory/clear', { method: 'POST', body: {} }); $('#mem-clear-out').textContent = 'Your personal JARVIS memory is deleted.'; renderMemorySection(); });
}

// ---------- command palette ----------
document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); $('#palette').hidden = false; $('#palette-input').focus(); }
  if (ev.key === 'Escape') $('#palette').hidden = true;
});
const COMMANDS = [['Brief me', () => { briefText().then(speak); }], ['Show my tasks', () => showTab('mywork')], ['Open inventory', () => showTab('inventory')], ['Open procurement', () => showTab('procurement')], ['Show blockers', () => showTab('mywork')], ['Open meetings', () => showTab('meetings')], ['Open announcements', () => showTab('announcements')], ['Open members', () => showTab('members')], ['Open passport', () => showTab('passport')], ['Open Mission Control', () => showTab('mission')]];
$('#palette-input').addEventListener('input', () => {
  const q = $('#palette-input').value.toLowerCase();
  const visible = COMMANDS.map((c, i) => [c, i]).filter(([[label]]) => label.toLowerCase().includes(q) && (label !== 'Open Mission Control' || canMissionControl(me)));
  $('#palette-list').innerHTML = visible.map(([[label], i]) => `<div data-cmd="${i}">${label}</div>`).join('');
  document.querySelectorAll('#palette-list div').forEach((d) => d.addEventListener('click', () => { COMMANDS[Number(d.dataset.cmd)][1](); $('#palette').hidden = true; }));
});
$('#talk-btn').addEventListener('click', startListening);
$('#handsfree-btn').addEventListener('click', () => { if (handsFree) disableHandsFree(); else enableHandsFree(); });
$('#hf-interrupt-btn').addEventListener('click', interruptJarvis);
$('#brief-btn').addEventListener('click', async () => { const b = await briefText(); speak(b); });
$('#mic-test-btn').addEventListener('click', testMicrophone);
$('#voice-toggle').addEventListener('click', () => { voiceOn = !voiceOn; if (!voiceOn) stopSpeak(); $('#voice-toggle').textContent = 'VOICE: ' + (voiceOn ? 'ON' : 'OFF'); $('#voice-state').textContent = voiceOn ? 'VOICE ON — EVENTS WILL BE SPOKEN' : 'VOICE OFF'; });
$('#sound-btn').addEventListener('click', () => speak('Sound is on.'));
if ('speechSynthesis' in window) speechSynthesis.getVoices();

// ---------- boot ----------
// If a session already exists, never flash the login form: hide it
// while the session is checked, and go straight into the workspace.
(async () => {
  const t = token();
  if (t) { $('#login-screen').hidden = true; $('#session-check').hidden = false; }
  try {
    const s = await api('/auth/status');
    $('#auth-status').textContent = s.setupNeeded ? 'First-time setup is needed. Enter the one-time setup code to set your password.' : 'Sign in with your name and password.';
    const setupOn = s.setupNeeded;
    $('#setup-btn').hidden = !setupOn; $('#setup-divider').hidden = !setupOn;
    if (!setupOn) $('#setup-box').hidden = true;
  } catch (e) { $('#auth-status').textContent = 'Could not reach the server. Please try again.'; }
  if (!t) return;
  try {
    const res = await fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + t } });
    if (!res.ok) throw new Error('session expired');
    const m = await res.json();
    if (m.member) { enterApp(m.member); return; }
    throw new Error('no member');
  } catch (_) {
    // Stale session: drop it and show the login screen again.
    localStorage.removeItem('arc_token');
    $('#session-check').hidden = true; $('#login-screen').hidden = false;
  }
})();
