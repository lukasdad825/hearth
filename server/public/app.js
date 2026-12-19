'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LOCK = '<svg viewBox="0 0 16 16"><rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';
const CAT_COLOR = { Education: 'var(--mint-bar)', Productivity: 'var(--sky-bar)', Search: 'var(--sky-bar)', News: 'var(--sky-bar)', Uncategorized: '#e9ecf1' };
const WIDGETS = {
  stats: 'Class at a glance', screens: 'Live screens', passes: 'Hall passes', requests: 'Unblock requests',
  blocks: 'Recent blocks', topsites: 'Top sites today', timeline: 'Today’s browsing'
};
const DEFAULT_PREFS = { order: ['stats', 'screens', 'passes', 'requests', 'blocks', 'topsites', 'timeline'], hidden: [], wide: { stats: true, screens: true, timeline: true }, tile: 'm', sort: 'online', showOffline: true };

let D = null, V = { view: 'class', classId: null, studentId: null };
const LIVE = new Map();
let EVENTS = [], ws = null, openStudent = null, HIST = [], REPORT = null;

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
const fmtDT = ms => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ago = ms => { if (!ms) return 'never'; const m = Math.round((Date.now() - ms) / 60e3); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : fmtT(ms); };
const mmss = ms => { const s = Math.max(0, Math.round(Math.abs(ms) / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u || ''; } };
const isAdmin = () => D.me.role === 'admin';
const student = id => D.students.find(s => s.id === id);
const sname = id => esc(student(id)?.name || 'Unknown');
const cls = () => D.classes.find(c => c.id === V.classId);
const pal = id => 'c' + (Math.abs([...String(id)].reduce((a, c) => a * 31 + c.charCodeAt(0) | 0, 7)) % 6);
const initials = n => esc((n || '?').trim()[0]?.toUpperCase() || '?');
const linesOf = s => String(s || '').split(/[\s,]+/).map(x => x.trim()).filter(Boolean);
const av = id => `<span class="mini-av ${pal(id)}">${initials(student(id)?.name)}</span>`;
const prefs = () => ({ ...DEFAULT_PREFS, ...(D.prefs || {}), wide: { ...DEFAULT_PREFS.wide, ...(D.prefs?.wide || {}) } });
const ipadOn = id => !!LIVE.get(id)?.ipad?.online;
const anyOn = id => !!LIVE.get(id)?.online || ipadOn(id);
const hasIpad = id => (student(id)?.devices || []).some(d => d.kind === 'ipad');
const isOffFor = id => !!LIVE.get(id)?.hearthOff;
const allLocked = c => c.studentIds.length && c.studentIds.every(id => LIVE.get(id)?.locked);
const openPasses = () => (D.passes || []).filter(p => p.status === 'active' || p.status === 'pending');
const passLeft = p => p.startedAt + p.minutes * 60e3 - Date.now();

async function load() {
  D = await api('GET', '/api/bootstrap');
  D.live.forEach(l => LIVE.set(l.studentId, { ...l, thumb: LIVE.get(l.studentId)?.thumb || null }));
  if (!D.classes.some(c => c.id === V.classId)) V.classId = (prefs().defaultClass && D.classes.some(c => c.id === prefs().defaultClass) ? prefs().defaultClass : D.classes[0]?.id) || null;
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
    if (m.type === 'live') { const prev = LIVE.get(m.studentId); LIVE.set(m.studentId, { ...m, thumb: m.online && !m.hearthOff ? prev?.thumb || null : null }); refreshSoon(); }
    else if (m.type === 'thumb') { const l = LIVE.get(m.studentId); if (l && l.online && !l.hearthOff) { l.thumb = m.data; refreshSoon(); } }
    else if (m.type === 'event') { if (cls()?.studentIds.includes(m.studentId)) { EVENTS.push(m); refreshSoon(); } }
    else if (m.type === 'request') { D.requests.push(m.request); refreshSoon(); toast('New unblock request'); }
    else if (m.type === 'requestDone') { D.requests = D.requests.filter(r => r.id !== m.id); refreshSoon(); }
    else if (m.type === 'pass') {
      const i = D.passes.findIndex(p => p.id === m.pass.id);
      if (i >= 0) D.passes[i] = m.pass; else D.passes.push(m.pass);
      if (m.pass.status === 'pending' && i < 0) toast(`${student(m.pass.studentId)?.name || 'A student'} asked for a hall pass`);
      refreshSoon();
    }
    else if (m.type === 'refresh') load();
  };
}
function watch() { if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'watch', classId: (V.view === 'class' || V.view === 'student') && !document.hidden ? (V.view === 'student' ? (D.classes.find(c => c.studentIds.includes(V.studentId))?.id || null) : V.classId) : null })); }
document.addEventListener('visibilitychange', watch);
let rt = null;
function refreshSoon() {
  if (rt) return;
  rt = setTimeout(() => {
    rt = null;
    if (openStudent) renderStudentModal();
    if ($('#scrim').classList.contains('open') && !openStudent && !$('#bigview')) return;
    if (V.view === 'class') renderWidgets();
    else if (V.view === 'student') renderStudentPageLive();
    else if (V.view === 'passes') viewPasses();
    if ($('#bigview')) renderBigView();
  }, 350);
}
async function loadEvents() {
  if (!V.classId) { EVENTS = []; return; }
  EVENTS = await api('GET', `/api/classes/${V.classId}/activity?since=${new Date().setHours(0, 0, 0, 0)}`);
  renderWidgets();
}

/* ---------- shell ---------- */
function go(view, id) {
  if (view === 'class' && id) V.classId = id;
  if (view === 'student') V.studentId = id;
  if (V.view !== view) V.expanded = null;
  V.view = view; closeModal(); render(); watch();
  if (view === 'class') loadEvents();
  window.scrollTo(0, 0);
}
function render() {
  renderSide(); renderTop();
  const m = $('#main'); m.className = 'main single';
  ({ class: viewClass, classes: viewClasses, students: viewStudents, policies: viewPolicies, staff: viewStaff, setup: viewSetup, account: viewAccount,
    passes: viewPasses, reports: viewReports, student: viewStudentPage }[V.view] || viewClass)();
}
function renderSide() {
  const c = cls();
  const nav = [['class', 'Classroom'], ['passes', 'Hall passes'], ['reports', 'Reports'], ['classes', 'Classes & rosters'],
    ...(isAdmin() ? [['students', 'Students'], ['policies', 'Filter policies'], ['staff', 'Staff'], ['setup', 'Setup & devices']] : []), ['account', 'My account']];
  const pend = openPasses().filter(p => p.status === 'pending').length;
  $('#side').innerHTML = `
    <div class="who"><div class="av">${initials(D.me.name)}</div><h3>${esc(D.me.name)}</h3><p>${D.me.role === 'admin' ? 'Administrator' : 'Teacher'}</p></div>
    <ul class="navl">${nav.map(([k, l]) => `<li><a href="#" data-go="${k}" class="${V.view === k ? 'cur' : ''}">${l}${k === 'passes' && pend ? ` <span class="tag c-rose" style="font-size:10px;padding:0 6px;border-radius:8px">${pend}</span>` : ''}</a></li>`).join('')}<li><a href="#" data-act="logout">Sign out</a></li></ul>
    <div class="sec"><h4>Classes</h4><div class="chips">${D.classes.map(x => `<button class="chip ${pal(x.id)} ${x.id === V.classId && V.view === 'class' ? 'sel' : ''}" data-cls="${x.id}">${esc(x.name)}</button>`).join('') || '<span class="muted" style="font-size:11.5px">No classes yet</span>'}</div></div>
    ${c && V.view === 'class' ? `<div class="sec"><h4>Students${c.period ? ' · ' + esc(c.period) : ''}</h4><ul class="devlist">${c.studentIds.map(id => { const s = student(id); if (!s) return ''; const l = LIVE.get(id) || {};
      return `<li data-stu="${id}"><span class="dot ${l.locked ? 'lock' : anyOn(id) ? '' : 'off'}"></span>${esc(s.name)}<small>${l.online ? 'Online' : ipadOn(id) ? 'iPad' : 'Offline'}</small></li>`; }).join('') || '<li class="muted">No students yet</li>'}</ul></div>` : ''}
    <div class="notice"><b>Visible monitoring</b>Students see a “Managed by Hearth” badge. Teachers can view screens whenever Hearth is on.</div>`;
}
function renderTop() {
  const c = cls(), el = $('#topActs');
  $('#app').classList.toggle('paused', !!(c?.off && V.view === 'class'));
  if (V.view !== 'class' || !c) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <button class="btn" data-act="customize" title="Customize this page">Customize</button>
    <button class="btn" data-act="offToggle" title="Shortcut: O"><span class="tog ${c.off ? '' : 'on'}"></span> ${c.off ? 'Hearth off' : 'Hearth on'}</button>
    <button class="btn ${c.focus ? 'on' : ''}" data-act="focus" ${c.off ? 'disabled' : ''} title="Shortcut: F">${c.focus ? 'Class focus on' : 'Class focus'}</button>
    <button class="btn" data-act="lockAll" ${c.off ? 'disabled' : ''} title="Shortcut: L">${allLocked(c) ? 'Unlock all' : 'Lock all'}</button>
    <button class="btn pri" data-act="push" ${c.off ? 'disabled' : ''} title="Shortcut: P">Push URL</button>`;
}

/* ---------- classroom home (customizable widgets) ---------- */
function viewClass() {
  const c = cls(), m = $('#main');
  if (!c) { m.innerHTML = `<section class="card"><div class="empty"><b>No classes yet</b>Create a class, then add students by their school email.<br><button class="btn pri" data-act="newClass">Create a class</button></div></section>`; return; }
  const P = prefs();
  m.className = 'main';
  const order = [...P.order, ...Object.keys(WIDGETS).filter(k => !P.order.includes(k))].filter(k => WIDGETS[k] && !P.hidden.includes(k));
  const actions = {
    screens: `<button class="btn sm" data-act="bigView" ${c.off ? 'disabled' : ''}>Big view</button><button class="btn sm" data-act="tile" data-size="${P.tile === 's' ? 'm' : P.tile === 'm' ? 'l' : 's'}" title="Tile size">Size: ${{ s: 'S', m: 'M', l: 'L' }[P.tile]}</button><button class="btn sm" data-act="closeAll" ${c.studentIds.length && !c.off ? '' : 'disabled'}>Close all tabs</button>`,
    passes: `<button class="btn sm pri" data-act="issuePass">Issue pass</button>`,
    timeline: `<button class="btn sm" data-go="reports">Reports</button>`
  };
  m.innerHTML = (c.off ? `<div class="offbar full"><b>Hearth is off for ${esc(c.name)}.</b> Nothing is blocked, and screens and browsing aren’t visible ${c.offUntil === 'forever' ? 'until you turn it back on' : 'until ' + fmtT(c.offUntil)}.<span class="sp"></span><button class="btn sm pri" data-act="offOn">Turn Hearth back on</button></div>` : '')
    + order.map(k => `<section class="card ${P.wide[k] ? 'full' : ''}"><div class="card-h"><h2>${WIDGETS[k]}${k === 'screens' || k === 'timeline' ? ' · ' + esc(c.name) : ''}</h2><div class="acts">${actions[k] || ''}</div></div><div id="w-${k}"></div></section>`).join('')
    + (order.length ? '' : `<section class="card full"><div class="empty"><b>Every card is hidden</b><button class="btn" data-act="customize">Customize</button></div></section>`);
  renderWidgets();
}
function renderWidgets() {
  const c = cls(); if (!c || V.view !== 'class') return;
  renderSide();
  const fill = (k, fn) => { const el = $('#w-' + k); if (el) el.innerHTML = fn(c); };
  fill('stats', wStats); fill('screens', wScreens); fill('passes', wPasses); fill('requests', wRequests);
  fill('blocks', wBlocks); fill('topsites', wTopSites);
  const tl = $('#w-timeline'); if (tl) renderTimeline(c, tl);
}
function thumbHTML(id) {
  const l = LIVE.get(id) || {};
  if (l.hearthOff) return `<div class="ph"><b>Hearth is off</b>Screen isn’t visible</div>`;
  const active = (l.tabs || []).find(t => t.active);
  let h;
  if (!l.online && l.ipad?.online) {
    h = `<div class="ph" style="justify-content:flex-start;align-items:stretch;text-align:left;padding:8px 10px"><b style="margin-bottom:2px">iPad · recent sites</b>${(l.ipad.recent || []).slice(0, 5).map(r => `<span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;${r.blocked ? 'color:var(--rose-ink)' : ''}">${r.blocked ? '⛔ ' : ''}${esc(r.domain)}</span>`).join('') || '<span>No sites yet</span>'}</div>`;
    return h + (l.locked ? `<div class="ph lck">${LOCK}<b>Internet paused</b></div>` : '');
  }
  if (!l.online) h = `<div class="ph"><b>Offline</b>Last seen ${ago(Math.max(l.lastSeen || 0, l.ipad?.lastSeen || 0))}</div>`;
  else if (active?.blocked) h = `<div class="ph blk"><b>Blocked page</b>${esc(host(active.blocked))}</div>`;
  else if (l.thumb) h = `<img src="${l.thumb}" alt="">`;
  else if (active) h = `<div class="ph"><b>${esc(active.title || host(active.url))}</b>${esc(host(active.url))}<span style="font-size:9.5px">Picture appears in a few seconds</span></div>`;
  else h = `<div class="ph"><b>No tabs open</b></div>`;
  if (l.locked && l.online) h += `<div class="ph lck">${LOCK}<b>Screen locked</b></div>`;
  return h;
}
function sortedRoster(c) {
  const P = prefs();
  let ids = c.studentIds.filter(id => student(id));
  if (!P.showOffline) ids = ids.filter(anyOn);
  const nm = id => student(id)?.name || '';
  const lastAct = id => Math.max(0, ...EVENTS.filter(e => e.studentId === id).map(e => e.ts));
  return ids.sort(P.sort === 'name' ? (a, b) => nm(a).localeCompare(nm(b)) : P.sort === 'activity' ? (a, b) => lastAct(b) - lastAct(a) : (a, b) => (+anyOn(b) - +anyOn(a)) || nm(a).localeCompare(nm(b)));
}
function wStats(c) {
  const on = c.studentIds.filter(anyOn).length, out = openPasses().filter(p => p.status === 'active' && c.studentIds.includes(p.studentId)).length;
  const tile = (n, l, col) => `<div style="flex:1;min-width:110px;border:1px solid var(--line);border-radius:3px;padding:10px 12px"><div style="font-size:22px;font-weight:700;color:${col || 'var(--ink)'}">${n}</div><div class="muted" style="font-size:11.5px">${l}</div></div>`;
  return `<div style="display:flex;gap:10px;flex-wrap:wrap">${tile(`${on}<span class="muted" style="font-size:13px;font-weight:400"> / ${c.studentIds.length}</span>`, 'Online now', 'var(--mint-ink)')}
    ${tile(out, 'Out on a hall pass', out ? 'var(--peach-ink)' : '')}${tile(EVENTS.filter(e => e.blocked).length, 'Blocked attempts today', 'var(--rose-ink)')}
    ${tile(new Set(EVENTS.filter(e => !e.blocked).map(e => e.domain)).size, 'Different sites today')}${tile(c.studentIds.filter(id => LIVE.get(id)?.locked).length, 'Locked or paused')}
    ${tile(c.off ? 'Off' : c.focus ? 'Focus' : 'On', 'Hearth status', c.off ? 'var(--mute)' : 'var(--blue-ink)')}</div>`;
}
function wScreens(c) {
  if (!c.studentIds.length) return `<div class="empty"><b>This roster is empty</b>Add students by their school email address.<br><button class="btn pri" data-act="editClass" data-id="${c.id}">Add students</button></div>`;
  const ids = sortedRoster(c);
  if (!ids.length) return '<div class="empty">No students online. Turn on “Show offline students” under Customize.</div>';
  return `<div class="screens t-${prefs().tile}">${ids.map(id => {
    const s = student(id), l = LIVE.get(id) || {}, active = (l.tabs || []).find(t => t.active), ipOnly = !l.online && ipadOn(id);
    const pass = openPasses().find(p => p.studentId === id && p.status === 'active');
    return `<div class="scr" data-stu="${id}">
      <div class="scr-h">${av(id)}<div><b>${esc(s.name)}</b><small><span class="dot ${l.locked ? 'lock' : anyOn(id) ? '' : 'off'}"></span>${l.locked ? (l.online ? 'Locked' : 'Paused') : l.online ? 'Online' : ipOnly ? 'Online · iPad' : 'Offline'}${pass ? ` · <span style="color:var(--peach-ink)">${esc(pass.dest)}</span>` : ''}</small></div></div>
      <div class="thumb">${thumbHTML(id)}</div>
      <div class="url">${!l.hearthOff && l.online && active ? esc(host(active.url)) + ' · ' + l.tabs.length + ' tab' + (l.tabs.length === 1 ? '' : 's') : '&nbsp;'}</div>
      <div class="acts"><button class="btn" data-act="lockOne" data-id="${id}" ${c.off ? 'disabled' : ''}>${l.locked ? (ipOnly ? 'Resume' : 'Unlock') : (ipOnly ? 'Pause' : 'Lock')}</button>
      <button class="btn" data-act="closeActive" data-id="${id}" ${l.online && active && !c.off ? '' : 'disabled'}>Close tab</button></div></div>`;
  }).join('')}</div>`;
}
function passRow(p, compact) {
  const left = p.status === 'active' ? passLeft(p) : 0, over = p.status === 'active' && left < 0;
  return `<div class="rb">${av(p.studentId)}<span class="grow"><b style="font-weight:600;color:var(--ink);cursor:pointer" data-stu="${p.studentId}">${sname(p.studentId)}</b> · ${esc(p.dest)}
    ${p.status === 'pending' ? `<br><span class="muted">${esc(p.note || 'Asking')} · ${fmtT(p.requestedAt)}</span>` : `<br><span class="muted">Out since ${fmtT(p.startedAt)} · ${p.minutes} min${p.by ? ' · ' + esc(p.by) : ''}</span>`}</span>
    ${p.status === 'active' ? `<span class="tag ${over ? 'c-rose' : 'c-mint'}" style="font-variant-numeric:tabular-nums;font-size:11.5px">${over ? '+' : ''}${mmss(left)}${over ? ' over' : ''}</span>
      ${compact ? '' : `<button class="btn sm" data-act="passDo" data-do="extend" data-id="${p.id}" title="Add 5 minutes">+5</button>`}<button class="btn sm pri" data-act="passDo" data-do="end" data-id="${p.id}">End</button>`
    : `<button class="btn sm" data-act="passDo" data-do="deny" data-id="${p.id}">Deny</button><button class="btn sm pri" data-act="passDo" data-do="approve" data-id="${p.id}">Approve</button>`}</div>`;
}
function wPasses(c) {
  const ps = openPasses().filter(p => c.studentIds.includes(p.studentId)).sort((a, b) => (a.status === 'pending' ? -1 : 1) - (b.status === 'pending' ? -1 : 1));
  const done = (D.passes || []).filter(p => c.studentIds.includes(p.studentId) && (p.status === 'ended' || p.status === 'denied')).length;
  return (ps.length ? ps.map(p => passRow(p)).join('') : '<div class="empty" style="padding:16px">No one is out right now</div>')
    + `<div class="muted" style="font-size:11px;margin-top:8px">${done} finished today · Up to ${D.passSettings.maxOutPerClass} out at once · ${D.passSettings.requireApproval ? 'Requests need approval' : 'Passes start automatically'}</div>`;
}
function wRequests(c) {
  const reqs = D.requests.filter(r => c.studentIds.includes(r.studentId));
  return reqs.length ? reqs.map(r => `<div class="rb">${av(r.studentId)}<span class="grow"><b style="font-weight:600;color:var(--ink)">${sname(r.studentId)}</b> wants ${esc(r.domain)}${r.reason ? `<br><span class="muted">“${esc(r.reason)}”</span>` : ''}</span>
    <button class="btn sm" data-act="reqDeny" data-id="${r.id}">Deny</button><button class="btn sm pri" data-act="reqOk" data-id="${r.id}">Allow</button></div>`).join('') : '<div class="empty" style="padding:16px">No requests right now</div>';
}
function wBlocks() {
  const blocks = EVENTS.filter(e => e.blocked).slice(-8).reverse();
  return blocks.length ? blocks.map(e => `<div class="rb">${av(e.studentId)}<span class="grow"><b style="font-weight:600;color:var(--ink)">${sname(e.studentId)}</b> tried ${esc(e.domain)}</span><span class="tag c-rose">${esc(e.blocked)}</span><time>${fmtT(e.ts)}</time></div>`).join('') : '<div class="empty" style="padding:16px">Nothing blocked today</div>';
}
function wTopSites() {
  const m = new Map();
  EVENTS.filter(e => !e.blocked).forEach(e => { const x = m.get(e.domain) || { domain: e.domain, cat: e.category, n: 0, s: new Set() }; x.n++; x.s.add(e.studentId); m.set(e.domain, x); });
  const top = [...m.values()].sort((a, b) => b.n - a.n).slice(0, 8), max = top[0]?.n || 1;
  return top.length ? top.map(x => `<div class="rb"><span class="grow">${esc(x.domain)} <span class="muted">· ${esc(x.cat)} · ${x.s.size} student${x.s.size === 1 ? '' : 's'}</span>
    <div style="height:5px;border-radius:3px;margin-top:4px;width:${Math.max(4, x.n / max * 100)}%;background:${CAT_COLOR[x.cat] || 'var(--peach-bar)'}"></div></span><time>${x.n}</time></div>`).join('') : '<div class="empty" style="padding:16px">No browsing yet today</div>';
}
function renderTimeline(c, el) {
  if (!c.studentIds.length) { el.innerHTML = '<div class="empty">No students on this roster yet</div>'; return; }
  const day0 = new Date().setHours(0, 0, 0, 0), nowM = (Date.now() - day0) / 60e3, mins = EVENTS.map(e => (e.ts - day0) / 60e3);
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
      h += `<div class="bar ${esc(e.category)}" style="left:${pct(a)};width:max(3px,${((Math.max(b - a, .5)) / SPAN * 100).toFixed(3)}%)" data-tip="${esc(s.name)}|${esc(e.category)} · ${fmtT(e.ts)}${e.device === 'ipad' ? ' · iPad' : ''}|${esc(e.title || e.domain)}"></div>`;
    });
    (D.passes || []).filter(p => p.studentId === id && p.startedAt).forEach(p => {
      const a = (p.startedAt - day0) / 60e3, b = ((p.endedAt || Date.now()) - day0) / 60e3;
      if (a >= h0 * 60) h += `<div class="bar" style="top:27px;height:4px;background:var(--peach-ink);left:${pct(a)};width:max(3px,${((b - a) / SPAN * 100).toFixed(3)}%)" data-tip="${esc(s.name)}|Hall pass · ${esc(p.dest)}|${fmtT(p.startedAt)}${p.endedAt ? '–' + fmtT(p.endedAt) : ' (out now)'}"></div>`;
    });
    h += '</div>';
  }
  if (nowM / 60 >= h0 && nowM / 60 <= h1) h += `<div class="now" style="left:calc(110px + (100% - 110px) * ${(nowM - h0 * 60) / SPAN})"></div>`;
  el.innerHTML = h + `</div><div class="legend"><span><i style="background:var(--mint-bar)"></i>Learning</span><span><i style="background:var(--sky-bar)"></i>Search &amp; tools</span><span><i style="background:var(--peach-bar)"></i>Entertainment</span><span><i style="background:#e9ecf1"></i>Other</span><span><i style="background:var(--hot)"></i>Blocked attempt</span><span><i style="background:var(--peach-ink);height:3px"></i>Hall pass</span></div>`;
}

/* big view: every screen, large */
function renderBigView() {
  const c = cls(), el = $('#bigview'); if (!c || !el) return;
  el.innerHTML = sortedRoster(c).filter(id => LIVE.get(id)?.online || ipadOn(id)).map(id => `<div class="scr" data-stu="${id}" style="padding:8px"><div class="scr-h">${av(id)}<div><b>${sname(id)}</b><small>${esc(host((LIVE.get(id)?.tabs || []).find(t => t.active)?.url || ''))}</small></div></div><div class="thumb">${thumbHTML(id)}</div></div>`).join('') || '<div class="empty" style="grid-column:1/-1">No students online</div>';
}

/* customize */
function customizeForm() {
  const P = prefs();
  const order = [...P.order, ...Object.keys(WIDGETS).filter(k => !P.order.includes(k))].filter(k => WIDGETS[k]);
  modal(`<div class="mh"><h3>Customize your classroom page</h3><button class="x" data-act="close">×</button></div><div class="mb">
    <div class="field">Cards <small>— show or hide, make full width, and reorder</small></div>
    <div id="cz">${order.map((k, i) => `<div class="rb" data-k="${k}"><label style="display:flex;gap:8px;align-items:center;flex:1"><input type="checkbox" class="cz-show" ${P.hidden.includes(k) ? '' : 'checked'}> ${WIDGETS[k]}</label>
      <label class="muted" style="display:flex;gap:5px;align-items:center;font-size:11.5px"><input type="checkbox" class="cz-wide" ${P.wide[k] ? 'checked' : ''}> Full width</label>
      <button class="btn sm" data-act="czMove" data-dir="-1" ${i === 0 ? 'disabled' : ''}>↑</button><button class="btn sm" data-act="czMove" data-dir="1" ${i === order.length - 1 ? 'disabled' : ''}>↓</button></div>`).join('')}</div>
    <div class="row2" style="margin-top:14px"><label class="field">Screen tile size<select id="czTile"><option value="s">Small</option><option value="m">Medium</option><option value="l">Large</option></select></label>
    <label class="field">Sort students by<select id="czSort"><option value="online">Online first</option><option value="name">Name</option><option value="activity">Most recent activity</option></select></label></div>
    <div class="row2"><label class="field">Open this class when I sign in<select id="czDef"><option value="">First class</option>${D.classes.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
    <label class="field" style="display:flex;gap:8px;align-items:center;margin-top:18px"><input type="checkbox" id="czOff" ${P.showOffline ? 'checked' : ''}> Show offline students</label></div></div>
    <div class="mf"><button class="btn" data-act="czReset">Reset to default</button><span class="sp"></span><button class="btn" data-act="close">Cancel</button><button class="btn pri" data-act="czSave">Save</button></div>`);
  $('#czTile').value = P.tile; $('#czSort').value = P.sort; $('#czDef').value = P.defaultClass || '';
}
async function savePrefs(p) { D.prefs = p; await api('PUT', '/api/me/prefs', { prefs: p }); }

/* ---------- student modal and full page ---------- */
function openStudentModal(id) { openStudent = id; $('#scrim').classList.add('open'); renderStudentModal(); }
function liveBlock(id, big) {
  const l = LIVE.get(id) || {}, c = D.classes.find(x => x.studentIds.includes(id));
  return `<div class="thumb" style="aspect-ratio:16/${big ? 9 : 9}">${thumbHTML(id)}</div>
    <div class="tabs">${l.hearthOff ? '<div class="muted">Hearth is off for this student’s class, so tabs and browsing aren’t visible.</div>' : !l.online ? `<div class="muted">${ipadOn(id) ? 'Using an iPad. iPads report sites visited, not tabs. Use Apple Classroom to view an iPad’s screen.' : 'Offline'}</div>` : (l.tabs || []).map(t => `<div><span class="t">${t.blocked ? '⛔ ' : ''}${esc(t.title || t.url)} <span class="muted">${esc(host(t.blocked || t.url))}</span></span>${t.active ? '<span class="act">active</span>' : ''}${t.url && !t.blocked && /^https?:/.test(t.url) ? `<a class="btn sm" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer" title="Open this page yourself">Open</a>` : ''}<button class="x" style="font-size:15px" data-act="closeTab" data-id="${id}" data-tab="${t.id}" title="Close tab">×</button></div>`).join('') || '<div class="muted">No tabs open</div>'}</div>`;
}
function studentActions(id) {
  const l = LIVE.get(id) || {}, off = isOffFor(id), pass = openPasses().find(p => p.studentId === id);
  return `<button class="btn" data-act="lockOne" data-id="${id}" ${off ? 'disabled' : ''}>${l.locked ? 'Unlock' : 'Lock'}${hasIpad(id) ? (l.locked ? ' / resume iPad' : ' / pause iPad') : ''}</button>
    <button class="btn" data-act="issuePass" data-id="${id}" ${pass ? 'disabled' : ''}>Hall pass</button>
    <button class="btn pri" data-act="pushOne" data-id="${id}" ${l.online && !off ? '' : 'disabled'} title="Chromebooks only">Push URL</button>`;
}
function renderStudentModal() {
  const id = openStudent, s = student(id); if (!s) return;
  const pass = openPasses().find(p => p.studentId === id);
  $('#modal').innerHTML = `<div class="mh">${av(id)}<h3>${esc(s.name)} <span class="muted" style="font-weight:400;font-size:12px">· ${esc(s.email)}</span></h3><button class="btn sm" data-go="student" data-id="${id}">Open full page</button><button class="x" data-act="close">×</button></div>
    <div class="mb">${pass ? passRow(pass, true) : ''}${liveBlock(id)}</div>
    <div class="mf"><span class="sp"></span>${studentActions(id)}</div>`;
}
let SP = { days: 7, q: '', blockedOnly: false, passes: [] };
async function viewStudentPage() {
  const id = V.studentId, s = student(id), m = $('#main');
  if (!s) { m.innerHTML = '<section class="card"><div class="empty">Student not found</div></section>'; return; }
  const classes = D.classes.filter(c => c.studentIds.includes(id));
  m.className = 'main';
  m.innerHTML = `<section class="card full"><div style="display:flex;align-items:center;gap:14px">
      <span class="mini-av ${pal(id)}" style="width:46px;height:46px;font-size:18px">${initials(s.name)}</span>
      <div style="flex:1"><h2 style="margin:0;font-size:18px">${esc(s.name)}</h2><div class="muted">${esc(s.email)} · ${esc(D.policies.find(p => p.id === s.policyId)?.name || 'Default')} policy · ${classes.map(c => esc(c.name)).join(', ') || 'No classes'}</div></div>
      <div class="acts" style="display:flex;gap:6px" id="spActs">${studentActions(id)}</div></div></section>
    <section class="card"><div class="card-h"><h2>Right now</h2></div><div id="spLive"></div></section>
    <div class="stack">
      <section class="card"><div class="card-h"><h2>Hall passes</h2></div><div id="spPasses"><div class="muted">Loading…</div></div></section>
      <section class="card"><div class="card-h"><h2>Devices</h2></div>
        ${(s.devices || []).map(d => `<div class="rb"><span class="grow">${d.kind === 'ipad' ? 'iPad (web filter profile)' : 'Chromebook (extension)'}<br><span class="muted">Added ${new Date(d.created).toLocaleDateString()} · last seen ${ago(d.lastSeen)}</span></span><button class="btn sm danger" data-act="rmDevice" data-id="${d.id}">Remove</button></div>`).join('') || '<div class="muted">No devices yet. Chromebooks join automatically.</div>'}
        <div id="ipadLink" style="margin-top:8px"><button class="btn sm" data-act="ipadLink" data-id="${id}">Set up an iPad</button></div></section>
    </div>
    <section class="card full"><div class="card-h"><h2>Browsing history</h2><div class="acts">
      <input id="spQ" placeholder="Search sites" value="${esc(SP.q)}" style="border:1px solid var(--line);border-radius:3px;padding:3px 8px;font-size:12px;width:160px">
      <select id="spDays" style="border:1px solid var(--line);border-radius:3px;padding:3px 6px;font-size:12px">${[[1, 'Today'], [7, 'Last 7 days'], [30, 'Last 30 days']].map(([v, l]) => `<option value="${v}" ${SP.days === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      <label class="muted" style="display:flex;align-items:center;gap:4px;font-size:12px"><input type="checkbox" id="spBlk" ${SP.blockedOnly ? 'checked' : ''}> Blocked only</label></div></div><div id="spHist"><div class="muted">Loading…</div></div></section>`;
  renderStudentPageLive();
  const since = SP.days === 1 ? new Date().setHours(0, 0, 0, 0) : Date.now() - SP.days * 864e5;
  [HIST, SP.passes] = await Promise.all([api('GET', `/api/students/${id}/activity?since=${since}`), api('GET', `/api/passes?days=${Math.max(SP.days, 7)}&studentId=${id}`)]);
  renderStudentHistory();
  $('#spPasses').innerHTML = SP.passes.length ? [...SP.passes].reverse().slice(0, 15).map(p => `<div class="rb"><span class="grow">${esc(p.dest)} <span class="muted">· ${fmtDT(p.requestedAt)}</span></span>
    <span class="tag ${p.status === 'denied' ? 'c-rose' : p.status === 'active' ? 'c-mint' : 'c-gray'}">${p.status === 'ended' && p.startedAt ? Math.round((p.endedAt - p.startedAt) / 60e3) + ' min' : p.status}</span></div>`).join('') : '<div class="muted">No passes in this period</div>';
}
function renderStudentPageLive() { const el = $('#spLive'); if (el) { el.innerHTML = liveBlock(V.studentId, true); $('#spActs').innerHTML = studentActions(V.studentId); } }
function renderStudentHistory() {
  const el = $('#spHist'); if (!el) return;
  const q = SP.q.toLowerCase(), rows = HIST.filter(e => (!SP.blockedOnly || e.blocked) && (!q || (e.domain + ' ' + (e.title || '')).toLowerCase().includes(q))).reverse();
  el.innerHTML = rows.length ? `<table class="t"><tr><th>When</th><th>Site</th><th>Category</th><th>Device</th><th></th></tr>${rows.slice(0, 400).map(e => `<tr><td class="muted" style="white-space:nowrap">${fmtDT(e.ts)}</td>
    <td>${esc(e.title && e.title !== 'Blocked' ? e.title : e.domain)}<br><span class="muted">${esc(e.domain)}</span></td><td>${esc(e.category)}</td><td class="muted">${e.device === 'ipad' ? 'iPad' : 'Chromebook'}</td>
    <td>${e.blocked ? `<span class="tag c-rose">${esc(e.blocked)}</span>` : /^https?:/.test(e.url || '') ? `<a class="btn sm" href="${esc(e.url)}" target="_blank" rel="noopener noreferrer">Open</a>` : ''}</td></tr>`).join('')}</table>${rows.length > 400 ? `<p class="muted">Showing the newest 400 of ${rows.length}.</p>` : ''}`
    : '<div class="empty" style="padding:18px">Nothing recorded for this period. Browsing isn’t recorded while Hearth is off.</div>';
}

/* ---------- hall passes page ---------- */
let PH = { days: 1, list: null };
async function viewPasses() {
  const m = $('#main'); m.className = 'main';
  const mine = new Set(D.students.filter(s => s.visible).map(s => s.id));
  const open = openPasses().filter(p => mine.has(p.studentId));
  m.innerHTML = `<section class="card"><div class="card-h"><h2>Out now and waiting</h2><button class="btn sm pri" data-act="issuePass">Issue pass</button></div>
      ${open.length ? open.map(p => passRow(p)).join('') : '<div class="empty" style="padding:16px">No one is out right now</div>'}</section>
    <section class="card"><div class="card-h"><h2>Rules</h2>${isAdmin() ? '<button class="btn sm pri" data-act="savePassSettings">Save</button>' : ''}</div>
      ${isAdmin() ? `<div class="row2"><label class="field">Students out at once, per class<input id="psMax" type="number" min="1" max="30" value="${D.passSettings.maxOutPerClass}"></label>
        <label class="field">Passes per student per day<input id="psDay" type="number" min="1" max="30" value="${D.passSettings.dailyLimit}"></label></div>
        <label class="field" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="psAppr" ${D.passSettings.requireApproval ? 'checked' : ''}> Teacher must approve each request</label>
        <div class="field">Destinations and time limits (minutes)</div><div id="psDest">${D.passSettings.destinations.map(d => destRow(d)).join('')}</div>
        <button class="btn sm" data-act="addDest">Add destination</button>`
      : `<p style="margin:0">Up to <b>${D.passSettings.maxOutPerClass}</b> out per class · <b>${D.passSettings.dailyLimit}</b> per student per day · ${D.passSettings.requireApproval ? 'requests need approval' : 'passes start automatically'}.</p>
        <p class="muted">Destinations: ${D.passSettings.destinations.map(d => `${esc(d.name)} (${d.minutes} min)`).join(', ')}</p>`}</section>
    <section class="card full"><div class="card-h"><h2>History</h2><select id="phDays" style="border:1px solid var(--line);border-radius:3px;padding:3px 6px;font-size:12px">${[[1, 'Today'], [7, 'Last 7 days'], [30, 'Last 30 days']].map(([v, l]) => `<option value="${v}" ${PH.days === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div><div id="phList"><div class="muted">Loading…</div></div></section>`;
  PH.list = await api('GET', `/api/passes?days=${PH.days}`);
  const since = PH.days === 1 ? new Date().setHours(0, 0, 0, 0) : 0;
  const rows = PH.list.filter(p => p.requestedAt >= since).reverse();
  $('#phList').innerHTML = rows.length ? `<table class="t"><tr><th>Student</th><th>Destination</th><th>Requested</th><th>Out</th><th>Status</th><th>By</th></tr>${rows.map(p => {
    const dur = p.startedAt ? Math.round(((p.endedAt || Date.now()) - p.startedAt) / 60e3) : null, over = dur != null && dur > p.minutes;
    return `<tr><td><a href="#" data-go="student" data-id="${p.studentId}">${sname(p.studentId)}</a></td><td>${esc(p.dest)}</td><td class="muted">${fmtDT(p.requestedAt)}</td>
      <td>${dur != null ? `<span style="${over ? 'color:var(--rose-ink)' : ''}">${dur} of ${p.minutes} min</span>` : '—'}</td><td>${esc(p.status)}${p.note ? ` <span class="muted">(${esc(p.note)})</span>` : ''}</td><td class="muted">${esc(p.by || '')}</td></tr>`; }).join('')}</table>`
    : '<div class="empty" style="padding:18px">No passes in this period</div>';
}
const destRow = d => `<div class="rb dest-row"><input class="dn" value="${esc(d.name)}" style="flex:1;border:1px solid var(--line);border-radius:3px;padding:5px 8px"><input class="dm" type="number" min="1" max="120" value="${d.minutes}" style="width:70px;border:1px solid var(--line);border-radius:3px;padding:5px 8px"><button class="x" data-act="rmDest" title="Remove">×</button></div>`;
function issuePassForm(sid) {
  const c = cls(), ids = sid ? [sid] : (c ? c.studentIds : D.students.filter(s => s.visible).map(s => s.id)).filter(id => !openPasses().some(p => p.studentId === id));
  modal(`<div class="mh"><h3>Issue a hall pass</h3><button class="x" data-act="close">×</button></div><form id="ipf"><div class="mb">
    <label class="field">Student<select name="studentId">${ids.map(id => `<option value="${id}">${sname(id)}</option>`).join('')}</select></label>
    <div class="row2"><label class="field">Destination<select name="dest">${D.passSettings.destinations.map(d => `<option data-min="${d.minutes}">${esc(d.name)}</option>`).join('')}<option data-min="5">Other</option></select></label>
    <label class="field">Minutes<input name="minutes" type="number" min="1" max="120" value="${D.passSettings.destinations[0]?.minutes || 5}"></label></div></div>
    <div class="mf"><span class="muted" style="font-size:11px">Starts right away. Teacher-issued passes don’t count against the class limit.</span><span class="sp"></span><button type="button" class="btn" data-act="close">Cancel</button><button class="btn pri" ${ids.length ? '' : 'disabled'}>Start pass</button></div></form>`);
  $('#ipf [name=dest]').onchange = e => { $('#ipf [name=minutes]').value = e.target.selectedOptions[0].dataset.min; };
  $('#ipf').onsubmit = async e => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); await api('POST', '/api/passes', { ...f, classId: c?.id }); closeModal(); toast('Pass started'); load(); };
}

/* ---------- reports ---------- */
let RP = { classId: '', days: 7 };
async function viewReports() {
  const m = $('#main'); m.className = 'main';
  m.innerHTML = `<section class="card full"><div class="card-h"><h2>Reports</h2><div class="acts">
    <select id="rpCls" style="border:1px solid var(--line);border-radius:3px;padding:3px 6px;font-size:12px"><option value="">${isAdmin() ? 'Whole school' : 'All my classes'}</option>${D.classes.map(c => `<option value="${c.id}" ${RP.classId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
    <select id="rpDays" style="border:1px solid var(--line);border-radius:3px;padding:3px 6px;font-size:12px">${[[1, 'Today'], [7, 'Last 7 days'], [30, 'Last 30 days'], [90, 'Last 90 days']].map(([v, l]) => `<option value="${v}" ${RP.days === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div><div id="rpTot"><div class="muted">Loading…</div></div></section>
    <section class="card"><div class="card-h"><h2>Top sites</h2></div><div id="rpSites"></div></section>
    <div class="stack"><section class="card"><div class="card-h"><h2>Categories</h2></div><div id="rpCats"></div></section><section class="card"><div class="card-h"><h2>Most blocked</h2></div><div id="rpBlk"></div></section></div>
    <section class="card"><div class="card-h"><h2>Students</h2></div><div id="rpStu"></div></section>
    <section class="card"><div class="card-h"><h2>Hall passes</h2></div><div id="rpPass"></div></section>`;
  const r = REPORT = await api('GET', `/api/reports?days=${RP.days}${RP.classId ? '&classId=' + RP.classId : ''}`);
  const tile = (n, l, col) => `<div style="flex:1;min-width:120px;border:1px solid var(--line);border-radius:3px;padding:10px 12px"><div style="font-size:22px;font-weight:700;color:${col || 'var(--ink)'}">${n}</div><div class="muted" style="font-size:11.5px">${l}</div></div>`;
  $('#rpTot').innerHTML = `<div style="display:flex;gap:10px;flex-wrap:wrap">${tile(r.totals.visits, 'Site visits')}${tile(r.totals.blocked, 'Blocked attempts', 'var(--rose-ink)')}${tile(`${r.totals.active}<span class="muted" style="font-size:13px;font-weight:400"> / ${r.totals.students}</span>`, 'Students with activity')}${tile(r.passes.count, 'Hall passes', 'var(--peach-ink)')}${tile(r.passes.avgMinutes + ' min', 'Average pass length')}${tile(r.passes.overdue, 'Passes that ran over', r.passes.overdue ? 'var(--rose-ink)' : '')}</div>`;
  const bars = (rows, label, val, color) => { const max = Math.max(1, ...rows.map(val)); return rows.map(x => `<div class="rb"><span class="grow">${label(x)}<div style="height:5px;border-radius:3px;margin-top:4px;width:${Math.max(3, val(x) / max * 100)}%;background:${color(x)}"></div></span><time>${val(x)}</time></div>`).join(''); };
  $('#rpSites').innerHTML = r.topSites.length ? bars(r.topSites, x => `${esc(x.domain)} <span class="muted">· ${esc(x.category)} · ${x.students} student${x.students === 1 ? '' : 's'}</span>`, x => x.count, x => CAT_COLOR[x.category] || 'var(--peach-bar)') : '<div class="empty" style="padding:16px">No visits recorded</div>';
  $('#rpCats').innerHTML = r.categories.length ? bars(r.categories, x => esc(x.category), x => x.count, x => CAT_COLOR[x.category] || 'var(--peach-bar)') : '<div class="empty" style="padding:16px">No visits recorded</div>';
  $('#rpBlk').innerHTML = r.topBlocked.length ? bars(r.topBlocked, x => esc(x.domain), x => x.count, () => 'var(--hot)') : '<div class="empty" style="padding:16px">Nothing blocked</div>';
  $('#rpStu').innerHTML = r.byStudent.length ? `<table class="t"><tr><th>Student</th><th>Visits</th><th>Blocked</th><th>Passes</th></tr>${r.byStudent.slice(0, 50).map(x => `<tr><td><a href="#" data-go="student" data-id="${x.studentId}">${sname(x.studentId)}</a></td><td>${x.visits}</td><td style="${x.blocked ? 'color:var(--rose-ink)' : ''}">${x.blocked}</td><td>${r.passes.byStudent.find(p => p.studentId === x.studentId)?.count || 0}</td></tr>`).join('')}</table>` : '<div class="empty" style="padding:16px">No activity</div>';
  $('#rpPass').innerHTML = r.passes.count ? `<div class="field" style="margin-bottom:4px">By destination</div>${bars(r.passes.byDest, x => esc(x.dest), x => x.count, () => 'var(--peach-bar)')}
    <div class="field" style="margin:12px 0 4px">Most passes</div>${bars(r.passes.byStudent, x => `<a href="#" data-go="student" data-id="${x.studentId}">${sname(x.studentId)}</a>`, x => x.count, () => 'var(--peach-bar)')}` : '<div class="empty" style="padding:16px">No passes in this period</div>';
}

/* ---------- classes view ---------- */
function viewClasses() {
  $('#main').innerHTML = `<section class="card"><div class="card-h"><h2>Classes &amp; rosters</h2><button class="btn sm pri" data-act="newClass">New class</button></div>
    ${D.classes.length ? `<table class="t"><tr><th>Class</th><th>Period</th>${isAdmin() ? '<th>Teacher</th>' : ''}<th>Students</th><th>Focus sites</th><th></th></tr>
    ${D.classes.map(c => `<tr><td><span class="chip ${pal(c.id)}" style="min-width:0">${esc(c.name)}</span></td><td>${esc(c.period) || '<span class="muted">—</span>'}</td>
      ${isAdmin() ? `<td>${esc(D.users.find(u => u.id === c.teacherId)?.name || '—')}</td>` : ''}<td>${c.studentIds.length}</td><td>${c.focusSites.length}</td>
      <td style="text-align:right"><button class="btn sm" data-act="editClass" data-id="${c.id}">Edit</button> <button class="btn sm" data-go="class" data-id="${c.id}">Open</button></td></tr>`).join('')}</table>`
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
    if (f.emails.trim()) { const r = await api('POST', `/api/classes/${saved.id}/roster`, { emails: f.emails }); toast(`Added ${r.added} student${r.added === 1 ? '' : 's'}`); } else toast('Class saved');
    V.classId = saved.id; closeModal(); load();
  };
}

/* ---------- admin views ---------- */
function viewStudents() {
  $('#main').innerHTML = `<section class="card"><div class="card-h"><h2>Import students</h2></div>
    <p class="muted" style="margin-top:0">Paste CSV rows: <b>email, name, policy</b>. Policy is optional and matches a policy name. Existing students are updated.</p>
    <label class="field"><textarea id="csv" placeholder="email,name,policy"></textarea></label><button class="btn pri" data-act="importCsv">Import</button></section>
    <section class="card" style="margin-top:14px"><div class="card-h"><h2>Students (${D.students.length})</h2></div>
    ${D.students.length ? `<table class="t"><tr><th>Name</th><th>Email</th><th>Filter policy</th><th>Devices</th><th>Status</th><th></th></tr>${[...D.students].sort((a, b) => a.name.localeCompare(b.name)).map(s => `<tr><td><a href="#" data-go="student" data-id="${s.id}">${esc(s.name)}</a></td><td class="muted">${esc(s.email)}</td><td><select data-act="setPolicy" data-id="${s.id}">${D.policies.map(p => `<option value="${p.id}" ${p.id === s.policyId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>
      <td class="muted">${(s.devices || []).map(d => d.kind === 'ipad' ? 'iPad' : 'Chromebook').join(', ') || '—'}</td><td><span class="dot ${anyOn(s.id) ? '' : 'off'}"></span> ${anyOn(s.id) ? 'Online' : 'Offline'}</td><td style="text-align:right"><button class="btn sm danger" data-act="delStudent" data-id="${s.id}">Delete</button></td></tr>`).join('')}</table>`
    : '<div class="empty"><b>No students yet</b>Import a CSV, add emails to a class roster, or let students enroll by signing in to a managed Chromebook.</div>'}</section>`;
}
function catGrid(selected, cls) {
  return `<div class="cats ${cls || ''}">${D.categories.map(cat => { const fx = D.fixed.includes(cat), b = fx || selected.includes(cat); return `<button class="cat ${b ? 'blocked' : ''} ${fx ? 'fixed' : ''}" data-act="togCat" data-cat="${cat}" ${fx ? 'disabled' : ''}>${cat}<small>${fx ? 'always blocked' : b ? 'blocked' : 'allowed'}</small></button>`; }).join('')}</div>`;
}
const tog = (on, k) => `<button class="tog ${on ? 'on' : ''}" data-act="togFlag" data-k="${k}"></button>`;
function viewPolicies() {
  $('#main').innerHTML = `<div class="stack">${D.policies.map(p => `<section class="card" data-pol="${p.id}"><div class="card-h"><h2>${esc(p.name)}</h2><div class="acts">${p.id !== 'default' ? `<button class="btn sm danger" data-act="delPolicy" data-id="${p.id}">Delete</button>` : ''}<button class="btn sm pri" data-act="savePolicy" data-id="${p.id}">Save</button></div></div>
    <div class="row2"><label class="field">Policy name<input data-k="name" value="${esc(p.name)}"></label>
      <div class="field">Check a site against this policy<div style="display:flex;gap:6px;margin-top:4px"><input data-k="test" placeholder="e.g. youtube.com/shorts" style="flex:1"><button class="btn sm" data-act="testSite" data-id="${p.id}">Check</button></div><div class="test-out muted" style="margin-top:4px"></div></div></div>
    <div class="field">Blocked categories during the school day <small>— click to block or allow. ${D.fixed.join(', ')} are always blocked.</small></div>
    ${catGrid(p.blockedCats, 'day')}
    <div class="row2">
      <div class="field">Force SafeSearch <small>(Google, Bing, DuckDuckGo)</small><div style="margin-top:6px">${tog(p.safeSearch, 'safeSearch')}</div></div>
      <label class="field">YouTube restriction<select data-k="youtube"><option value="off" ${p.youtube === 'off' ? 'selected' : ''}>Off</option><option value="moderate" ${p.youtube === 'moderate' ? 'selected' : ''}>Moderate restricted mode</option><option value="strict" ${p.youtube === 'strict' ? 'selected' : ''}>Strict restricted mode</option></select></label></div>
    <div class="row2">
      <div class="field">Allow-only mode <small>— block everything except allowed categories’ known sites and the Always allow list. Good for younger grades.</small><div style="margin-top:6px">${tog(p.allowOnly, 'allowOnly')}</div></div>
      <div class="field">Block risky downloads <small>— .exe, .apk, .dmg, .msi, scripts, torrents and similar (Chromebooks)</small><div style="margin-top:6px">${tog(p.blockDownloads, 'blockDownloads')}</div></div></div>
    <div class="row2"><label class="field">Block these sites <small>— one per line. Add a path to block part of a site, e.g. youtube.com/shorts (paths apply on Chromebooks).</small><textarea data-k="block">${esc(p.block.join('\n'))}</textarea></label>
    <label class="field">Always allow these sites <small>— paths work here too, e.g. reddit.com/r/learnmath</small><textarea data-k="allow">${esc(p.allow.join('\n'))}</textarea></label></div>
    <label class="field">Blocked keywords <small>— block any web address or search containing these words, one per line (Chromebooks)</small><textarea data-k="keywords" style="min-height:60px">${esc((p.keywords || []).join('\n'))}</textarea></label>
    <div class="field" style="border-top:1px solid var(--line2);padding-top:12px">After-hours rules <small>— a different set of blocked categories outside school hours (school time zone: ${esc(D.settings.timezone)})</small></div>
    <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-bottom:8px">${tog(p.schedule?.enabled, 'scheduleOn')} <span class="muted">Use after-hours rules from</span>
      <input type="time" data-k="start" value="${esc(p.schedule?.start || '15:30')}" style="border:1px solid var(--line);border-radius:3px;padding:4px"> <span class="muted">to</span>
      <input type="time" data-k="end" value="${esc(p.schedule?.end || '07:30')}" style="border:1px solid var(--line);border-radius:3px;padding:4px">
      <label class="muted" style="display:flex;gap:5px;align-items:center"><input type="checkbox" data-k="weekends" ${p.schedule?.weekends ? 'checked' : ''}> and all weekend</label></div>
    ${catGrid(p.schedule?.blockedCats || [], 'after')}
    <p class="muted" style="margin:0">${D.students.filter(s => s.policyId === p.id).length} students use this policy. On iPads, keywords, paths and download blocking don’t apply; everything else does.</p></section>`).join('')}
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
    <label class="field">Keep browsing history for (days)<input id="setDays" type="number" min="1" max="365" value="${D.settings.retentionDays}"></label></div>
    <div class="row2"><label class="field">School time zone <small>— used for after-hours rules and “today”</small><input id="setTz" value="${esc(D.settings.timezone)}" placeholder="America/New_York"></label>
    <label class="field">Message on the block page <small>— optional, shown to students on Chromebooks</small><textarea id="setMsg" style="min-height:52px" maxlength="300" placeholder="Need this site for class? Use Ask my teacher.">${esc(D.settings.blockMessage)}</textarea></label></div></section>
  <section class="card"><div class="card-h"><h2>Enrollment code</h2><button class="btn sm" data-act="regen">Make a new code</button></div>
    <div class="big">${esc(D.settings.enrollCode)}</div><p class="muted">Chromebooks use this code to join. A new code stops new enrollments with the old one; devices already enrolled keep working.</p></section>
  <section class="card"><div class="card-h"><h2>Install the extension on student Chromebooks</h2></div>
    <ol style="padding-left:18px;margin:0;line-height:1.9">
      <li>In the Google Admin console, go to <b>Devices → Chrome → Apps &amp; extensions → Users &amp; browsers</b>, and select the students’ organizational unit.</li>
      <li>Click <b>+</b> → <b>Add Chrome app or extension by ID</b>, choose <b>From a custom URL</b>, and enter:<div class="code" style="margin:6px 0">ID: ${ext ? esc(ext.id) : '(package the extension first; see the README)'}\nURL: ${esc(base)}/ext/update.xml</div></li>
      <li>Set the installation policy to <b>Force install</b>.</li>
      <li>In <b>Policy for extensions</b>, paste:<div class="code" style="margin:6px 0">${esc(managed)}</div></li>
      <li>Also block <b>chrome://extensions</b> developer mode for students so it can’t be bypassed.</li>
    </ol></section>
  <section class="card"><div class="card-h"><h2>iPads</h2></div>
    <p style="margin-top:0">iPads can’t run Chrome extensions, so Hearth filters them through an encrypted DNS profile. The profile also adds a <b>Hall Pass</b> icon to the iPad’s home screen.</p>
    <ul style="padding-left:18px;margin:0;line-height:1.8">
      <li><b>Set up:</b> open a student, choose <b>Set up an iPad</b>, and open the link on the iPad in Safari.</li>
      <li><b>Works on iPads:</b> categories, block and allow lists, SafeSearch and YouTube restriction, allow-only mode, after-hours rules, Class focus, the Hearth on/off switch, Pause, hall passes, and sites-visited history.</li>
      <li><b>Not possible through DNS:</b> screen pictures, tab lists, closing tabs, pushing sites, keywords and paths. Use Apple’s free <b>Classroom</b> app for screens. Its unmanaged nearby classes need no MDM.</li>
      <li><b>Can students remove it?</b> On an unmanaged iPad, yes, and Hearth then shows it as offline. Push the same profile with an MDM to supervised iPads to make it non-removable.</li>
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

/* ---------- modal helpers ---------- */
function closeModal() { $('#scrim').classList.remove('open'); $('#modal').classList.remove('wide'); openStudent = null; }
function modal(html, wide) { openStudent = null; $('#modal').innerHTML = html; $('#modal').classList.toggle('wide', !!wide); $('#scrim').classList.add('open'); setTimeout(() => $('#modal input:not([type=checkbox]),#modal textarea')?.focus(), 30); }

/* ---------- actions ---------- */
const ACT = {
  logout: async () => { await api('POST', '/api/logout'); location.href = '/login.html'; },
  close: closeModal,
  customize: customizeForm,
  czMove: el => { const row = el.closest('.rb'), dir = +el.dataset.dir; if (dir < 0 && row.previousElementSibling) row.parentNode.insertBefore(row, row.previousElementSibling); else if (dir > 0 && row.nextElementSibling) row.parentNode.insertBefore(row.nextElementSibling, row);
    [...$('#cz').children].forEach((r, i, a) => { r.querySelector('[data-dir="-1"]').disabled = i === 0; r.querySelector('[data-dir="1"]').disabled = i === a.length - 1; }); },
  czSave: async () => { const rows = [...$('#cz').children];
    await savePrefs({ order: rows.map(r => r.dataset.k), hidden: rows.filter(r => !r.querySelector('.cz-show').checked).map(r => r.dataset.k), wide: Object.fromEntries(rows.map(r => [r.dataset.k, r.querySelector('.cz-wide').checked])),
      tile: $('#czTile').value, sort: $('#czSort').value, showOffline: $('#czOff').checked, defaultClass: $('#czDef').value || null });
    closeModal(); toast('Layout saved'); render(); },
  czReset: async () => { await savePrefs({}); closeModal(); toast('Back to the default layout'); render(); },
  tile: async el => { await savePrefs({ ...prefs(), tile: el.dataset.size }); render(); },
  bigView: () => { modal(`<div class="mh"><h3>${esc(cls().name)} · all screens</h3><button class="x" data-act="close">×</button></div><div class="mb"><div class="screens t-xl" id="bigview"></div></div>`, true); renderBigView(); },
  newClass: () => classForm(null),
  editClass: el => classForm(D.classes.find(c => c.id === el.dataset.id)),
  delClass: async el => { if (!confirm('Delete this class? Students stay in the system.')) return; await api('DELETE', `/api/classes/${el.dataset.id}`); closeModal(); toast('Class deleted'); load(); },
  rmRoster: async el => { await api('DELETE', `/api/classes/${el.dataset.id}/roster/${el.dataset.sid}`); el.closest('label').remove(); toast('Removed from class'); await load(); },
  offToggle: () => { const c = cls(); if (c.off) return ACT.offOn(); modal(`<div class="mh"><h3>Turn off Hearth for ${esc(c.name)}</h3><button class="x" data-act="close">×</button></div>
    <div class="mb"><p style="margin:0 0 12px;color:var(--ink2)">Everything stops for this roster: nothing is blocked, and screens, tabs and browsing aren’t visible or recorded. Hall passes keep working. The change is recorded in the admin log.</p>
    <div class="opts"><button data-act="offFor" data-min="30">For 30 minutes<small>Turns back on at ${fmtT(Date.now() + 30 * 60e3)}</small></button>
    <button data-act="offFor" data-min="60">For 1 hour<small>Turns back on at ${fmtT(Date.now() + 60 * 60e3)}</small></button>
    <button data-act="offFor" data-min="forever">Until I turn it back on<small>Stays off until you switch it on</small></button></div></div>`); },
  offFor: async el => { await api('POST', `/api/classes/${V.classId}/off`, { minutes: el.dataset.min === 'forever' ? 'forever' : +el.dataset.min }); closeModal(); cls().studentIds.forEach(id => { const l = LIVE.get(id); if (l) l.thumb = null; }); toast('Hearth is off for this class'); load(); },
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
  issuePass: el => issuePassForm(el.dataset.id || null),
  passDo: async el => { const p = await api('POST', `/api/passes/${el.dataset.id}`, { action: el.dataset.do }); const i = D.passes.findIndex(x => x.id === p.id); if (i >= 0) D.passes[i] = p; refreshSoon(); renderSide(); },
  addDest: () => $('#psDest').insertAdjacentHTML('beforeend', destRow({ name: '', minutes: 5 })),
  rmDest: el => el.closest('.dest-row').remove(),
  savePassSettings: async () => { D.passSettings = await api('PUT', '/api/pass-settings', { maxOutPerClass: +$('#psMax').value, dailyLimit: +$('#psDay').value, requireApproval: $('#psAppr').checked,
    destinations: [...document.querySelectorAll('.dest-row')].map(r => ({ name: r.querySelector('.dn').value, minutes: +r.querySelector('.dm').value })) }); toast('Hall pass rules saved'); viewPasses(); },
  reqOk: async el => { const r = D.requests.find(x => x.id === el.dataset.id); await api('POST', `/api/requests/${r.id}`, { action: 'approve', classId: V.classId }); D.requests = D.requests.filter(x => x.id !== r.id); toast(`${r.domain} allowed for ${cls().name}`); load(); },
  reqDeny: async el => { await api('POST', `/api/requests/${el.dataset.id}`, { action: 'deny' }); D.requests = D.requests.filter(x => x.id !== el.dataset.id); renderWidgets(); toast('Request denied'); },
  ipadLink: async el => { const r = await api('POST', `/api/students/${el.dataset.id}/ipad-link`);
    $('#ipadLink').innerHTML = `<div class="see" style="margin-top:0"><b style="color:var(--ink)">On the iPad, open this link in Safari:</b><div class="code" style="margin:6px 0;font-size:14px">${esc(r.url)}</div>It installs the web filter and a Hall Pass icon. The link works for 48 hours.<br><button class="btn sm" style="margin-top:6px" data-act="copy" data-text="${esc(r.url)}">Copy link</button></div>`; },
  copy: async el => { await navigator.clipboard.writeText(el.dataset.text).catch(() => {}); toast('Copied'); },
  rmDevice: async el => { if (!confirm('Remove this device? It stops being filtered and monitored until it’s set up again.')) return; await api('DELETE', `/api/devices/${el.dataset.id}`); toast('Device removed'); await load(); },
  importCsv: async () => { const r = await api('POST', '/api/students/import', { csv: $('#csv').value }); toast(`Imported ${r.added}${r.skipped ? `, skipped ${r.skipped}` : ''}`); load(); },
  delStudent: async el => { if (!confirm('Delete this student and their browsing history?')) return; await api('DELETE', `/api/students/${el.dataset.id}`); toast('Student deleted'); load(); },
  togCat: el => { el.classList.toggle('blocked'); el.querySelector('small').textContent = el.classList.contains('blocked') ? 'blocked' : 'allowed'; },
  togFlag: el => el.classList.toggle('on'),
  testSite: async el => { const card = el.closest('[data-pol]'), out = card.querySelector('.test-out'); const u = card.querySelector('[data-k=test]').value.trim(); if (!u) return;
    const r = await api('GET', `/api/policies/${el.dataset.id}/test?url=${encodeURIComponent(u)}`);
    out.innerHTML = `<span class="tag ${r.result === 'blocked' ? 'c-rose' : 'c-mint'}">${r.result}</span> ${esc(r.host)} · ${esc(r.category)} · ${esc(r.reason)}<br><span style="font-size:11px">Saved rules only. Save first to test changes.</span>`; },
  savePolicy: async el => {
    const card = el.closest('[data-pol]'), q = k => card.querySelector(`[data-k=${k}]`), flag = k => card.querySelector(`[data-act=togFlag][data-k=${k}]`).classList.contains('on');
    const body = { name: q('name').value, safeSearch: flag('safeSearch'), allowOnly: flag('allowOnly'), blockDownloads: flag('blockDownloads'), youtube: q('youtube').value,
      blockedCats: [...card.querySelectorAll('.cats.day .cat.blocked')].map(b => b.dataset.cat), block: linesOf(q('block').value), allow: linesOf(q('allow').value),
      keywords: q('keywords').value.split('\n').map(x => x.trim()).filter(Boolean),
      schedule: { enabled: flag('scheduleOn'), start: q('start').value, end: q('end').value, weekends: q('weekends').checked, blockedCats: [...card.querySelectorAll('.cats.after .cat.blocked')].map(b => b.dataset.cat) } };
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
  saveSettings: async () => { await api('PUT', '/api/settings', { schoolName: $('#setName').value, retentionDays: +$('#setDays').value, timezone: $('#setTz').value.trim(), blockMessage: $('#setMsg').value }); toast('Settings saved'); load(); },
  regen: async () => { if (!confirm('Make a new enrollment code? Update the extension policy in Google Admin afterward.')) return; await api('PUT', '/api/settings', { regenerateCode: true }); load(); }
};
function pushForm(one) {
  const c = cls(), ids = one ? [one] : c.studentIds;
  modal(`<div class="mh"><h3>Push a website</h3><button class="x" data-act="close">×</button></div><form id="pf"><div class="mb">
    <label class="field">Web address<input name="url" required placeholder="docs.google.com/..."></label>
    ${one ? '' : `<div class="field" style="margin-bottom:6px">Send to</div><div class="checks">${ids.map(id => { const s = student(id), l = LIVE.get(id) || {}; return s ? `<label><input type="checkbox" value="${id}" ${l.online && !l.hearthOff ? 'checked' : 'disabled'}>${esc(s.name)}</label>` : ''; }).join('')}</div>`}</div>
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
  if (e.target.closest('a[target=_blank]')) return;
  const g = e.target.closest('[data-go]');
  if (g) { e.preventDefault(); return go(g.dataset.go, g.dataset.id || g.dataset.cls); }
  const a = e.target.closest('[data-act]');
  if (a && a.tagName !== 'SELECT' && !(a.tagName === 'INPUT')) { e.preventDefault(); e.stopPropagation(); return ACT[a.dataset.act]?.(a); }
  const c = e.target.closest('[data-cls]');
  if (c) return go('class', c.dataset.cls);
  const s = e.target.closest('[data-stu]');
  if (s && !e.target.closest('#bigview')) return openStudentModal(s.dataset.stu);
  if (s) { closeModal(); return go('student', s.dataset.stu); }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'spDays') { SP.days = +t.value; return viewStudentPage(); }
  if (t.id === 'spBlk') { SP.blockedOnly = t.checked; return renderStudentHistory(); }
  if (t.id === 'phDays') { PH.days = +t.value; return viewPasses(); }
  if (t.id === 'rpCls') { RP.classId = t.value; return viewReports(); }
  if (t.id === 'rpDays') { RP.days = +t.value; return viewReports(); }
  const a = t.closest('[data-act]'); if (!a) return;
  if (a.dataset.act === 'setPolicy') { await api('PUT', `/api/students/${a.dataset.id}`, { policyId: a.value }); toast('Policy changed'); }
  if (a.dataset.act === 'setRole') { await api('PUT', `/api/users/${a.dataset.id}`, { role: a.value }); toast('Role changed'); load(); }
});
document.addEventListener('input', e => { if (e.target.id === 'spQ') { SP.q = e.target.value; renderStudentHistory(); } });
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
  if (k === 'p' && !cls().off) ACT.push(); else if (k === 'o') ACT.offToggle(); else if (k === 'f' && !cls().off) ACT.focus(); else if (k === 'l' && !cls().off) ACT.lockAll(); else if (k === 'h') ACT.issuePass({ dataset: {} });
});
// Tick pass timers every second; refresh the page's relative times every minute.
setInterval(() => { if (openPasses().some(p => p.status === 'active') && !$('#scrim').classList.contains('open')) { const el = $('#w-passes'); if (el && cls()) el.innerHTML = wPasses(cls()); } }, 1000);
setInterval(() => { if (V.view === 'class' && !$('#scrim').classList.contains('open')) renderWidgets(); }, 60e3);

/* expand any card to fill the screen */
const EXPAND_SVG = '<svg viewBox="0 0 12 12"><path d="M7 1h4v4M5 11H1V7M11 1 7.2 4.8M1 11l3.8-3.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
const SHRINK_SVG = '<svg viewBox="0 0 12 12"><path d="M11 5H7V1M1 7h4v4M7 5l4-4M5 7l-4 4" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
function decorateCards() {
  document.querySelectorAll('#main section.card').forEach((card, i) => {
    if (!card.dataset.card) card.dataset.card = card.querySelector('[id^="w-"]')?.id || card.dataset.pol || `${V.view}-${i}`;
    const h = card.querySelector(':scope > .card-h');
    if (!h || h.querySelector('.xbtn')) return;
    const b = document.createElement('button');
    b.className = 'xbtn'; b.dataset.act = 'expand'; b.dataset.on = 'false'; b.title = 'Expand (Esc to close)'; b.innerHTML = EXPAND_SVG;
    let acts = h.querySelector(':scope > .acts');
    if (!acts) { const extra = [...h.children].filter(x => x.tagName !== 'H2'); acts = document.createElement('div'); acts.className = 'acts'; extra.forEach(x => acts.appendChild(x)); h.appendChild(acts); }
    acts.appendChild(b);
  });
  applyExpanded();
}
function applyExpanded() {
  let found = false;
  document.querySelectorAll('#main section.card').forEach(card => {
    const on = !!V.expanded && card.dataset.card === V.expanded;
    card.classList.toggle('expanded', on); if (on) found = true;
    const b = card.querySelector('.xbtn'); if (b && b.dataset.on !== String(on)) { b.dataset.on = String(on); b.innerHTML = on ? SHRINK_SVG : EXPAND_SVG; b.title = on ? 'Shrink (Esc)' : 'Expand (Esc to close)'; }
  });
  if (!found) V.expanded = null;
  document.body.classList.toggle('has-expanded', found);
  let sc = $('#xscrim');
  if (found && !sc) { sc = document.createElement('div'); sc.id = 'xscrim'; sc.className = 'xscrim'; sc.onclick = () => { V.expanded = null; applyExpanded(); }; document.body.appendChild(sc); }
  if (!found && sc) sc.remove();
}
ACT.expand = el => { const k = el.closest('section.card').dataset.card; V.expanded = V.expanded === k ? null : k; applyExpanded(); };
new MutationObserver(() => decorateCards()).observe($('#main'), { childList: true, subtree: true });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && V.expanded && !$('#scrim').classList.contains('open')) { V.expanded = null; applyExpanded(); } }, true);
document.addEventListener('dblclick', e => { const h2 = e.target.closest('#main section.card > .card-h h2'); if (h2) ACT.expand(h2); });

/* menu button */
const small = () => matchMedia('(max-width:980px)').matches;
function setNav(open) {
  const app = $('#app');
  if (small()) app.classList.toggle('nav-open', open);
  else { app.classList.toggle('nav-collapsed', !open); try { localStorage.setItem('hearthNav', open ? 'open' : 'closed'); } catch {} }
  $('#burger').setAttribute('aria-expanded', String(open));
}
const navIsOpen = () => small() ? $('#app').classList.contains('nav-open') : !$('#app').classList.contains('nav-collapsed');
$('#burger').addEventListener('click', e => { e.stopPropagation(); setNav(!navIsOpen()); });
$('#navscrim').addEventListener('click', () => setNav(false));
$('#side').addEventListener('click', e => { if (small() && e.target.closest('[data-go],[data-cls],[data-stu],[data-act]')) setNav(false); });
document.addEventListener('keydown', e => {
  if (e.target.matches('input,textarea,select')) return;
  if (e.key === 'Escape' && small() && navIsOpen()) setNav(false);
  if (e.key.toLowerCase() === 'm' && !$('#scrim').classList.contains('open')) setNav(!navIsOpen());
});
try { if (localStorage.getItem('hearthNav') === 'closed' && !small()) setNav(false); } catch {}
$('#burger').setAttribute('aria-expanded', String(navIsOpen()));

load().then(connect);
