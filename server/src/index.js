import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import * as store from './store.js';
import { CATEGORIES, FIXED, categoryOf, hostOf, domainsFor } from './categories.js';
import * as dns from './dns.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, '..', 'public');
const PORT = process.env.PORT || 8080;
const S = () => store.state;
const id = () => crypto.randomBytes(9).toString('base64url');
const now = () => Date.now();

await store.init();
if (!S().settings.secret) { S().settings.secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'); store.save(); }
if (!S().settings.enrollCode) { S().settings.enrollCode = crypto.randomBytes(4).toString('hex').toUpperCase(); store.save(); }
if (!S().settings.retentionDays) { S().settings.retentionDays = 30; store.save(); }
S().ipadLinks = S().ipadLinks || [];
S().devices.forEach(d => { if (!d.id) d.id = crypto.randomBytes(6).toString('hex'); if (!d.kind) d.kind = 'chromebook'; });
if (!S().policies.length) {
  S().policies.push({ id: 'default', name: 'Default', blockedCats: [...FIXED], block: [], allow: [], safeSearch: true });
  store.save();
}
const SECRET = () => process.env.SESSION_SECRET || S().settings.secret;

/* ---------- passwords & sessions ---------- */
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(pw, salt, 64).toString('hex') };
}
function checkPw(pw, rec) {
  if (!rec) return false;
  const h = crypto.scryptSync(pw, rec.salt, 64);
  return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'hex'));
}
function sign(v) { return crypto.createHmac('sha256', SECRET()).update(v).digest('base64url'); }
function makeSession(uid) {
  const v = `${uid}.${now() + 12 * 3600e3}`;
  return `${v}.${sign(v)}`;
}
function readSession(cookieHeader) {
  const m = /(?:^|;\s*)hs=([^;]+)/.exec(cookieHeader || '');
  if (!m) return null;
  const parts = decodeURIComponent(m[1]).split('.');
  if (parts.length !== 3) return null;
  const v = `${parts[0]}.${parts[1]}`;
  const sig = Buffer.from(parts[2]), good = Buffer.from(sign(v));
  if (sig.length !== good.length || !crypto.timingSafeEqual(sig, good)) return null;
  if (+parts[1] < now()) return null;
  return S().users.find(u => u.id === parts[0]) || null;
}
const cookieOpts = req => `Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

/* ---------- helpers ---------- */
const normDomain = d => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
const validDomain = d => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d);
const cleanList = arr => [...new Set((arr || []).map(normDomain).filter(validDomain))].slice(0, 2000);
const pub = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const classOf = cid => S().classes.find(c => c.id === cid);
const studentOf = sid => S().students.find(s => s.id === sid);
const policyOf = pid => S().policies.find(p => p.id === pid) || S().policies[0];
const classesFor = sid => S().classes.filter(c => c.studentIds.includes(sid));
const isOff = c => c.offUntil === 'forever' || (typeof c.offUntil === 'number' && c.offUntil > now());
const canSeeClass = (u, c) => c && (u.role === 'admin' || c.teacherId === u.id);
const canSeeStudent = (u, sid) => u.role === 'admin' || S().classes.some(c => c.teacherId === u.id && c.studentIds.includes(sid));

function log(user, action, detail) {
  S().audit = S().audit || [];
  S().audit.push({ ts: now(), user: user?.email || 'system', action, detail });
  if (S().audit.length > 5000) S().audit = S().audit.slice(-4000);
  store.save();
}

/* ---------- effective config for a student's Chrome ---------- */
function configFor(sid) {
  const st = studentOf(sid);
  if (!st) return { mode: 'unassigned' };
  const cls = classesFor(sid);
  const off = cls.filter(isOff);
  const watch = cls.some(c => watchers.has(c.id));
  if (off.length) return { mode: 'off', watch, offClass: off.map(c => c.name).join(', '), school: S().settings.schoolName };
  const pol = policyOf(st.policyId);
  const blockedCats = [...new Set([...pol.blockedCats, ...FIXED])];
  const classAllow = cls.flatMap(c => c.allowSites || []);
  const focus = cls.filter(c => c.focus);
  const lock = S().locks[sid] || null;
  return {
    mode: lock ? 'lock' : focus.length ? 'focus' : 'filter',
    lock,
    watch,
    safeSearch: pol.safeSearch !== false,
    blockedCats,
    blockDomains: [...new Set([...domainsFor(blockedCats), ...pol.block])].filter(d => !pol.allow.includes(d) && !classAllow.includes(d)),
    allowDomains: [...new Set([...pol.allow, ...classAllow])],
    focusDomains: [...new Set(focus.flatMap(c => c.focusSites || []))],
    focusClass: focus.map(c => c.name).join(', '),
    riskDomains: domainsFor(FIXED),
    policyName: pol.name,
    school: S().settings.schoolName,
    categories: Object.fromEntries(blockedCats.map(c => [c, domainsFor([c])]))
  };
}

/* ---------- per-student lookup sets (used by the iPad DNS filter) ---------- */
const cfgCache = new Map(); // sid -> { cfg, sets, exp }
function cfgFast(sid) {
  const hit = cfgCache.get(sid);
  if (hit && hit.exp > now()) return hit;
  const cfg = configFor(sid);
  const v = { cfg, exp: now() + 30e3, sets: {
    block: new Set(cfg.blockDomains || []), allow: new Set(cfg.allowDomains || []), risk: new Set(cfg.riskDomains || []),
    focus: new Set([...(cfg.focusDomains || []), ...dns.APPLE_ESSENTIAL, ...dns.FOCUS_SUPPORT]), apple: new Set(dns.APPLE_ESSENTIAL)
  } };
  cfgCache.set(sid, v);
  return v;
}
function matchIn(name, set) {
  let h = name;
  while (h) { if (set.has(h)) return h; const i = h.indexOf('.'); if (i < 0) return null; h = h.slice(i + 1); }
  return null;
}
// Decide what an iPad's DNS lookup gets: { action: 'allow'|'block'|'safe', reason, target }
function dnsDecision(sid, name, selfHost) {
  if (name === selfHost) return { action: 'allow' };
  const { cfg, sets } = cfgFast(sid);
  if (cfg.mode === 'off' || cfg.mode === 'unassigned') return { action: 'allow' };
  if (matchIn(name, sets.risk)) return { action: 'block', reason: categoryOf(name) };
  if (cfg.mode === 'lock') return matchIn(name, sets.apple) ? { action: 'allow' } : { action: 'block', reason: 'Paused by teacher' };
  if (cfg.mode === 'focus') { if (!matchIn(name, sets.focus)) return { action: 'block', reason: 'Class focus' }; }
  else if (!matchIn(name, sets.allow) && matchIn(name, sets.block)) return { action: 'block', reason: categoryOf(name) };
  const t = cfg.safeSearch ? dns.safeTarget(name) : null;
  return t ? { action: 'safe', target: t } : { action: 'allow' };
}

/* ---------- realtime ---------- */
const live = new Map();      // studentId -> { online, tabs, thumb, thumbTs, lastSeen }
const deviceSockets = new Map(); // studentId -> Set(ws)
const watchers = new Map();  // classId -> Set(ws)
const teacherSockets = new Set();

function liveOf(sid) {
  if (!live.has(sid)) live.set(sid, { online: false, tabs: [], thumb: null, lastSeen: null });
  return live.get(sid);
}
function toTeachers(sid, msg) {
  const data = JSON.stringify(msg);
  for (const ws of teacherSockets) {
    if (ws.readyState === 1 && canSeeStudent(ws.user, sid)) ws.send(data);
  }
}
function toTeachersAll(msg) {
  const data = JSON.stringify(msg);
  for (const ws of teacherSockets) if (ws.readyState === 1) ws.send(data);
}
function toStudent(sid, msg) {
  const set = deviceSockets.get(sid);
  if (!set) return 0;
  const data = JSON.stringify(msg);
  let n = 0;
  for (const ws of set) if (ws.readyState === 1) { ws.send(data); n++; }
  return n;
}
function pushConfig(sids) {
  for (const sid of new Set(sids)) { cfgCache.delete(sid); toStudent(sid, { type: 'config', config: configFor(sid) }); }
}
const ipadLive = new Map(); // sid -> { lastSeen, recent: [{domain, ts, blocked}], emitAt }
function ipadView(sid) {
  const l = ipadLive.get(sid);
  if (!l) return null;
  return { online: now() - l.lastSeen < 3 * 60e3, lastSeen: l.lastSeen, recent: l.recent };
}
function liveView(sid) {
  const l = liveOf(sid);
  return { studentId: sid, online: l.online, tabs: l.tabs, thumb: null, lastSeen: l.lastSeen, locked: !!S().locks[sid], ipad: ipadView(sid) };
}
function emitLive(sid) { toTeachers(sid, { type: 'live', ...liveView(sid) }); }

/* ---------- app ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

app.get('/', (req, res) => {
  if (!S().users.length) return res.redirect('/setup.html');
  res.redirect(readSession(req.headers.cookie) ? '/app.html' : '/login.html');
});
app.get('/healthz', (req, res) => res.json({ ok: true }));

// Self-hosted extension update manifest for Google Admin force-install.
app.get('/ext/update.xml', (req, res) => {
  const f = path.join(PUBLIC, 'ext', 'extension.json');
  if (!fs.existsSync(f)) return res.status(404).send('Extension not packaged yet');
  const meta = JSON.parse(fs.readFileSync(f, 'utf8'));
  const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
  res.type('application/xml').send(`<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${meta.id}'><updatecheck codebase='${base}/ext/hearth.crx' version='${meta.version}' /></app>
</gupdate>`);
});
app.use(express.static(PUBLIC, { extensions: ['html'] }));

const auth = (req, res, next) => {
  const u = readSession(req.headers.cookie);
  if (!u) return res.status(401).json({ error: 'Not signed in' });
  req.user = u; next();
};
const admin = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only' });
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

/* setup & login */
app.post('/api/setup', (req, res) => {
  if (S().users.length) return bad(res, 'Already set up', 409);
  const { schoolName, name, email, password } = req.body || {};
  if (!schoolName || !name || !/^\S+@\S+$/.test(email || '') || (password || '').length < 10) return bad(res, 'Fill in every field. Password needs at least 10 characters.');
  S().settings.schoolName = String(schoolName).slice(0, 120);
  const u = { id: id(), email: email.toLowerCase().trim(), name: String(name).slice(0, 80), role: 'admin', pw: hashPw(password) };
  S().users.push(u);
  log(u, 'setup', S().settings.schoolName);
  res.setHeader('Set-Cookie', `hs=${makeSession(u.id)}; ${cookieOpts(req)}`);
  res.json({ ok: true });
});

const attempts = new Map();
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, t: now() };
  if (now() - a.t > 15 * 60e3) { a.n = 0; a.t = now(); }
  if (a.n >= 10) return bad(res, 'Too many attempts. Try again in 15 minutes.', 429);
  const { email, password } = req.body || {};
  const u = S().users.find(x => x.email === String(email || '').toLowerCase().trim());
  if (!u || !checkPw(String(password || ''), u.pw)) { a.n++; attempts.set(ip, a); return bad(res, 'Wrong email or password', 401); }
  attempts.delete(ip);
  res.setHeader('Set-Cookie', `hs=${makeSession(u.id)}; ${cookieOpts(req)}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', `hs=; Path=/; Max-Age=0`); res.json({ ok: true }); });

/* bootstrap */
app.get('/api/bootstrap', auth, (req, res) => {
  const u = req.user, isAdmin = u.role === 'admin';
  const classes = S().classes.filter(c => canSeeClass(u, c));
  const visible = new Set(isAdmin ? S().students.map(s => s.id) : classes.flatMap(c => c.studentIds));
  res.json({
    me: pub(u),
    settings: {
      schoolName: S().settings.schoolName, retentionDays: S().settings.retentionDays,
      ...(isAdmin ? { enrollCode: S().settings.enrollCode } : {})
    },
    categories: Object.keys(CATEGORIES), fixed: FIXED,
    policies: S().policies,
    classes: classes.map(c => ({ ...c, off: isOff(c) })),
    students: S().students.map(s => ({ id: s.id, email: s.email, name: s.name, policyId: s.policyId, visible: visible.has(s.id),
      devices: visible.has(s.id) ? S().devices.filter(d => d.studentId === s.id).map(d => ({ id: d.id, kind: d.kind, created: d.created, lastSeen: d.lastSeen || null })) : [] })),
    users: isAdmin ? S().users.map(pub) : S().users.filter(x => x.id === u.id).map(pub),
    requests: S().requests.filter(r => r.status === 'pending' && visible.has(r.studentId)),
    live: [...visible].map(liveView),
    extensionPackaged: fs.existsSync(path.join(PUBLIC, 'ext', 'extension.json'))
      ? JSON.parse(fs.readFileSync(path.join(PUBLIC, 'ext', 'extension.json'), 'utf8')) : null,
    audit: isAdmin ? (S().audit || []).slice(-200).reverse() : []
  });
});

/* account */
app.put('/api/me/password', auth, (req, res) => {
  const { current, next: nw } = req.body || {};
  if (!checkPw(String(current || ''), req.user.pw)) return bad(res, 'Current password is wrong');
  if ((nw || '').length < 10) return bad(res, 'New password needs at least 10 characters');
  req.user.pw = hashPw(nw); store.save();
  res.json({ ok: true });
});

/* staff (admin) */
app.post('/api/users', auth, admin, (req, res) => {
  const { email, name, role, password } = req.body || {};
  const e = String(email || '').toLowerCase().trim();
  if (!/^\S+@\S+$/.test(e) || !name || (password || '').length < 10) return bad(res, 'Email, name and a 10+ character temporary password are required');
  if (S().users.some(u => u.email === e)) return bad(res, 'That email already has an account');
  const u = { id: id(), email: e, name: String(name).slice(0, 80), role: role === 'admin' ? 'admin' : 'teacher', pw: hashPw(password) };
  S().users.push(u); log(req.user, 'add staff', e);
  res.json(pub(u));
});
app.put('/api/users/:id', auth, admin, (req, res) => {
  const u = S().users.find(x => x.id === req.params.id);
  if (!u) return bad(res, 'Not found', 404);
  const { role, password, name } = req.body || {};
  if (role && u.id === req.user.id && role !== 'admin') return bad(res, 'You can’t remove your own admin role');
  if (role) u.role = role === 'admin' ? 'admin' : 'teacher';
  if (name) u.name = String(name).slice(0, 80);
  if (password) { if (password.length < 10) return bad(res, 'Password needs at least 10 characters'); u.pw = hashPw(password); }
  log(req.user, 'edit staff', u.email);
  res.json(pub(u));
});
app.delete('/api/users/:id', auth, admin, (req, res) => {
  if (req.params.id === req.user.id) return bad(res, 'You can’t delete yourself');
  const u = S().users.find(x => x.id === req.params.id);
  S().users = S().users.filter(x => x.id !== req.params.id);
  S().classes.forEach(c => { if (c.teacherId === req.params.id) c.teacherId = req.user.id; });
  log(req.user, 'remove staff', u?.email);
  res.json({ ok: true });
});

/* settings (admin) */
app.put('/api/settings', auth, admin, (req, res) => {
  const { schoolName, retentionDays, regenerateCode } = req.body || {};
  if (schoolName) S().settings.schoolName = String(schoolName).slice(0, 120);
  if (retentionDays) S().settings.retentionDays = Math.max(1, Math.min(365, +retentionDays || 30));
  if (regenerateCode) S().settings.enrollCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  log(req.user, 'settings', JSON.stringify({ schoolName, retentionDays, regenerateCode: !!regenerateCode }));
  res.json({ ok: true, enrollCode: S().settings.enrollCode });
});

/* policies (admin) */
function applyPolicy(p, body) {
  if (body.name) p.name = String(body.name).slice(0, 60);
  if (Array.isArray(body.blockedCats)) p.blockedCats = [...new Set([...body.blockedCats.filter(c => CATEGORIES[c]), ...FIXED])];
  if (Array.isArray(body.block)) p.block = cleanList(body.block);
  if (Array.isArray(body.allow)) p.allow = cleanList(body.allow);
  if (typeof body.safeSearch === 'boolean') p.safeSearch = body.safeSearch;
}
app.post('/api/policies', auth, admin, (req, res) => {
  const p = { id: id(), name: 'New policy', blockedCats: [...FIXED], block: [], allow: [], safeSearch: true };
  applyPolicy(p, req.body || {});
  S().policies.push(p); log(req.user, 'add policy', p.name);
  res.json(p);
});
app.put('/api/policies/:id', auth, admin, (req, res) => {
  const p = S().policies.find(x => x.id === req.params.id);
  if (!p) return bad(res, 'Not found', 404);
  applyPolicy(p, req.body || {}); log(req.user, 'edit policy', p.name);
  pushConfig(S().students.filter(s => policyOf(s.policyId).id === p.id).map(s => s.id));
  res.json(p);
});
app.delete('/api/policies/:id', auth, admin, (req, res) => {
  if (req.params.id === 'default') return bad(res, 'The default policy can’t be deleted');
  const affected = S().students.filter(s => s.policyId === req.params.id);
  affected.forEach(s => { s.policyId = 'default'; });
  S().policies = S().policies.filter(x => x.id !== req.params.id);
  log(req.user, 'delete policy', req.params.id);
  pushConfig(affected.map(s => s.id));
  res.json({ ok: true });
});

/* students */
function upsertStudent(email, name, policyId) {
  const e = String(email || '').toLowerCase().trim();
  if (!/^\S+@\S+\.\S+$/.test(e)) return null;
  let s = S().students.find(x => x.email === e);
  if (!s) {
    s = { id: id(), email: e, name: (name || e.split('@')[0]).slice(0, 80), policyId: 'default' };
    S().students.push(s);
  } else if (name) s.name = String(name).slice(0, 80);
  if (policyId) { const p = S().policies.find(x => x.id === policyId || x.name.toLowerCase() === String(policyId).toLowerCase()); if (p) s.policyId = p.id; }
  return s;
}
app.post('/api/students/import', auth, admin, (req, res) => {
  const lines = String(req.body?.csv || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  let added = 0, skipped = 0;
  for (const line of lines) {
    const [email, name, policy] = line.split(',').map(x => (x || '').trim().replace(/^"|"$/g, ''));
    if (/^email$/i.test(email)) continue;
    upsertStudent(email, name, policy) ? added++ : skipped++;
  }
  log(req.user, 'import students', `${added} rows`);
  pushConfig(S().students.map(s => s.id));
  res.json({ added, skipped });
});
app.put('/api/students/:id', auth, admin, (req, res) => {
  const s = studentOf(req.params.id);
  if (!s) return bad(res, 'Not found', 404);
  if (req.body?.name) s.name = String(req.body.name).slice(0, 80);
  if (req.body?.policyId && S().policies.some(p => p.id === req.body.policyId)) s.policyId = req.body.policyId;
  store.save(); pushConfig([s.id]);
  res.json(s);
});
app.delete('/api/students/:id', auth, admin, async (req, res) => {
  const sid = req.params.id;
  S().students = S().students.filter(s => s.id !== sid);
  S().classes.forEach(c => { c.studentIds = c.studentIds.filter(x => x !== sid); });
  S().devices = S().devices.filter(d => d.studentId !== sid);
  S().requests = S().requests.filter(r => r.studentId !== sid);
  delete S().locks[sid];
  await store.deleteStudentEvents(sid);
  log(req.user, 'delete student', sid);
  res.json({ ok: true });
});

/* classes */
app.post('/api/classes', auth, (req, res) => {
  const { name, period, teacherId } = req.body || {};
  if (!name) return bad(res, 'Give the class a name');
  const c = {
    id: id(), name: String(name).slice(0, 60), period: String(period || '').slice(0, 60),
    teacherId: req.user.role === 'admin' && teacherId ? teacherId : req.user.id,
    studentIds: [], focusSites: [], allowSites: [], focus: false, offUntil: null
  };
  S().classes.push(c); log(req.user, 'add class', c.name);
  res.json(c);
});
function myClass(req, res) {
  const c = classOf(req.params.id);
  if (!canSeeClass(req.user, c)) { bad(res, 'Class not found', 404); return null; }
  return c;
}
app.put('/api/classes/:id', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  const b = req.body || {};
  if (b.name) c.name = String(b.name).slice(0, 60);
  if (typeof b.period === 'string') c.period = b.period.slice(0, 60);
  if (Array.isArray(b.focusSites)) c.focusSites = cleanList(b.focusSites);
  if (Array.isArray(b.allowSites)) c.allowSites = cleanList(b.allowSites);
  if (b.teacherId && req.user.role === 'admin' && S().users.some(u => u.id === b.teacherId)) c.teacherId = b.teacherId;
  log(req.user, 'edit class', c.name);
  pushConfig(c.studentIds);
  res.json(c);
});
app.delete('/api/classes/:id', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  S().classes = S().classes.filter(x => x.id !== c.id);
  log(req.user, 'delete class', c.name);
  pushConfig(c.studentIds);
  res.json({ ok: true });
});
app.post('/api/classes/:id/roster', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  const emails = String(req.body?.emails || '').split(/[\s,;]+/).filter(Boolean);
  let added = 0;
  for (const e of emails) {
    const s = req.user.role === 'admin' ? upsertStudent(e) : S().students.find(x => x.email === e.toLowerCase()) || upsertStudent(e);
    if (s && !c.studentIds.includes(s.id)) { c.studentIds.push(s.id); added++; }
  }
  log(req.user, 'roster add', `${c.name}: ${added}`);
  pushConfig(c.studentIds);
  res.json({ added });
});
app.delete('/api/classes/:id/roster/:sid', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  c.studentIds = c.studentIds.filter(x => x !== req.params.sid);
  log(req.user, 'roster remove', c.name);
  pushConfig([req.params.sid]);
  res.json({ ok: true });
});

/* classroom controls */
app.post('/api/classes/:id/off', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  const { minutes } = req.body || {};
  if (minutes === 0 || minutes === null) c.offUntil = null;
  else if (minutes === 'forever') c.offUntil = 'forever';
  else c.offUntil = now() + Math.max(1, Math.min(600, +minutes || 30)) * 60e3;
  if (c.offUntil) { c.focus = false; c.studentIds.forEach(sid => delete S().locks[sid]); }
  log(req.user, c.offUntil ? 'hearth off' : 'hearth on', `${c.name}${c.offUntil && c.offUntil !== 'forever' ? ' until ' + new Date(c.offUntil).toISOString() : ''}`);
  pushConfig(c.studentIds);
  c.studentIds.forEach(emitLive);
  res.json({ ...c, off: isOff(c) });
});
app.post('/api/classes/:id/focus', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  if (isOff(c)) return bad(res, 'Hearth is off for this class');
  if (req.body?.on && !c.focusSites.length) return bad(res, 'Add at least one focus site to this class first');
  c.focus = !!req.body?.on;
  log(req.user, c.focus ? 'focus on' : 'focus off', c.name);
  pushConfig(c.studentIds);
  res.json(c);
});
app.post('/api/classes/:id/lock', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  if (isOff(c) && req.body?.locked) return bad(res, 'Hearth is off for this class');
  for (const sid of c.studentIds) {
    if (req.body?.locked) S().locks[sid] = { msg: String(req.body.msg || 'Eyes up front, please').slice(0, 140), by: req.user.name, cls: c.name };
    else delete S().locks[sid];
  }
  log(req.user, req.body?.locked ? 'lock class' : 'unlock class', c.name);
  pushConfig(c.studentIds); c.studentIds.forEach(emitLive);
  res.json({ ok: true });
});
app.post('/api/classes/:id/push', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  let url = String(req.body?.url || '').trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (!hostOf(url)) return bad(res, 'That doesn’t look like a web address');
  const targets = (req.body?.studentIds || c.studentIds).filter(s => c.studentIds.includes(s));
  let sent = 0;
  for (const sid of targets) sent += toStudent(sid, { type: 'cmd', cmd: 'push', url }) ? 1 : 0;
  log(req.user, 'push url', `${c.name}: ${url}`);
  res.json({ sent, targets: targets.length });
});
app.post('/api/classes/:id/close-all', auth, (req, res) => {
  const c = myClass(req, res); if (!c) return;
  let sent = 0;
  for (const sid of c.studentIds) sent += toStudent(sid, { type: 'cmd', cmd: 'closeAll' }) ? 1 : 0;
  log(req.user, 'close all tabs', c.name);
  res.json({ sent });
});
app.post('/api/students/:id/lock', auth, (req, res) => {
  const sid = req.params.id;
  if (!canSeeStudent(req.user, sid)) return bad(res, 'Not found', 404);
  if (req.body?.locked) {
    if (classesFor(sid).some(isOff)) return bad(res, 'Hearth is off for this student’s class');
    S().locks[sid] = { msg: String(req.body.msg || 'Please see your teacher').slice(0, 140), by: req.user.name };
  } else delete S().locks[sid];
  log(req.user, req.body?.locked ? 'lock student' : 'unlock student', studentOf(sid)?.email);
  pushConfig([sid]); emitLive(sid);
  res.json({ ok: true });
});
app.post('/api/students/:id/close-tab', auth, (req, res) => {
  const sid = req.params.id;
  if (!canSeeStudent(req.user, sid)) return bad(res, 'Not found', 404);
  const sent = toStudent(sid, { type: 'cmd', cmd: 'close', tabId: +req.body?.tabId });
  log(req.user, 'close tab', studentOf(sid)?.email);
  res.json({ sent });
});
app.post('/api/students/:id/push', auth, (req, res) => {
  const sid = req.params.id;
  if (!canSeeStudent(req.user, sid)) return bad(res, 'Not found', 404);
  let url = String(req.body?.url || '').trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  if (!hostOf(url)) return bad(res, 'That doesn’t look like a web address');
  const sent = toStudent(sid, { type: 'cmd', cmd: 'push', url });
  log(req.user, 'push url', `${studentOf(sid)?.email}: ${url}`);
  res.json({ sent });
});

/* unblock requests */
app.post('/api/requests/:id', auth, (req, res) => {
  const r = S().requests.find(x => x.id === req.params.id);
  if (!r || !canSeeStudent(req.user, r.studentId)) return bad(res, 'Not found', 404);
  const { action, classId } = req.body || {};
  if (action === 'approve') {
    const c = classOf(classId) || S().classes.find(x => x.teacherId === req.user.id && x.studentIds.includes(r.studentId));
    if (!c || !canSeeClass(req.user, c)) return bad(res, 'Pick one of your classes to allow it for');
    if (FIXED.includes(categoryOf(r.domain))) return bad(res, `${categoryOf(r.domain)} sites can’t be unblocked`);
    c.allowSites = cleanList([...c.allowSites, r.domain]);
    pushConfig(c.studentIds);
  }
  r.status = action === 'approve' ? 'approved' : 'denied';
  r.decidedBy = req.user.email; r.decidedAt = now();
  log(req.user, `request ${r.status}`, r.domain);
  toTeachers(r.studentId, { type: 'requestDone', id: r.id });
  res.json(r);
});

/* activity */
app.get('/api/classes/:id/activity', auth, async (req, res) => {
  const c = myClass(req, res); if (!c) return;
  const since = +req.query.since || new Date().setHours(0, 0, 0, 0);
  res.json(await store.queryEvents(c.studentIds, since));
});
app.get('/api/students/:id/activity', auth, async (req, res) => {
  if (!canSeeStudent(req.user, req.params.id)) return bad(res, 'Not found', 404);
  const since = +req.query.since || now() - 7 * 864e5;
  res.json(await store.queryEvents([req.params.id], since));
});

/* device enrollment (called by the extension) */
const enrollAttempts = new Map();
app.post('/api/device/enroll', (req, res) => {
  const ip = req.ip, a = enrollAttempts.get(ip) || 0;
  if (a > 30) return bad(res, 'Too many attempts', 429);
  const { code, email } = req.body || {};
  if (String(code || '').toUpperCase() !== S().settings.enrollCode) { enrollAttempts.set(ip, a + 1); return bad(res, 'Wrong enrollment code', 403); }
  const e = String(email || '').toLowerCase().trim();
  if (!/^\S+@\S+\.\S+$/.test(e)) return bad(res, 'Chrome needs to be signed in to a school account');
  const allowed = (process.env.STUDENT_EMAIL_DOMAIN || '').toLowerCase();
  if (allowed && !e.endsWith('@' + allowed)) return bad(res, 'Only school accounts can enroll', 403);
  const s = upsertStudent(e);
  const token = crypto.randomBytes(32).toString('base64url');
  S().devices.push({ id: crypto.randomBytes(6).toString('hex'), kind: 'chromebook', token: crypto.createHash('sha256').update(token).digest('hex'), studentId: s.id, created: now() });
  devCache.clear();
  if (S().devices.length > 50000) S().devices = S().devices.slice(-40000);
  store.save();
  res.json({ token, studentId: s.id });
});
const devCache = new Map();
function deviceFromToken(token) {
  const h = crypto.createHash('sha256').update(String(token || '')).digest('hex');
  if (!devCache.has(h)) devCache.set(h, S().devices.find(d => d.token === h) || null);
  return devCache.get(h);
}

/* ---------- iPads: setup links, profiles and the DNS filter ---------- */
const LINK_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
app.post('/api/students/:id/ipad-link', auth, (req, res) => {
  const sid = req.params.id;
  if (!canSeeStudent(req.user, sid)) return bad(res, 'Not found', 404);
  const code = Array.from(crypto.randomBytes(8), b => LINK_ALPHABET[b % LINK_ALPHABET.length]).join('');
  S().ipadLinks = S().ipadLinks.filter(l => l.expires > now());
  S().ipadLinks.push({ code, studentId: sid, expires: now() + 48 * 3600e3, by: req.user.email });
  log(req.user, 'ipad setup link', studentOf(sid)?.email);
  res.json({ code, url: `${baseUrl(req)}/ipad/${code}`, expires: now() + 48 * 3600e3 });
});
app.delete('/api/devices/:id', auth, (req, res) => {
  const d = S().devices.find(x => x.id === req.params.id);
  if (!d || !canSeeStudent(req.user, d.studentId)) return bad(res, 'Not found', 404);
  S().devices = S().devices.filter(x => x !== d); devCache.clear();
  if (d.kind === 'ipad' && !S().devices.some(x => x.studentId === d.studentId && x.kind === 'ipad')) ipadLive.delete(d.studentId);
  log(req.user, 'remove device', `${d.kind} ${studentOf(d.studentId)?.email}`);
  for (const ws of deviceSockets.get(d.studentId) || []) ws.close();
  res.json({ ok: true });
});
const baseUrl = req => `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
const linkOf = code => S().ipadLinks.find(l => l.code === String(code).toUpperCase() && l.expires > now());
const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/app.css"></head><body><div class="auth" style="max-width:520px"><div class="top"><div class="burger"><i></i><i></i><i></i></div><div class="brand">Hearth<span>${(S().settings.schoolName || '').replace(/[<>&"]/g, '')}</span></div></div><div style="padding:22px 26px 26px">${body}</div></div></body></html>`;
app.get('/ipad/:code', (req, res) => {
  const l = linkOf(req.params.code);
  if (!l) return res.status(404).send(page('Link expired', '<h1 style="font-size:18px">This setup link has expired</h1><p class="muted">Ask your teacher for a new one.</p>'));
  const s = studentOf(l.studentId);
  res.send(page('Set up this iPad', `<span class="chip c-mint">Managed by Hearth</span>
    <h1 style="font-size:20px;margin:14px 0 6px">Set up this iPad for ${String(s?.name || '').replace(/[<>&"]/g, '')}</h1>
    <p style="color:var(--ink2)">This iPad will use your school’s web filter. Your teachers can see which websites this iPad visits.</p>
    <ol style="line-height:1.9;padding-left:20px;color:var(--ink2)">
      <li>Open this page in <b>Safari</b>, then tap <b>Download profile</b> and choose <b>Allow</b>.</li>
      <li>Open <b>Settings</b>, tap <b>Profile Downloaded</b> near the top, then tap <b>Install</b>.</li>
      <li>Go to <b>Settings → General → VPN &amp; Device Management → DNS</b> and make sure <b>Hearth</b> is selected.</li>
    </ol>
    <a class="btn pri" style="display:block;text-align:center;text-decoration:none;padding:10px" href="/ipad/${l.code}/hearth.mobileconfig">Download profile</a>
    <p class="muted" style="margin-top:14px;font-size:12px">This link works for 48 hours.</p>`));
});
const xml = s => String(s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
app.get('/ipad/:code/hearth.mobileconfig', (req, res) => {
  const l = linkOf(req.params.code);
  if (!l || !studentOf(l.studentId)) return res.status(404).send('This setup link has expired.');
  const token = crypto.randomBytes(24).toString('base64url');
  S().devices.push({ id: crypto.randomBytes(6).toString('hex'), kind: 'ipad', token: crypto.createHash('sha256').update(token).digest('hex'), studentId: l.studentId, created: now() });
  devCache.clear(); store.save();
  log(null, 'ipad profile downloaded', studentOf(l.studentId).email);
  const u1 = crypto.randomUUID().toUpperCase(), u2 = crypto.randomUUID().toUpperCase();
  const school = xml(S().settings.schoolName || 'School');
  res.type('application/x-apple-aspen-config').setHeader('Content-Disposition', 'attachment; filename="hearth.mobileconfig"');
  res.send(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>DNSSettings</key>
      <dict>
        <key>DNSProtocol</key><string>HTTPS</string>
        <key>ServerURL</key><string>${xml(baseUrl(req))}/dns-query/${token}</string>
      </dict>
      <key>PayloadDisplayName</key><string>Hearth web filter</string>
      <key>PayloadIdentifier</key><string>org.hearth.dns.${u2}</string>
      <key>PayloadType</key><string>com.apple.dnsSettings.managed</string>
      <key>PayloadUUID</key><string>${u2}</string>
      <key>PayloadVersion</key><integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key><string>${school} web filter. Your teachers can see which websites this iPad visits.</string>
  <key>PayloadDisplayName</key><string>Hearth (${school})</string>
  <key>PayloadIdentifier</key><string>org.hearth.profile.${u1}</string>
  <key>PayloadOrganization</key><string>${school}</string>
  <key>PayloadRemovalDisallowed</key><false/>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadUUID</key><string>${u1}</string>
  <key>PayloadVersion</key><integer>1</integer>
</dict>
</plist>`);
});

const dnsSeen = new Map(); // sid|domain -> ts (avoid logging every repeat lookup)
async function handleDns(req, res, qbuf) {
  const d = deviceFromToken(req.params.token);
  if (!d || d.kind !== 'ipad' || !studentOf(d.studentId)) return res.status(403).end();
  let q;
  try { q = dns.parseQuery(qbuf); } catch { return res.status(400).end(); }
  const sid = d.studentId;
  d.lastSeen = now();
  let l = ipadLive.get(sid);
  if (!l) { l = { lastSeen: 0, recent: [], emitAt: 0 }; ipadLive.set(sid, l); }
  const wasOnline = now() - l.lastSeen < 3 * 60e3;
  l.lastSeen = now();
  const name = q.name.replace(/\.$/, '');
  const dec = dnsDecision(sid, name, req.get('host').split(':')[0]);
  let out;
  try {
    if (dec.action === 'block') out = dns.blockedAnswer(qbuf, q);
    else if (dec.action === 'safe') out = await dns.rewriteTo(qbuf, q, dec.target);
    else out = await dns.forward(qbuf, q);
  } catch { out = dns.buildResponse(qbuf, q, [], 2); } // SERVFAIL
  res.type('application/dns-message').setHeader('Cache-Control', 'max-age=30');
  res.send(out);
  // Log page-level lookups only: known sites or anything blocked, at most once per 2 minutes per site.
  if (q.qtype !== dns.T.A && q.qtype !== dns.T.AAAA) return;
  const cat = categoryOf(name), blocked = dec.action === 'block' ? dec.reason || 'Blocked' : null;
  if (cat === 'Uncategorized' && !blocked) { if (!wasOnline) emitLive(sid); return; }
  const domain = name.replace(/^www\./, ''), key = sid + '|' + domain;
  if (now() - (dnsSeen.get(key) || 0) < 120e3) { if (!wasOnline) emitLive(sid); return; }
  dnsSeen.set(key, now()); if (dnsSeen.size > 50000) dnsSeen.clear();
  l.recent = [{ domain, ts: now(), blocked }, ...l.recent.filter(r => r.domain !== domain)].slice(0, 8);
  const ev = { ts: now(), studentId: sid, domain, url: 'https://' + domain + '/', title: '', category: cat, blocked, device: 'ipad' };
  store.addEvent(ev).catch(() => {});
  toTeachers(sid, { type: 'event', ...ev });
  emitLive(sid);
}
app.post('/dns-query/:token', express.raw({ type: '*/*', limit: '4kb' }), (req, res) => handleDns(req, res, req.body));
app.get('/dns-query/:token', (req, res) => {
  try { handleDns(req, res, Buffer.from(String(req.query.dns || ''), 'base64url')); } catch { res.status(400).end(); }
});

/* ---------- websockets ---------- */
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1.5e6 });

wss.on('connection', (ws, req) => {
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });
  const user = readSession(req.headers.cookie);
  if (user) {
    ws.user = user; ws.kind = 'teacher'; teacherSockets.add(ws);
    ws.on('message', raw => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'watch') {
        for (const set of watchers.values()) set.delete(ws);
        const c = classOf(m.classId);
        if (canSeeClass(user, c)) {
          if (!watchers.has(c.id)) watchers.set(c.id, new Set());
          watchers.get(c.id).add(ws);
          pushConfig(c.studentIds);
        }
        cleanWatchers();
      }
    });
    ws.on('close', () => { teacherSockets.delete(ws); for (const set of watchers.values()) set.delete(ws); cleanWatchers(); });
    return;
  }
  // student device
  ws.kind = 'device';
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'hello') {
      const d = deviceFromToken(m.token);
      if (!d || !studentOf(d.studentId)) { ws.send(JSON.stringify({ type: 'reenroll' })); return ws.close(); }
      ws.sid = d.studentId; d.lastSeen = now();
      if (!deviceSockets.has(ws.sid)) deviceSockets.set(ws.sid, new Set());
      deviceSockets.get(ws.sid).add(ws);
      const l = liveOf(ws.sid); l.online = true; l.lastSeen = now();
      ws.send(JSON.stringify({ type: 'config', config: configFor(ws.sid) }));
      emitLive(ws.sid);
      return;
    }
    if (!ws.sid) return;
    const sid = ws.sid, l = liveOf(sid);
    l.lastSeen = now();
    if (m.type === 'tabs' && Array.isArray(m.tabs)) {
      l.tabs = m.tabs.slice(0, 40).map(t => ({ id: +t.id, url: String(t.url || '').slice(0, 1000), title: String(t.title || '').slice(0, 200), active: !!t.active, blocked: t.blocked || null }));
      emitLive(sid);
    } else if (m.type === 'thumb' && typeof m.data === 'string' && m.data.startsWith('data:image/jpeg') && m.data.length < 400e3) {
      // Screen pictures go only to dashboards that have this student's class open (saves bandwidth).
      const data = JSON.stringify({ type: 'thumb', studentId: sid, data: m.data });
      const sent = new Set();
      for (const c of classesFor(sid)) for (const w of watchers.get(c.id) || []) if (!sent.has(w) && w.readyState === 1) { w.send(data); sent.add(w); }
    } else if (m.type === 'nav') {
      const url = String(m.url || '');
      if (!/^https?:/.test(url)) return;
      const ev = { ts: now(), studentId: sid, domain: hostOf(url), url, title: String(m.title || ''), category: categoryOf(url), blocked: m.blocked ? String(m.blocked).slice(0, 60) : null };
      await store.addEvent(ev);
      toTeachers(sid, { type: 'event', ...ev });
    } else if (m.type === 'request') {
      const domain = normDomain(hostOf(String(m.url || '')));
      if (!validDomain(domain)) return;
      if (S().requests.some(r => r.studentId === sid && r.domain === domain && r.status === 'pending')) return;
      const r = { id: id(), studentId: sid, domain, url: String(m.url).slice(0, 1000), reason: String(m.reason || '').slice(0, 300), ts: now(), status: 'pending' };
      S().requests.push(r);
      if (S().requests.length > 5000) S().requests = S().requests.slice(-4000);
      store.save();
      toTeachers(sid, { type: 'request', request: r });
    }
  });
  ws.on('close', () => {
    if (!ws.sid) return;
    const set = deviceSockets.get(ws.sid);
    set?.delete(ws);
    if (!set || !set.size) { const l = liveOf(ws.sid); l.online = false; l.thumb = null; emitLive(ws.sid); }
  });
});
function cleanWatchers() { for (const [k, set] of watchers) if (!set.size) { watchers.delete(k); const c = classOf(k); if (c) pushConfig(c.studentIds); } }

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false; ws.ping();
  }
}, 30e3);

// Expire timed "off" switches, and purge old activity once an hour.
setInterval(() => {
  for (const c of S().classes) {
    if (typeof c.offUntil === 'number' && c.offUntil <= now()) {
      c.offUntil = null; store.save();
      log(null, 'hearth on (timer)', c.name);
      pushConfig(c.studentIds);
      toTeachersAll({ type: 'refresh' });
    }
  }
}, 15e3);
const purge = () => store.purgeEvents(now() - S().settings.retentionDays * 864e5).catch(e => console.error(e));
setInterval(purge, 3600e3); purge();

server.listen(PORT, () => console.log(`Hearth listening on :${PORT}`));
