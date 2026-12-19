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
S().passes = S().passes || [];
S().settings.timezone = S().settings.timezone || process.env.SCHOOL_TZ || 'America/New_York';
if (S().settings.blockMessage == null) S().settings.blockMessage = '';
S().passSettings = S().passSettings || {
  destinations: [{ name: 'Restroom', minutes: 5 }, { name: 'Water fountain', minutes: 3 }, { name: 'Nurse', minutes: 15 }, { name: 'Office', minutes: 10 },
    { name: 'Library', minutes: 15 }, { name: 'Counselor', minutes: 20 }, { name: 'Locker', minutes: 4 }],
  maxOutPerClass: 2, dailyLimit: 5, requireApproval: true
};
const POLICY_DEFAULTS = () => ({ keywords: [], allowOnly: false, youtube: 'moderate', blockDownloads: false,
  schedule: { enabled: false, start: '15:30', end: '07:30', weekends: true, blockedCats: [...FIXED] } });
S().policies.forEach(p => { const d = POLICY_DEFAULTS(); for (const k in d) if (p[k] == null) p[k] = d[k]; });
S().devices.forEach(d => { if (!d.id) d.id = crypto.randomBytes(6).toString('hex'); if (!d.kind) d.kind = 'chromebook'; });
if (!S().policies.length) {
  S().policies.push({ id: 'default', name: 'Default', blockedCats: [...FIXED], block: [], allow: [], safeSearch: true, keywords: [], allowOnly: false, youtube: 'moderate', blockDownloads: false, schedule: { enabled: false, start: '15:30', end: '07:30', weekends: true, blockedCats: [...FIXED] } });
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
// Block/allow entries may carry a path, e.g. "youtube.com/shorts". Paths only apply on Chromebooks.
const normEntry = e => { const v = String(e || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, ''); return v; };
const cleanEntries = arr => [...new Set((arr || []).map(normEntry).filter(v => validDomain(v.split('/')[0])))].slice(0, 2000);
const domainPart = list => list.filter(e => !e.includes('/'));
const pathPart = list => list.filter(e => e.includes('/'));
function localNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: S().settings.timezone, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).map(p => [p.type, p.value]));
  return { mins: (+parts.hour % 24) * 60 + +parts.minute, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), day: `${parts.year}-${parts.month}-${parts.day}` };
}
const hm = t => { const [h, m] = String(t || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
function afterHours(pol) {
  const sc = pol.schedule; if (!sc?.enabled) return false;
  const { mins, dow } = localNow();
  if (sc.weekends && (dow === 0 || dow === 6)) return true;
  const a = hm(sc.start), b = hm(sc.end);
  return a > b ? (mins >= a || mins < b) : (mins >= a && mins < b);
}
const dayKey = ts => new Intl.DateTimeFormat('en-CA', { timeZone: S().settings.timezone }).format(new Date(ts));
const pub = u => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const classOf = cid => S().classes.find(c => c.id === cid);
const studentOf = sid => S().students.find(s => s.id === sid);
const policyOf = pid => S().policies.find(p => p.id === pid) || S().policies[0];
const classesFor = sid => S().classes.filter(c => c.studentIds.includes(sid));
const monitoringOff = sid => classesFor(sid).some(c => isOff(c)); // Hearth off = no filtering and no monitoring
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
  if (off.length) return { mode: 'off', watch: false, monitor: false, offClass: off.map(c => c.name).join(', '), school: S().settings.schoolName,
    passInfo: { destinations: S().passSettings.destinations, classes: cls.map(c => ({ id: c.id, name: c.name })) } };
  const pol = policyOf(st.policyId);
  const after = afterHours(pol);
  const blockedCats = [...new Set([...(after ? pol.schedule.blockedCats : pol.blockedCats), ...FIXED])];
  const classAllow = cls.flatMap(c => c.allowSites || []);
  const focus = cls.filter(c => c.focus);
  const lock = S().locks[sid] || null;
  const allowOnly = pol.allowOnly && !after;
  const allowedKnown = allowOnly ? domainsFor(Object.keys(CATEGORIES).filter(c => !blockedCats.includes(c))) : [];
  return {
    mode: lock ? 'lock' : focus.length ? 'focus' : allowOnly ? 'allowonly' : 'filter',
    monitor: true,
    afterHours: after,
    keywords: pol.keywords || [],
    blockPaths: pathPart(pol.block),
    allowPaths: pathPart(pol.allow),
    allowOnlyDomains: [...new Set([...allowedKnown, ...domainPart(pol.allow), ...classAllow])],
    youtube: pol.youtube || 'moderate',
    blockDownloads: !!pol.blockDownloads,
    blockMessage: S().settings.blockMessage || '',
    passInfo: { destinations: S().passSettings.destinations, classes: cls.map(c => ({ id: c.id, name: c.name })) },
    lock,
    watch,
    safeSearch: pol.safeSearch !== false,
    blockedCats,
    blockDomains: [...new Set([...domainsFor(blockedCats), ...domainPart(pol.block)])].filter(d => !pol.allow.includes(d) && !classAllow.includes(d)),
    allowDomains: [...new Set([...domainPart(pol.allow), ...classAllow])],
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
    focus: new Set([...(cfg.focusDomains || []), ...dns.APPLE_ESSENTIAL, ...dns.FOCUS_SUPPORT]), apple: new Set(dns.APPLE_ESSENTIAL),
    allowOnly: new Set([...(cfg.allowOnlyDomains || []), ...dns.APPLE_ESSENTIAL, ...dns.FOCUS_SUPPORT])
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
  else if (cfg.mode === 'allowonly') { if (!matchIn(name, sets.allowOnly)) return { action: 'block', reason: 'Not on the approved list' }; }
  else if (!matchIn(name, sets.allow) && matchIn(name, sets.block)) return { action: 'block', reason: categoryOf(name) };
  const t = dns.safeTarget(name, cfg.safeSearch, cfg.youtube);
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
  const l = liveOf(sid), off = monitoringOff(sid), ip = ipadView(sid);
  return { studentId: sid, online: l.online, tabs: off ? [] : l.tabs, thumb: null, lastSeen: l.lastSeen, locked: !!S().locks[sid],
    ipad: ip && off ? { ...ip, recent: [] } : ip, hearthOff: off };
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
      schoolName: S().settings.schoolName, retentionDays: S().settings.retentionDays, timezone: S().settings.timezone, blockMessage: S().settings.blockMessage,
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
    audit: isAdmin ? (S().audit || []).slice(-200).reverse() : [],
    passSettings: S().passSettings,
    passes: S().passes.filter(p => visible.has(p.studentId) && (p.status === 'pending' || p.status === 'active' || dayKey(p.requestedAt) === localNow().day)),
    prefs: u.prefs || {}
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
  const { schoolName, retentionDays, regenerateCode, timezone, blockMessage } = req.body || {};
  if (schoolName) S().settings.schoolName = String(schoolName).slice(0, 120);
  if (timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); S().settings.timezone = timezone; } catch { return bad(res, 'Unknown time zone'); } }
  if (typeof blockMessage === 'string') { S().settings.blockMessage = blockMessage.slice(0, 300); pushConfig(S().students.map(s => s.id)); }
  if (retentionDays) S().settings.retentionDays = Math.max(1, Math.min(365, +retentionDays || 30));
  if (regenerateCode) S().settings.enrollCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  log(req.user, 'settings', JSON.stringify({ schoolName, retentionDays, regenerateCode: !!regenerateCode }));
  res.json({ ok: true, enrollCode: S().settings.enrollCode });
});

/* policies (admin) */
function applyPolicy(p, body) {
  if (body.name) p.name = String(body.name).slice(0, 60);
  if (Array.isArray(body.blockedCats)) p.blockedCats = [...new Set([...body.blockedCats.filter(c => CATEGORIES[c]), ...FIXED])];
  if (Array.isArray(body.block)) p.block = cleanEntries(body.block);
  if (Array.isArray(body.allow)) p.allow = cleanEntries(body.allow);
  if (typeof body.safeSearch === 'boolean') p.safeSearch = body.safeSearch;
  if (Array.isArray(body.keywords)) p.keywords = [...new Set(body.keywords.map(k => String(k).trim().toLowerCase()).filter(k => k.length >= 3 && k.length <= 40 && !/[*^|]/.test(k)))].slice(0, 100);
  if (typeof body.allowOnly === 'boolean') p.allowOnly = body.allowOnly;
  if (['off', 'moderate', 'strict'].includes(body.youtube)) p.youtube = body.youtube;
  if (typeof body.blockDownloads === 'boolean') p.blockDownloads = body.blockDownloads;
  if (body.schedule && typeof body.schedule === 'object') {
    const sc = body.schedule, t = v => /^\d{1,2}:\d{2}$/.test(v) ? v : null;
    p.schedule = { enabled: !!sc.enabled, start: t(sc.start) || p.schedule.start, end: t(sc.end) || p.schedule.end, weekends: !!sc.weekends,
      blockedCats: [...new Set([...(Array.isArray(sc.blockedCats) ? sc.blockedCats : p.schedule.blockedCats).filter(c => CATEGORIES[c]), ...FIXED])] };
  }
}
app.post('/api/policies', auth, admin, (req, res) => {
  const p = { id: id(), name: 'New policy', blockedCats: [...FIXED], block: [], allow: [], safeSearch: true, ...POLICY_DEFAULTS() };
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
  if (c.offUntil) { c.focus = false; c.studentIds.forEach(sid => { delete S().locks[sid]; liveOf(sid).tabs = []; const ip = ipadLive.get(sid); if (ip) ip.recent = []; }); }
  c.studentIds.forEach(sid => cfgCache.delete(sid));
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

/* ---------- hall passes ---------- */
const passOpen = p => p.status === 'pending' || p.status === 'active';
const openPassOf = sid => S().passes.find(p => p.studentId === sid && passOpen(p));
const todaysPasses = sid => S().passes.filter(p => p.studentId === sid && p.status !== 'denied' && dayKey(p.requestedAt) === localNow().day);
const outInClass = cid => S().passes.filter(p => p.classId === cid && p.status === 'active').length;
function notifyPass(p) {
  toTeachers(p.studentId, { type: 'pass', pass: p });
  toStudent(p.studentId, { type: 'pass', pass: p });
}
function startPass({ sid, classId, dest, minutes, by, byStudent }) {
  const ps = S().passSettings;
  if (openPassOf(sid)) return { error: 'This student already has a pass open' };
  const d = ps.destinations.find(x => x.name === dest);
  if (!d && byStudent) return { error: 'Pick a destination' };
  const cls = classOf(classId) && classOf(classId).studentIds.includes(sid) ? classOf(classId) : classesFor(sid)[0];
  const p = { id: id(), studentId: sid, classId: cls?.id || null, dest: String(dest || 'Other').slice(0, 40), minutes: Math.max(1, Math.min(120, +minutes || d?.minutes || 5)),
    requestedAt: now(), startedAt: null, endedAt: null, status: 'pending', by: by || null };
  if (byStudent && todaysPasses(sid).length >= ps.dailyLimit) { p.status = 'denied'; p.note = `Daily limit of ${ps.dailyLimit} reached`; }
  else if (!byStudent) { p.status = 'active'; p.startedAt = now(); }
  else if (!ps.requireApproval && (!p.classId || outInClass(p.classId) < ps.maxOutPerClass)) { p.status = 'active'; p.startedAt = now(); }
  else if (!ps.requireApproval) p.note = 'Waiting: too many students out';
  S().passes.push(p);
  if (S().passes.length > 20000) S().passes = S().passes.slice(-15000);
  store.save(); notifyPass(p);
  return { pass: p };
}
function endPass(p, by) {
  if (!passOpen(p)) return;
  p.status = p.startedAt ? 'ended' : 'cancelled'; p.endedAt = now(); p.endedBy = by;
  store.save(); notifyPass(p);
  // Let the next waiting student in this class go automatically when approval isn't required.
  if (p.classId && !S().passSettings.requireApproval) {
    const next = S().passes.find(x => x.classId === p.classId && x.status === 'pending' && x.note?.startsWith('Waiting'));
    if (next && outInClass(p.classId) < S().passSettings.maxOutPerClass) { next.status = 'active'; next.startedAt = now(); next.note = null; store.save(); notifyPass(next); }
  }
}
app.post('/api/passes', auth, (req, res) => {
  const { studentId, dest, minutes, classId } = req.body || {};
  if (!canSeeStudent(req.user, studentId)) return bad(res, 'Not found', 404);
  const r = startPass({ sid: studentId, classId, dest, minutes, by: req.user.name });
  if (r.error) return bad(res, r.error);
  log(req.user, 'issue pass', `${studentOf(studentId)?.email}: ${dest}`);
  res.json(r.pass);
});
app.post('/api/passes/:id', auth, (req, res) => {
  const p = S().passes.find(x => x.id === req.params.id);
  if (!p || !canSeeStudent(req.user, p.studentId)) return bad(res, 'Not found', 404);
  const a = req.body?.action;
  if (a === 'approve' && p.status === 'pending') { p.status = 'active'; p.startedAt = now(); p.note = null; p.by = req.user.name; }
  else if (a === 'deny' && p.status === 'pending') { p.status = 'denied'; p.endedAt = now(); p.by = req.user.name; }
  else if (a === 'end') return endPass(p, req.user.name), res.json(p);
  else if (a === 'extend' && p.status === 'active') p.minutes = Math.min(120, p.minutes + 5);
  else return bad(res, 'That pass can’t be changed now');
  store.save(); notifyPass(p);
  res.json(p);
});
app.get('/api/passes', auth, (req, res) => {
  const since = now() - Math.min(365, +req.query.days || 7) * 864e5;
  res.json(S().passes.filter(p => p.requestedAt >= since && canSeeStudent(req.user, p.studentId) && (!req.query.studentId || p.studentId === req.query.studentId)).slice(-3000));
});
app.put('/api/pass-settings', auth, admin, (req, res) => {
  const b = req.body || {}, ps = S().passSettings;
  if (Array.isArray(b.destinations)) ps.destinations = b.destinations.map(d => ({ name: String(d.name || '').trim().slice(0, 40), minutes: Math.max(1, Math.min(120, +d.minutes || 5)) })).filter(d => d.name).slice(0, 20);
  if (b.maxOutPerClass != null) ps.maxOutPerClass = Math.max(1, Math.min(30, +b.maxOutPerClass || 1));
  if (b.dailyLimit != null) ps.dailyLimit = Math.max(1, Math.min(30, +b.dailyLimit || 1));
  if (typeof b.requireApproval === 'boolean') ps.requireApproval = b.requireApproval;
  log(req.user, 'hall pass settings', JSON.stringify(ps));
  pushConfig(S().students.map(s => s.id));
  res.json(ps);
});

/* ---------- per-user dashboard layout ---------- */
app.put('/api/me/prefs', auth, (req, res) => {
  const pr = JSON.stringify(req.body?.prefs || {});
  if (pr.length > 8000) return bad(res, 'Too large');
  req.user.prefs = JSON.parse(pr); store.save();
  res.json({ ok: true });
});

/* ---------- reports ---------- */
app.get('/api/reports', auth, async (req, res) => {
  const days = Math.max(1, Math.min(90, +req.query.days || 7));
  let ids;
  if (req.query.classId) { const c = classOf(req.query.classId); if (!canSeeClass(req.user, c)) return bad(res, 'Not found', 404); ids = c.studentIds; }
  else ids = req.user.role === 'admin' ? S().students.map(s => s.id) : [...new Set(S().classes.filter(c => c.teacherId === req.user.id).flatMap(c => c.studentIds))];
  const since = days === 1 ? new Date().setHours(0, 0, 0, 0) : now() - days * 864e5;
  const ev = await store.queryEvents(ids, since);
  const sites = new Map(), cats = new Map(), blocked = new Map(), stu = new Map();
  for (const e of ev) {
    const s = stu.get(e.studentId) || { studentId: e.studentId, visits: 0, blocked: 0 }; stu.set(e.studentId, s);
    if (e.blocked) { s.blocked++; blocked.set(e.domain, (blocked.get(e.domain) || 0) + 1); continue; }
    s.visits++;
    const x = sites.get(e.domain) || { domain: e.domain, category: e.category, count: 0, students: new Set() };
    x.count++; x.students.add(e.studentId); sites.set(e.domain, x);
    cats.set(e.category, (cats.get(e.category) || 0) + 1);
  }
  const set = new Set(ids);
  const ps = S().passes.filter(p => set.has(p.studentId) && p.requestedAt >= since && p.status !== 'denied');
  const byDest = {}, byStu = {}; let mins = 0, done = 0;
  for (const p of ps) { byDest[p.dest] = (byDest[p.dest] || 0) + 1; byStu[p.studentId] = (byStu[p.studentId] || 0) + 1; if (p.endedAt && p.startedAt) { mins += (p.endedAt - p.startedAt) / 60e3; done++; } }
  res.json({
    days, totals: { visits: ev.filter(e => !e.blocked).length, blocked: ev.filter(e => e.blocked).length, students: ids.length, active: stu.size },
    topSites: [...sites.values()].sort((a, b) => b.count - a.count).slice(0, 25).map(x => ({ ...x, students: x.students.size })),
    categories: [...cats].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count),
    topBlocked: [...blocked].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count).slice(0, 15),
    byStudent: [...stu.values()].sort((a, b) => b.blocked - a.blocked || b.visits - a.visits),
    passes: { count: ps.length, avgMinutes: done ? Math.round(mins / done * 10) / 10 : 0,
      byDest: Object.entries(byDest).map(([dest, count]) => ({ dest, count })).sort((a, b) => b.count - a.count),
      byStudent: Object.entries(byStu).map(([studentId, count]) => ({ studentId, count })).sort((a, b) => b.count - a.count).slice(0, 15),
      overdue: ps.filter(p => p.startedAt && ((p.endedAt || now()) - p.startedAt) > p.minutes * 60e3).length }
  });
});

/* ---------- "check a site" for a policy ---------- */
app.get('/api/policies/:id/test', auth, (req, res) => {
  const p = S().policies.find(x => x.id === req.params.id);
  if (!p) return bad(res, 'Not found', 404);
  let url = String(req.query.url || '').trim(); if (!/^https?:\/\//.test(url)) url = 'https://' + url;
  const h = hostOf(url); if (!h) return bad(res, 'Enter a web address');
  const path = (h + new URL(url).pathname).replace(/\/+$/, '');
  const under = (list) => list.find(e => { const d = e.split('/')[0]; const hostOk = h === d || h.endsWith('.' + d); return hostOk && (!e.includes('/') || path.startsWith(e) || path.startsWith('www.' + e)); });
  const cat = categoryOf(h), after = afterHours(p), cats = [...new Set([...(after ? p.schedule.blockedCats : p.blockedCats), ...FIXED])];
  const flat = (() => { try { return decodeURIComponent(url.replace(/\+/g, ' ')); } catch { return url; } })().toLowerCase().replace(/[_-]/g, ' ');
  const kw = (p.keywords || []).find(k => flat.includes(k));
  let result = 'allowed', reason = 'Not blocked by any rule';
  if (FIXED.includes(cat)) { result = 'blocked'; reason = `${cat} is always blocked`; }
  else if (under(p.allow)) reason = `On the Always allow list (${under(p.allow)})`;
  else if (under(p.block)) { result = 'blocked'; reason = `On the Block list (${under(p.block)})`; }
  else if (kw) { result = 'blocked'; reason = `Contains the keyword “${kw}” (Chromebooks only)`; }
  else if (cats.includes(cat)) { result = 'blocked'; reason = `${cat} category is blocked${after ? ' after hours' : ''}`; }
  else if (p.allowOnly && !after && cat === 'Uncategorized') { result = 'blocked'; reason = 'Allow-only mode: not a known approved site'; }
  res.json({ url, host: h, category: cat, result, reason, afterHours: after });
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
    <dict>
      <key>FullScreen</key><true/>
      <key>Icon</key><data>${fs.readFileSync(path.join(PUBLIC, 'icon.png')).toString('base64')}</data>
      <key>IsRemovable</key><true/>
      <key>Label</key><string>Hall Pass</string>
      <key>URL</key><string>${xml(baseUrl(req))}/s/${token}</string>
      <key>PayloadDisplayName</key><string>Hall Pass</string>
      <key>PayloadIdentifier</key><string>org.hearth.webclip.${u2}</string>
      <key>PayloadType</key><string>com.apple.webClip.managed</string>
      <key>PayloadUUID</key><string>${crypto.randomUUID().toUpperCase()}</string>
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

function portalDevice(token) { const d = deviceFromToken(token); return d && studentOf(d.studentId) ? d : null; }
function portalState(sid) {
  const ps = S().passSettings;
  return { name: studentOf(sid).name, school: S().settings.schoolName, destinations: ps.destinations, requireApproval: ps.requireApproval,
    classes: classesFor(sid).map(c => ({ id: c.id, name: c.name })), pass: openPassOf(sid) || null,
    last: [...S().passes].reverse().find(p => p.studentId === sid) || null, used: todaysPasses(sid).length, limit: ps.dailyLimit };
}
app.get('/api/s/:token', (req, res) => { const d = portalDevice(req.params.token); if (!d) return res.status(403).json({ error: 'Not set up' }); res.json(portalState(d.studentId)); });
app.post('/api/s/:token/pass', (req, res) => {
  const d = portalDevice(req.params.token); if (!d) return res.status(403).json({ error: 'Not set up' });
  const r = startPass({ sid: d.studentId, classId: req.body?.classId, dest: req.body?.dest, byStudent: true });
  if (r.error) return bad(res, r.error);
  res.json(portalState(d.studentId));
});
app.post('/api/s/:token/back', (req, res) => {
  const d = portalDevice(req.params.token); if (!d) return res.status(403).json({ error: 'Not set up' });
  const p = openPassOf(d.studentId); if (p) endPass(p, 'student');
  res.json(portalState(d.studentId));
});
app.get('/s/:token', (req, res) => res.sendFile(path.join(PUBLIC, 'student.html')));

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
  if (monitoringOff(sid)) { l.recent = []; if (!wasOnline) emitLive(sid); return; }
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
app.post('/dns-query/:token', express.raw({ type: () => true, limit: '4kb' }), (req, res) => Buffer.isBuffer(req.body) ? handleDns(req, res, req.body) : res.status(400).end());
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
      ws.send(JSON.stringify({ type: 'pass', pass: openPassOf(ws.sid) || [...S().passes].reverse().find(p => p.studentId === ws.sid) || null }));
      emitLive(ws.sid);
      return;
    }
    if (!ws.sid) return;
    const sid = ws.sid, l = liveOf(sid);
    l.lastSeen = now();
    const quiet = monitoringOff(sid); // while Hearth is off, nothing about browsing is kept or shown
    if (quiet && (m.type === 'tabs' || m.type === 'thumb' || m.type === 'nav')) { if (l.tabs.length) { l.tabs = []; emitLive(sid); } }
    else if (m.type === 'tabs' && Array.isArray(m.tabs)) {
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
    } else if (m.type === 'passRequest') {
      const r = startPass({ sid, classId: m.classId, dest: m.dest, byStudent: true });
      if (r.error) ws.send(JSON.stringify({ type: 'passError', error: r.error }));
    } else if (m.type === 'passBack') {
      const p = openPassOf(sid); if (p) endPass(p, 'student');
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
const lastAfter = new Map();
setInterval(() => {
  for (const pol of S().policies) {
    const a = afterHours(pol);
    if (lastAfter.has(pol.id) && lastAfter.get(pol.id) !== a) pushConfig(S().students.filter(s => policyOf(s.policyId).id === pol.id).map(s => s.id));
    lastAfter.set(pol.id, a);
  }
}, 60e3);
const purge = () => store.purgeEvents(now() - S().settings.retentionDays * 864e5).catch(e => console.error(e));
setInterval(purge, 3600e3); purge();

server.listen(PORT, () => console.log(`Hearth listening on :${PORT}`));
