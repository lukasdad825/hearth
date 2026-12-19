'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LOCK = '<svg viewBox="0 0 16 16"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
const CAT_GROUP = { Education: 'Learning', Productivity: 'Search & tools', Search: 'Search & tools', News: 'Search & tools' };

let D = null;                 // bootstrap data
let V = { view: 'class', classId: null };
const LIVE = new Map();       // studentId -> live view
let EVENTS = [];              // today's events for the current class
let ws = null;
let openStudent = null;

/* ---------- utils ---------- */
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { location.href = '/login.html'; throw new Error('signed out'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { toast(j.error || 'Something went wrong', true); throw new Error(j.error); }
  return j;
}
let tt; function toast(m, err) { const t = $('#toast'); t.textContent = m; t.className = 'toast show' + (err ? ' err' : ''); clearTimeout(tt); tt = setTimeout(() => t.className = 'toast', 2600); }
const fmtT = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const ago = ms => { if (!ms) return 'never'; const m = Math.round((Date.now() - ms) / 60e3); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : fmtT(ms); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u || ''; } };
const isAdmin = () => D.me.role === 'admin';
const student = id => D.students.find(s => s.id === id);
const cls = () => D.classes.find(c => c.id === V.classId);
const pal = id => 'c' + (Math.abs([...String(id)].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7)) % 6);
const initials = n => esc((n || '?').trim()[0]?.toUpperCase() || '?');
const linesOf = s => String(s || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean);

async function load() {
  D = await api('GET', '/api/bootstrap');
  D.live.forEach(l => LIVE.set(l.studentId, l));
  if (!D.classes.some(c => c.id === V.classId)) V.classId = D.classes[0]?.id || null;
  $('#school').textContent = D.settings.schoolName || 'Classroom & Filter';
  render();
  if (V.view === 'class') loadEvents();
}

/* ---------- realtime ---------- */
function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
  ws.onopen = () => watch();
  ws.onclose = () => setTimeout(connect, 3000);
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'live') { const prev = LIVE.get(m.studentId); LIVE.set(m.studentId, { ...m, thumb: m.online ? prev?.thumb || null : null }); scheduleScreens(); if (openStudent === m.studentId) renderStudentModal(); }
    else if (m.type === 'thumb') { const l = LIVE.get(m.studentId); if (l && l.online) { l.thumb = m.data; scheduleScreens(); if (openStudent === m.studentId) renderStudentModal(); } }
    else if (m.type === 'event') { if (cls()?.studentIds.includes(m.studentId)) { EVENTS.push(m); scheduleScreens(); } }
    else if (m.type === 'request') { D.requests.push(m.request); if (V.view === 'class') render(); toast('New unblock request'); }
    else if (m.type === 'requestDone') { D.requests = D.requests.filter(r => r.id !== m.id); if (V.view === 'class') render(); }
    else if (m.type === 'refresh') load();
  };
}
function watch() { if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'watch', classId: V.view === 'class' && !document.hidden ? V.classId : null })); }
document.addEventListener('visibilitychange', watch); // no screen pictures while this tab is hidden
let raf = null; function scheduleScreens() { if (raf) return; raf = setTimeout(() => { raf = null; if (V.view === 'class' && !$('#scrim').classList.contains('open') || openStudent) renderClassroomLive(); }, 400); }

async function loadEvents() {
  if (!V.classId) { EVENTS = []; return; }
  EVENTS = await api('GET', `/api/classes/${V.classId}/activity?since=${new Date().setHours(0, 0, 0, 0)}`);
  renderClassroomLive();
}

/* ---------- shell ---------- */
function go(view, classId) {
  V.view = view; if (classId) V.classId = classId;
  closeModal(); render(); watch();
  if (view === 'class') loadEvents();
}
function render() {
  renderSide(); renderTop();
  const m = $('#main'); m.className = 'main' + (V.view === 'class' ? '' : ' single');
  ({ class: viewClass, classes: viewClasses, students: viewStudents, policies: viewPolicies, staff: viewStaff, setup: viewSetup, account: viewAccount }[V.view] || viewClass)();
}
function renderSide() {
  const c = cls();
  const nav = [['class', 'Classroom'], ['classes', 'Classes & rosters'], ...(isAdmin() ? [['students', 'Students'], ['policies', 'Filter policies'], ['staff', 'Staff'], ['setup', 'Setup & devices']] : []), ['account', 'My account']];
  $('#side').innerHTML = `
    <div class="who"><div class="av">${initials(D.me.name)}</div><h3>${esc(D.me.name)}</h3><p>${D.me.role === 'admin' ? 'Administrator' : 'Teacher'}</p></div>
    <ul class="navl">${nav.map(([k, l]) => `<li><a href="#" data-go="${k}" class="${V.view === k ? 'cur' : ''}">${l}</a></li>`).join('')}<li><a href="#" data-act="logout">Sign out</a></li></ul>
    <div class="sec"><h4>Classes</h4><div class="chips">${D.classes.map(x => `<button class="chip ${pal(x.id)} ${x.id === V.classId && V.view === 'class' ? 'sel' : ''}" data-cls="${x.id}">${esc(x.name)}</button>`).join('') || '<span class="muted" style="font-size:11.5px">No classes yet</span>'}</div></div>
    ${c && V.view === 'class' ? `<div class="sec"><h4>Students${c.period ? ' · ' + esc(c.period) : ''}</h4><ul class="devlist">${c.studentIds.map(id => { const s = student(id); if (!s) return ''; const l = LIVE.get(id) || {}; return `<li data-stu="${id}"><span class="dot ${l.locked ? 'lock' : anyOn(id) ? '' : 'off'}"></span>${esc(s.name)}<small>${l.online ? 'Online' : ipadOn(id) ? 'iPad' : 'Offline'}</small></li>`; }).join('') || '<li class="muted">No students yet</li>'}</ul></div>` : ''}
    <div class="notice"><b>Visible monitoring</b>Student Chromebooks show a “Managed by Hearth” badge. Teachers can view screens at any time.</div>`;
}
function renderTop() {
  const c = cls(), el = $('#topActs');
  if (V.view !== 'class' || !c) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <button class="btn" data-act="offToggle" title="Shortcut: O"><span class="tog ${c.off ? '' : 'on'}"></span> ${c.off ? 'Hearth off' : 'Hearth on'}</button>
    <button class="btn ${c.focus ? 'on' : ''}" data-act="focus" ${c.off ? 'disabled' : ''} title="Shortcut: F">${c.focus ? 'Class focus on' : 'Class focus'}</button>
    <button class="btn" data-act="lockAll" ${c.off ? 'disabled' : ''} title="Shortcut: L">${allLocked(c) ? 'Unlock all' : 'Lock all'}</button>
    <button class="btn pri" data-act="push" title="Shortcut: P">Push URL</button>`;
  $('#app').classList.toggle('paused', !!c.off);
}
const ipadOn = id => !!LIVE.get(id)?.ipad?.online;
const anyOn = id => !!LIVE.get(id)?.online || ipadOn(id);
const hasIpad = id => (student(id)?.devices || []).some(d => d.kind === 'ipad');
const allLocked = c => c.studentIds.length && c.studentIds.every(id => LIVE.get(id)?.locked);

/* ---------- classroom ---------- */
function viewClass() {
  const c = cls(), m = $('#main');
  if (!c) {
    m.className = 'main single';
    m.innerHTML = `<section class="card"><div class="empty"><b>No classes yet</b>Create a class, then add students by their school email.<br><button class="btn pri" data-act="newClass">Create a class</button></div></section>`;
    return;
  }
  const offTxt = c.off ? `<div class="offbar full"><b>Hearth is off for ${esc(c.name)}.</b> Nothing is blocked for these students ${c.offUntil === 'forever' ? 'until you turn it back on' : 'until ' + fmtT(c.offUntil)}. You can still view their screens.<span class="sp"></span><button class="btn sm pri" data-act="offOn">Turn Hearth back on</button></div>` : '';
  m.innerHTML = `${offTxt}
    <section class="card"><div class="card-h"><h2>Live screens · ${esc(c.name)}</h2><div class="acts"><button class="btn sm" data-act="closeAll" ${c.studentIds.length ? '' : 'disabled'}>Close all tabs</button></div></div><div id="screens"></div></section>
    <div class="stack">
      <section class="card"><div class="card-h"><h2>Unblock requests</h2></div><div id="reqs"></div></section>
      <section class="card"><div class="card-h"><h2>Recent blocks</h2></div><div id="recent"></div></section>
    </div>
    <section class="card full"><div class="card-h"><h2>Today’s browsing · ${esc(c.name)} roster</h2></div><div id="tl"></div>
      <div class="legend"><span><i style="background:var(--mint-bar)"></i>Learning</span><span><i style="background:var(--sky-bar)"></i>Search &amp; tools</span><span><i style="background:var(--peach-bar)"></i>Entertainment</span><span><i style="background:#e9ecf1"></i>Other</span><span><i style="background:var(--hot)"></i>Blocked attempt</span></div></section>`;
  renderClassroomLive();
}
function thumbHTML(id) {
  const l = LIVE.get(id) || {};
  const active = (l.tabs || []).find(t => t.active);
  let h;
  if (!l.online && l.ipad?.online) {
    h = `<div class="ph" style="justify-content:flex-start;align-items:stretch;text-align:left;padding:8px 10px"><b style="margin-bottom:2px">iPad · recent sites</b>${(l.ipad.recent || []).slice(0, 5).map(r => `<span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${r.blocked ? 'color:var(--rose-ink)' : ''}">${r.blocked ? '⛔ ' : ''}${esc(r.domain)}</span>`).join('') || '<span>No sites yet</span>'}</div>`;
    if (l.locked) h += `<div class="ph lck">${LOCK}<b>Internet paused</b></div>`;
    return h;
  }
  if (!l.online) h = `<div class="ph"><b>Offline</b>Last seen ${ago(Math.max(l.lastSeen || 0, l.ipad?.lastSeen || 0))}</div>`;
  else if (active?.blocked) h = `<div class="ph blk"><b>Blocked page</b>${esc(host(active.blocked))}</div>`;
  else if (l.thumb) h = `<img src="${l.thumb}" alt="">`;
  else if (active) h = `<div class="ph"><b>${esc(active.title || host(active.url))}</b>${esc(host(active.url))}<span style="font-size:9.5px">Picture appears in a few seconds</span></div>`;
  else h = `<div class="ph"><b>No tabs open</b></div>`;
  if (l.locked && l.online) h += `<div class="ph lck">${LOCK}<b>Screen locked</b></div>`;
  return h;
}
function renderClassroomLive() {
  const c = cls(); if (!c || V.view !== 'class') return;
  renderSide();
  const scr = $('#screens'); if (!scr) return;
  if (!c.studentIds.length) {
    scr.innerHTML = `<div class="empty"><b>This roster is empty</b>Add students by their school email address.<br><button class="btn pri" data-act="editClass" data-id="${c.id}">Add students</button></div>`;
  } else {
    const ids = [...c.studentIds].sort((a, b) => (+anyOn(b) - +anyOn(a)) || (student(a)?.name || '').localeCompare(student(b)?.name || ''));
    scr.innerHTML = `<div class="screens">${ids.map(id => {
      const s = student(id); if (!s) return '';
      const l = LIVE.get(id) || {}, active = (l.tabs || []).find(t => t.active);
      return `<div class="scr" data-stu="${id}">
        <div class="scr-h"><span class="mini-av ${pal(id)}">${initials(s.name)}</span><div><b>${esc(s.name)}</b><small><span class="dot ${l.locked ? 'lock' : anyOn(id) ? '' : 'off'}"></span>${l.locked ? (l.online ? 'Locked' : 'Paused') : l.online ? 'Online' : ipadOn(id) ? 'Online · iPad' : 'Offline'}${hasIpad(id) && l.online ? ' · has iPad' : ''}</small></div></div>
        <div class="thumb">${thumbHTML(id)}</div>
        <div class="url">${l.online && active ? esc(host(active.url)) + ' · ' + l.tabs.length + ' tab' + (l.tabs.length === 1 ? '' : 's') : '&nbsp;'}</div>
        <div class="acts"><button class="btn" data-act="lockOne" data-id="${id}" ${c.off ? 'disabled' : ''} title="${!l.online && ipadOn(id) ? 'Pauses the iPad’s internet' : 'Locks the screen'}">${l.locked ? (!l.online && ipadOn(id) ? 'Resume' : 'Unlock') : (!l.online && ipadOn(id) ? 'Pause' : 'Lock')}</button>
        <button class="btn" data-act="closeActive" data-id="${id}" ${l.online && active ? '' : 'disabled'}>Close tab</button></div></div>`;
    }).join('')}</div>`;
  }
  // requests
  const reqs = D.requests.filter(r => c.studentIds.includes(r.studentId));
  $('#reqs').innerHTML = reqs.length ? reqs.map(r => `<div class="rb"><span class="mini-av ${pal(r.studentId)}">${initials(student(r.studentId)?.name)}</span>
    <span class="grow"><b style="font-weight:600;color:var(--ink)">${esc(student(r.studentId)?.name)}</b> wants ${esc(r.domain)}${r.reason ? `<br><span class="muted">“${esc(r.reason)}”</span>` : ''}</span>
    <button class="btn sm" data-act="reqDeny" data-id="${r.id}">Deny</button><button class="btn sm pri" data-act="reqOk" data-id="${r.id}">Allow</button></div>`).join('')
    : '<div class="empty" style="padding:16px">No requests right now</div>';
  // recent blocks
  const blocks = EVENTS.filter(e => e.blocked).slice(-6).reverse();
  $('#recent').innerHTML = blocks.length ? blocks.map(e => `<div class="rb"><span class="mini-av ${pal(e.studentId)}">${initials(student(e.studentId)?.name)}</span>
    <span class="grow"><b style="font-weight:600;color:var(--ink)">${esc(student(e.studentId)?.name)}</b> tried ${esc(e.domain)}</span><span class="tag c-rose">${esc(e.blocked)}</span><time>${fmtT(e.ts)}</time></div>`).join('')
    : '<div class="empty" style="padding:16px">Nothing blocked today</div>';
  renderTimeline(c);
}
function renderTimeline(c) {
  const el = $('#tl'); if (!el) return;
  if (!c.studentIds.length) { el.innerHTML = '<div class="empty">No students on this roster yet</div>'; return; }
  const day0 = new Date().setHours(0, 0, 0, 0), nowM = (Date.now() - day0) / 60e3;
  const mins = EVENTS.map(e => (e.ts - day0) / 60e3);
  let h0 = Math.min(7, ...mins.map(m => Math.floor(m / 60))), h1 = Math.max(16, Math.ceil(nowM / 60), ...mins.map(m => Math.ceil(m / 60)));
  h1 = Math.min(24, Math.max(h1, h0 + 4));
  const SPAN = (h1 - h0) * 60, pct = m => ((m - h0 * 60) / SPAN * 100).toFixed(3) + '%';
  const by = {}; EVENTS.forEach(e => (by[e.studentId] = by[e.studentId] || []).push(e));
  let h = `<div class="tlg"><div></div><div class="hours" style="grid-template-columns:repeat(${h1 - h0},1fr)">${Array.from({ length: h1 - h0 }, (_, i) => `<span>${new Date(day0 + (h0 + i) * 3600e3).toLocaleTimeString([], { hour: 'numeric' })}</span>`).join('')}</div>`;
  for (const id of c.studentIds) {
    const s = student(id); if (!s) continue;
    const evs = (by[id] || []).sort((a, b) => a.ts - b.ts);
    h += `<div class="tlname" data-stu="${id}">${esc(s.name)}</div><div class="lane" style="background:linear-gradient(90deg,var(--line2) 1px,transparent 1px) 0 0/${100 / (h1 - h0)}% 100%">`;
    evs.forEach((e, i) => {
      const a = (e.ts - day0) / 60e3;
      if (e.blocked) { h += `<div class="bar blk" style="left:${pct(a)};width:0" data-tip="${esc(s.name)}|Blocked: ${esc(e.blocked)} · ${fmtT(e.ts)}|${esc(e.domain)}"></div>`; return; }
      const next = evs.slice(i + 1).find(x => !x.blocked);
      const b = Math.min(next ? (next.ts - day0) / 60e3 : nowM, a + 30, nowM);
      h += `<div class="bar ${esc(e.category)}" style="left:${pct(a)};width:max(3px,${((Math.max(b - a, .5)) / SPAN * 100).toFixed(3)}%)" data-tip="${esc(s.name)}|${esc(e.category)} · ${fmtT(e.ts)}|${esc(e.title || e.domain)}"></div>`;
    });
    h += '</div>';
  }
  if (nowM / 60 >= h0 && nowM / 60 <= h1) h += `<div class="now" style="left:calc(110px + (100% - 110px) * ${(nowM - h0 * 60) / SPAN})"></div>`;
  el.innerHTML = h + '</div>';
}

/* ---------- student modal ---------- */
function openStudentModal(id) { openStudent = id; $('#scrim').classList.add('open'); renderStudentModal(); loadHistory(id); }
let HIST = [];
async function loadHistory(id) { HIST = await api('GET', `/api/students/${id}/activity?since=${Date.now() - 7 * 864e5}`); if (openStudent === id) renderStudentModal(); }
function renderStudentModal() {
  const id = openStudent, s = student(id); if (!s) return;
  const l = LIVE.get(id) || {}, c = cls();
  $('#modal').innerHTML = `<div class="mh"><span class="mini-av ${pal(id)}" style="width:30px;height:30px;font-size:12px">${initials(s.name)}</span>
    <h3>${esc(s.name)} <span class="muted" style="font-weight:400;font-size:12px">· ${esc(s.email)}</span></h3><button class="x" data-act="close">×</button></div>
    <div class="mb"><div class="thumb" style="aspect-ratio:16/9">${thumbHTML(id)}</div>
    <div class="tabs">${!l.online ? `<div class="muted">${ipadOn(id) ? 'Using an iPad. iPads report sites visited, not tabs. Use Apple Classroom to view an iPad’s screen.' : 'Offline'}</div>` : (l.tabs || []).map(t => `<div><span class="t">${t.blocked ? '⛔ ' : ''}${esc(t.title || t.url)} <span class="muted">${esc(host(t.blocked || t.url))}</span></span>${t.active ? '<span class="act">active</span>' : ''}<button class="x" style="font-size:15px" data-act="closeTab" data-id="${id}" data-tab="${t.id}" title="Close tab">×</button></div>`).join('') || '<div class="muted">No tabs open</div>'}</div>
    <div class="see"><b style="color:var(--ink)">What ${esc(s.name)} sees:</b> ${(s.devices || []).some(d => d.kind === 'chromebook') || !(s.devices || []).length ? 'On a Chromebook, a “Managed by Hearth” badge and this notice at sign-in: “This Chromebook is managed by your school. Your teachers can see your open tabs and the sites you visit.”' : ''} ${hasIpad(id) ? 'On an iPad, the setup page and the installed profile say: “Your teachers can see which websites this iPad visits.”' : ''}</div>
    <h4 style="margin:16px 0 6px;font-size:12px">Devices</h4>
    ${(s.devices || []).map(d => `<div class="rb"><span class="grow">${d.kind === 'ipad' ? 'iPad (web filter profile)' : 'Chromebook (extension)'} <span class="muted">· added ${new Date(d.created).toLocaleDateString()} · last seen ${ago(d.lastSeen)}</span></span><button class="btn sm danger" data-act="rmDevice" data-id="${d.id}">Remove</button></div>`).join('') || '<div class="muted">No devices yet. Chromebooks join automatically.</div>'}
    <div id="ipadLink" style="margin-top:8px"><button class="btn sm" data-act="ipadLink" data-id="${id}">Set up an iPad for ${esc(s.name)}</button></div>
    <h4 style="margin:16px 0 6px;font-size:12px">Last 7 days</h4>
    <div style="max-height:180px;overflow:auto">${HIST.length ? HIST.slice(-60).reverse().map(e => `<div class="rb"><span class="grow">${e.blocked ? '⛔ ' : ''}${esc(e.title || e.domain)} <span class="muted">${esc(e.domain)}</span></span><time>${new Date(e.ts).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</time></div>`).join('') : '<div class="muted">No browsing recorded</div>'}</div></div>
    <div class="mf"><span class="sp"></span>
      <button class="btn" data-act="lockOne" data-id="${id}" ${c?.off ? 'disabled' : ''}>${l.locked ? 'Unlock' : 'Lock'}${hasIpad(id) ? (l.locked ? ' (and resume iPad)' : ' (and pause iPad)') : ' screen'}</button>
      <button class="btn pri" data-act="pushOne" data-id="${id}" ${l.online ? '' : 'disabled'} title="Chromebooks only">Push URL</button></div>`;
}
function closeModal() { $('#scrim').classList.remove('open'); openStudent = null; }
function modal(html) { openStudent = null; $('#modal').innerHTML = html; $('#scrim').classList.add('open'); setTimeout(() => $('#modal input,#modal textarea')?.focus(), 30); }

/* ---------- classes view ---------- */
function viewClasses() {
  $('#main').innerHTML = `<section class="card"><div class="card-h"><h2>Classes &amp; rosters</h2><button class="btn sm pri" data-act="newClass">New class</button></div>
    ${D.classes.length ? `<table class="t"><tr><th>Class</th><th>Period</th>${isAdmin() ? '<th>Teacher</th>' : ''}<th>Students</th><th>Focus sites</th><th></th></tr>
    ${D.classes.map(c => `<tr><td><span class="chip ${pal(c.id)}" style="min-width:0">${esc(c.name)}</span></td><td>${esc(c.period) || '<span class="muted">—</span>'}</td>
      ${isAdmin() ? `<td>${esc(D.users.find(u => u.id === c.teacherId)?.name || '—')}</td>` : ''}<td>${c.studentIds.length}</td><td>${c.focusSites.length}</td>
      <td style="text-align:right"><button class="btn sm" data-act="editClass" data-id="${c.id}">Edit</button> <button class="btn sm" data-go="class" data-cls="${c.id}">Open</button></td></tr>`).join('')}</table>`
    : '<div class="empty"><b>No classes yet</b>Each class gets its own roster, focus sites and on/off switch.</div>'}</section>`;
}
function classForm(c) {
  const roster = c ? c.studentIds.map(student).filter(Boolean) : [];
  modal(`<div class="mh"><h3>${c ? 'Edit ' + esc(c.name) : 'New class'}</h3><button class="x" data-act="close">×</button></div>
  <form id="cf"><div class="mb">
    <div class="row2"><label class="field">Class name<input name="name" required value="${esc(c?.name)}" placeholder="e.g. Algebra 1"></label>
    <label class="field">Period or time<input name="period" value="${esc(c?.period)}" placeholder="e.g. Period 2"></label></div>
    ${isAdmin() ? `<label class="field">Teacher<select name="teacherId">${D.users.map(u => `<option value="${u.id}" ${(c ? c.teacherId : D.me.id) === u.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select></label>` : ''}
    <label class="field">Focus sites <small>— the only sites allowed while Class focus is on. One per line.</small><textarea name="focusSites" placeholder="docs.google.com">${esc((c?.focusSites || []).join('\n'))}</textarea></label>
    <label class="field">Always allow for this class <small>— unblocked for these students. Approved requests land here.</small><textarea name="allowSites">${esc((c?.allowSites || []).join('\n'))}</textarea></label>
    <label class="field">Add students <small>— school emails, separated by commas or new lines</small><textarea name="emails" placeholder="student@school.org"></textarea></label>
    ${roster.length ? `<div class="field">Roster (${roster.length})</div><div class="checks">${roster.map(s => `<label>${esc(s.name)} <button type="button" class="x" style="font-size:13px" data-act="rmRoster" data-id="${c.id}" data-sid="${s.id}" title="Remove from class">×</button></label>`).join('')}</div>` : ''}
  </div><div class="mf">${c ? `<button type="button" class="btn danger" data-act="delClass" data-id="${c.id}">Delete class</button>` : ''}<span class="sp"></span><button type="button" class="btn" data-act="close">Cancel</button><button class="btn pri">Save</button></div></form>`);
  $('#cf').onsubmit = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const body = { name: f.name, period: f.period, focusSites: linesOf(f.focusSites), allowSites: linesOf(f.allowSites), teacherId: f.teacherId };
    const saved = c ? await api('PUT', `/api/classes/${c.id}`, body) : await api('POST', '/api/classes', body);
    if (!c) await api('PUT', `/api/classes/${saved.id}`, body);
    if (f.emails.trim()) { const r = await api('POST', `/api/classes/${saved.id}/roster`, { emails: f.emails }); toast(`Added ${r.added} student${r.added === 1 ? '' : 's'}`); }
    else toast('Class saved');
    V.classId = saved.id; closeModal(); load();
  };
}

/* ---------- admin views ---------- */
function viewStudents() {
  $('#main').innerHTML = `<section class="card"><div class="card-h"><h2>Import students</h2></div>
    <p class="muted" style="margin-top:0">Paste CSV rows: <b>email, name, policy</b>. Policy is optional and matches a policy name. Existing students are updated.</p>
    <label class="field"><textarea id="csv" placeholder="email,name,policy"></textarea></label><button class="btn pri" data-act="importCsv">Import</button></section>
    <section class="card" style="margin-top:14px"><div class="card-h"><h2>Students (${D.students.length})</h2></div>
    ${D.students.length ? `<table class="t"><tr><th>Name</th><th>Email</th><th>Filter policy</th><th>Status</th><th></th></tr>${D.students.sort((a, b) => a.name.localeCompare(b.name)).map(s => {
      const l = LIVE.get(s.id) || {};
      return `<tr><td>${esc(s.name)}</td><td class="muted">${esc(s.email)}</td><td><select data-act="setPolicy" data-id="${s.id}">${D.policies.map(p => `<option value="${p.id}" ${p.id === s.policyId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
      <td><span class="dot ${l.online ? '' : 'off'}"></span> ${l.online ? 'Online' : 'Offline'}</td><td style="text-align:right"><button class="btn sm danger" data-act="delStudent" data-id="${s.id}">Delete</button></td></tr>`;
    }).join('')}</table>` : '<div class="empty"><b>No students yet</b>Import a CSV, add emails to a class roster, or let students enroll by signing in to a managed Chromebook.</div>'}</section>`;
}
function viewPolicies() {
  $('#main').innerHTML = `<div class="stack">${D.policies.map(p => `<section class="card" data-pol="${p.id}"><div class="card-h"><h2>${esc(p.name)}</h2><div class="acts">${p.id !== 'default' ? `<button class="btn sm danger" data-act="delPolicy" data-id="${p.id}">Delete</button>` : ''}<button class="btn sm pri" data-act="savePolicy" data-id="${p.id}">Save</button></div></div>
    <div class="row2"><label class="field">Policy name<input data-k="name" value="${esc(p.name)}"></label>
    <div class="field">Force SafeSearch <small>(Google, Bing, DuckDuckGo, and YouTube Restricted Mode)</small><div style="margin-top:8px"><button class="tog ${p.safeSearch ? 'on' : ''}" data-act="togSafe"></button></div></div></div>
    <div class="field">Categories <small>— click to block or allow. ${D.fixed.join(', ')} are always blocked.</small></div>
    <div class="cats">${D.categories.map(cat => { const fx = D.fixed.includes(cat), b = fx || p.blockedCats.includes(cat); return `<button class="cat ${b ? 'blocked' : ''} ${fx ? 'fixed' : ''}" data-act="togCat" data-cat="${cat}" ${fx ? 'disabled' : ''}>${cat}<small>${fx ? 'always blocked' : b ? 'blocked' : 'allowed'}</small></button>`; }).join('')}</div>
    <div class="row2"><label class="field">Block these sites <small>— one per line</small><textarea data-k="block">${esc(p.block.join('\n'))}</textarea></label>
    <label class="field">Always allow these sites<textarea data-k="allow">${esc(p.allow.join('\n'))}</textarea></label></div>
    <p class="muted" style="margin:0">${D.students.filter(s => s.policyId === p.id).length} students use this policy.</p></section>`).join('')}
    <button class="btn" data-act="newPolicy">Add a policy</button></div>`;
}
function viewStaff() {
  $('#main').innerHTML = `<section class="card"><div class="card-h"><h2>Staff</h2><button class="btn sm pri" data-act="newUser">Add staff member</button></div>
    <table class="t"><tr><th>Name</th><th>Email</th><th>Role</th><th>Classes</th><th></th></tr>${D.users.map(u => `<tr><td>${esc(u.name)}</td><td class="muted">${esc(u.email)}</td>
    <td><select data-act="setRole" data-id="${u.id}" ${u.id === D.me.id ? 'disabled' : ''}><option value="teacher" ${u.role === 'teacher' ? 'selected' : ''}>Teacher</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option></select></td>
    <td>${D.classes.filter(c => c.teacherId === u.id).length}</td><td style="text-align:right"><button class="btn sm" data-act="resetPw" data-id="${u.id}">Reset password</button> ${u.id !== D.me.id ? `<button class="btn sm danger" data-act="delUser" data-id="${u.id}">Remove</button>` : ''}</td></tr>`).join('')}</table></section>`;
}
function viewSetup() {
  const base = location.origin, ext = D.extensionPackaged;
  const managed = JSON.stringify({ serverUrl: { Value: base }, enrollCode: { Value: D.settings.enrollCode } }, null, 2);
  $('#main').innerHTML = `<div class="stack">
  <section class="card"><div class="card-h"><h2>School settings</h2><button class="btn sm pri" data-act="saveSettings">Save</button></div>
    <div class="row2"><label class="field">School name<input id="setName" value="${esc(D.settings.schoolName)}"></label>
    <label class="field">Keep browsing history for (days)<input id="setDays" type="number" min="1" max="365" value="${D.settings.retentionDays}"></label></div></section>
  <section class="card"><div class="card-h"><h2>Enrollment code</h2><button class="btn sm" data-act="regen">Make a new code</button></div>
    <div class="big">${esc(D.settings.enrollCode)}</div><p class="muted">Chromebooks use this code to join. A new code stops new enrollments with the old one; devices already enrolled keep working.</p></section>
  <section class="card"><div class="card-h"><h2>Install the extension on student Chromebooks</h2></div>
    <ol style="padding-left:18px;margin:0;line-height:1.9">
      <li>In the Google Admin console, go to <b>Devices → Chrome → Apps &amp; extensions → Users &amp; browsers</b>, and select the students’ organizational unit.</li>
      <li>Click <b>+</b> → <b>Add Chrome app or extension by ID</b>, choose <b>From a custom URL</b>, and enter:<div class="code" style="margin:6px 0">ID: ${ext ? esc(ext.id) : '(package the extension first; see the README)'}\nURL: ${esc(base)}/ext/update.xml</div></li>
      <li>Set the installation policy to <b>Force install</b>.</li>
      <li>In <b>Policy for extensions</b>, paste:<div class="code" style="margin:6px 0">${esc(managed)}</div></li>
      <li>Also force-install for students’ accounts only, and block <b>chrome://extensions</b> developer mode so it can’t be bypassed.</li>
    </ol></section>
  <section class="card"><div class="card-h"><h2>iPads</h2></div>
    <p style="margin-top:0">iPads can’t run Chrome extensions, so Hearth filters them through an encrypted DNS profile instead.</p>
    <ul style="padding-left:18px;margin:0;line-height:1.8">
      <li><b>Set up:</b> open a student (Classroom → click their name), choose <b>Set up an iPad</b>, and open the link on the iPad in Safari.</li>
      <li><b>Works on iPads:</b> the category filter, block and allow lists, SafeSearch and YouTube Restricted Mode, Class focus, the Hearth on/off switch, “Pause” (blocks all browsing except Apple services), and sites-visited history.</li>
      <li><b>Not possible through DNS:</b> screen pictures, tab lists, closing tabs and pushing sites. Use Apple’s free <b>Classroom</b> app for those. Its unmanaged nearby classes need no MDM.</li>
      <li><b>Can students remove it?</b> On a personal or unmanaged iPad, yes. Hearth then shows that iPad as offline. To make it non-removable, push the same profile with your MDM to supervised iPads.</li>
    </ul></section>
  <section class="card"><div class="card-h"><h2>Recent admin activity</h2></div>${D.audit.length ? D.audit.slice(0, 60).map(a => `<div class="rb"><span class="grow"><b style="font-weight:600">${esc(a.user)}</b> ${esc(a.action)} <span class="muted">${esc(a.detail || '')}</span></span><time>${new Date(a.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time></div>`).join('') : '<div class="empty" style="padding:16px">Nothing yet</div>'}</section></div>`;
}
function viewAccount() {
  $('#main').innerHTML = `<section class="card" style="max-width:480px"><div class="card-h"><h2>Change password</h2></div>
    <form id="pwf"><label class="field">Current password<input name="current" type="password" required autocomplete="current-password"></label>
    <label class="field">New password <small>(10+ characters)</small><input name="next" type="password" minlength="10" required autocomplete="new-password"></label>
    <button class="btn pri">Update password</button></form></section>`;
  $('#pwf').onsubmit = async e => { e.preventDefault(); await api('PUT', '/api/me/password', Object.fromEntries(new FormData(e.target))); e.target.reset(); toast('Password updated'); };
}

/* ---------- actions ---------- */
const ACT = {
  logout: async () => { await api('POST', '/api/logout'); location.href = '/login.html'; },
  close: closeModal,
  newClass: () => classForm(null),
  editClass: el => classForm(D.classes.find(c => c.id === el.dataset.id)),
  delClass: async el => { if (!confirm('Delete this class? Students stay in the system.')) return; await api('DELETE', `/api/classes/${el.dataset.id}`); closeModal(); toast('Class deleted'); load(); },
  rmRoster: async el => { await api('DELETE', `/api/classes/${el.dataset.id}/roster/${el.dataset.sid}`); el.closest('label').remove(); toast('Removed from class'); D = null; await load(); },
  offToggle: () => { const c = cls(); if (c.off) return ACT.offOn(); modal(`<div class="mh"><h3>Turn off Hearth for ${esc(c.name)}</h3><button class="x" data-act="close">×</button></div>
    <div class="mb"><p style="margin:0 0 12px;color:var(--ink2)">Filtering, Class focus and screen locks stop for every student on this roster. You can still view their screens, and the change is recorded in the admin log.</p>
    <div class="opts"><button data-act="offFor" data-min="30">For 30 minutes<small>Turns back on at ${fmtT(Date.now() + 30 * 60e3)}</small></button>
    <button data-act="offFor" data-min="60">For 1 hour<small>Turns back on at ${fmtT(Date.now() + 60 * 60e3)}</small></button>
    <button data-act="offFor" data-min="forever">Until I turn it back on<small>Stays off until you switch it on</small></button></div></div>`); },
  offFor: async el => { await api('POST', `/api/classes/${V.classId}/off`, { minutes: el.dataset.min === 'forever' ? 'forever' : +el.dataset.min }); closeModal(); toast('Hearth is off for this class'); load(); },
  offOn: async () => { await api('POST', `/api/classes/${V.classId}/off`, { minutes: 0 }); toast('Hearth is back on'); load(); },
  focus: async () => { const c = cls(); if (!c.focus && !c.focusSites.length) { toast('Add focus sites to this class first'); return classForm(c); } await api('POST', `/api/classes/${c.id}/focus`, { on: !c.focus }); toast(c.focus ? 'Class focus off' : 'Class focus on'); load(); },
  lockAll: () => { const c = cls(); if (allLocked(c)) return api('POST', `/api/classes/${c.id}/lock`, { locked: false }).then(() => toast('Screens unlocked'));
    modal(`<div class="mh"><h3>Lock ${esc(c.name)} screens</h3><button class="x" data-act="close">×</button></div><form id="lf"><div class="mb"><label class="field">Message on screen<input name="msg" value="Eyes up front, please" maxlength="140"></label></div>
    <div class="mf"><span class="sp"></span><button type="button" class="btn" data-act="close">Cancel</button><button class="btn pri">Lock ${c.studentIds.length} screens</button></div></form>`);
    $('#lf').onsubmit = async e => { e.preventDefault(); await api('POST', `/api/classes/${c.id}/lock`, { locked: true, msg: new FormData(e.target).get('msg') }); closeModal(); toast('Screens locked'); }; },
  lockOne: async el => { const l = LIVE.get(el.dataset.id) || {}; await api('POST', `/api/students/${el.dataset.id}/lock`, { locked: !l.locked, msg: 'Please see your teacher' }); toast(l.locked ? 'Unlocked' : 'Locked'); },
  closeActive: async el => { const t = (LIVE.get(el.dataset.id)?.tabs || []).find(t => t.active); if (t) { await api('POST', `/api/students/${el.dataset.id}/close-tab`, { tabId: t.id }); toast('Tab closed'); } },
  closeTab: async el => { await api('POST', `/api/students/${el.dataset.id}/close-tab`, { tabId: +el.dataset.tab }); toast('Tab closed'); },
  closeAll: async () => { if (!confirm('Close every open tab for this class?')) return; const r = await api('POST', `/api/classes/${V.classId}/close-all`); toast(`Closed tabs on ${r.sent} Chromebook${r.sent === 1 ? '' : 's'}`); },
  push: () => pushForm(null),
  pushOne: el => pushForm(el.dataset.id),
  reqOk: async el => { const r = D.requests.find(x => x.id === el.dataset.id); await api('POST', `/api/requests/${r.id}`, { action: 'approve', classId: V.classId }); D.requests = D.requests.filter(x => x.id !== r.id); toast(`${r.domain} allowed for ${cls().name}`); load(); },
  reqDeny: async el => { await api('POST', `/api/requests/${el.dataset.id}`, { action: 'deny' }); D.requests = D.requests.filter(x => x.id !== el.dataset.id); renderClassroomLive(); toast('Request denied'); },
  ipadLink: async el => {
    const r = await api('POST', `/api/students/${el.dataset.id}/ipad-link`);
    $('#ipadLink').innerHTML = `<div class="see" style="margin-top:0"><b style="color:var(--ink)">On the iPad, open this link in Safari:</b><div class="code" style="margin:6px 0;font-size:14px">${esc(r.url)}</div>
      It walks the student through installing the web filter profile. The link works for 48 hours.<br><button class="btn sm" style="margin-top:6px" data-act="copy" data-text="${esc(r.url)}">Copy link</button></div>`;
  },
  copy: async el => { await navigator.clipboard.writeText(el.dataset.text).catch(() => {}); toast('Copied'); },
  rmDevice: async el => { if (!confirm('Remove this device? It stops being filtered and monitored until it’s set up again.')) return; await api('DELETE', `/api/devices/${el.dataset.id}`); toast('Device removed'); await load(); if (openStudent) renderStudentModal(); },
  importCsv: async () => { const r = await api('POST', '/api/students/import', { csv: $('#csv').value }); toast(`Imported ${r.added}${r.skipped ? `, skipped ${r.skipped}` : ''}`); load(); },
  delStudent: async el => { if (!confirm('Delete this student and their browsing history?')) return; await api('DELETE', `/api/students/${el.dataset.id}`); toast('Student deleted'); load(); },
  togCat: el => { el.classList.toggle('blocked'); el.querySelector('small').textContent = el.classList.contains('blocked') ? 'blocked' : 'allowed'; },
  togSafe: el => el.classList.toggle('on'),
  savePolicy: async el => {
    const card = el.closest('[data-pol]');
    const body = { name: card.querySelector('[data-k=name]').value, safeSearch: card.querySelector('[data-act=togSafe]').classList.contains('on'),
      blockedCats: [...card.querySelectorAll('.cat.blocked')].map(b => b.dataset.cat), block: linesOf(card.querySelector('[data-k=block]').value), allow: linesOf(card.querySelector('[data-k=allow]').value) };
    await api('PUT', `/api/policies/${el.dataset.id}`, body); toast('Policy saved'); load();
  },
  newPolicy: async () => { await api('POST', '/api/policies', { name: 'New policy' }); load(); },
  delPolicy: async el => { if (!confirm('Delete this policy? Its students move to Default.')) return; await api('DELETE', `/api/policies/${el.dataset.id}`); load(); },
  newUser: () => { modal(`<div class="mh"><h3>Add staff member</h3><button class="x" data-act="close">×</button></div><form id="uf"><div class="mb">
    <div class="row2"><label class="field">Name<input name="name" required></label><label class="field">Email<input name="email" type="email" required></label></div>
    <div class="row2"><label class="field">Role<select name="role"><option value="teacher">Teacher</option><option value="admin">Admin</option></select></label>
    <label class="field">Temporary password <small>(10+ characters)</small><input name="password" minlength="10" required></label></div>
    <p class="muted" style="margin:0">Share the temporary password privately. They can change it under My account.</p></div>
    <div class="mf"><span class="sp"></span><button type="button" class="btn" data-act="close">Cancel</button><button class="btn pri">Add</button></div></form>`);
    $('#uf').onsubmit = async e => { e.preventDefault(); await api('POST', '/api/users', Object.fromEntries(new FormData(e.target))); closeModal(); toast('Staff member added'); load(); }; },
  resetPw: async el => { const pw = prompt('New temporary password (10+ characters):'); if (!pw) return; await api('PUT', `/api/users/${el.dataset.id}`, { password: pw }); toast('Password reset'); },
  delUser: async el => { if (!confirm('Remove this staff member? Their classes move to you.')) return; await api('DELETE', `/api/users/${el.dataset.id}`); load(); },
  saveSettings: async () => { await api('PUT', '/api/settings', { schoolName: $('#setName').value, retentionDays: +$('#setDays').value }); toast('Settings saved'); load(); },
  regen: async () => { if (!confirm('Make a new enrollment code? Update the extension policy in Google Admin afterward.')) return; await api('PUT', '/api/settings', { regenerateCode: true }); load(); }
};
function pushForm(one) {
  const c = cls();
  const ids = one ? [one] : c.studentIds;
  modal(`<div class="mh"><h3>Push a website</h3><button class="x" data-act="close">×</button></div><form id="pf"><div class="mb">
    <label class="field">Web address<input name="url" required placeholder="docs.google.com/..."></label>
    ${one ? '' : `<div class="field" style="margin-bottom:6px">Send to</div><div class="checks">${ids.map(id => { const s = student(id); const l = LIVE.get(id) || {}; return s ? `<label><input type="checkbox" value="${id}" ${l.online ? 'checked' : 'disabled'}>${esc(s.name)}</label>` : ''; }).join('')}</div>`}</div>
    <div class="mf"><span class="muted" style="font-size:11px">Opens as a new tab on online Chromebooks. iPads can’t receive pushed sites.</span><span class="sp"></span><button type="button" class="btn" data-act="close">Cancel</button><button class="btn pri">Send</button></div></form>`);
  $('#pf').onsubmit = async e => {
    e.preventDefault();
    const url = new FormData(e.target).get('url');
    const r = one ? await api('POST', `/api/students/${one}/push`, { url }) : await api('POST', `/api/classes/${c.id}/push`, { url, studentIds: [...document.querySelectorAll('#pf .checks input:checked')].map(i => i.value) });
    closeModal(); toast(`Sent to ${r.sent} Chromebook${r.sent === 1 ? '' : 's'}`);
  };
}

document.addEventListener('click', e => {
  if (e.target.id === 'scrim') return closeModal();
  const g = e.target.closest('[data-go]');
  if (g) { e.preventDefault(); return go(g.dataset.go, g.dataset.cls); }
  const a = e.target.closest('[data-act]');
  if (a && a.tagName !== 'SELECT') { e.preventDefault(); e.stopPropagation(); return ACT[a.dataset.act]?.(a); }
  const c = e.target.closest('[data-cls]');
  if (c) return go('class', c.dataset.cls);
  const s = e.target.closest('[data-stu]');
  if (s) return openStudentModal(s.dataset.stu);
});
document.addEventListener('change', async e => {
  const a = e.target.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'setPolicy') { await api('PUT', `/api/students/${a.dataset.id}`, { policyId: a.value }); toast('Policy changed'); }
  if (a.dataset.act === 'setRole') { await api('PUT', `/api/users/${a.dataset.id}`, { role: a.value }); toast('Role changed'); load(); }
});
document.addEventListener('mouseover', e => {
  const b = e.target.closest('[data-tip]'), tip = $('#tip');
  if (!b) { tip.style.display = 'none'; return; }
  const [n, line, what] = b.dataset.tip.split('|');
  tip.innerHTML = `<b>${n}</b>${line}<br><span class="muted">${what}</span>`;
  const r = b.getBoundingClientRect();
  tip.style.display = 'block'; tip.style.left = Math.min(innerWidth - 270, r.left) + 'px'; tip.style.top = (r.top - tip.offsetHeight - 8) + 'px';
});
document.addEventListener('keydown', e => {
  if (e.target.matches('input,textarea,select')) return;
  if (e.key === 'Escape') return closeModal();
  if (V.view !== 'class' || !cls() || $('#scrim').classList.contains('open')) return;
  const k = e.key.toLowerCase();
  if (k === 'p') ACT.push(); else if (k === 'o') ACT.offToggle(); else if (k === 'f' && !cls().off) ACT.focus(); else if (k === 'l' && !cls().off) ACT.lockAll();
});
setInterval(() => { if (V.view === 'class' && !$('#scrim').classList.contains('open')) renderClassroomLive(); }, 60e3);

load().then(connect);
