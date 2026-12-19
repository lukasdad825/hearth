// Hearth student extension (Manifest V3 service worker).
// Connects to the school's Hearth server, applies the filter with declarativeNetRequest,
// reports open tabs and visited sites, and carries out teacher commands.
'use strict';

const RULE = { LOCK: 1, BLOCK_ALL: 2, BLOCK: 3, ALLOW: 4, RISK: 5, G_OK: 10, G_FIX: 11, B_OK: 12, B_FIX: 13, D_OK: 14, D_FIX: 15, YT: 16, PATH_BLOCK: 100, PATH_ALLOW: 300, KEYWORD: 500 };
const RISKY_FILES = /\.(exe|msi|apk|dmg|pkg|bat|cmd|scr|jar|vbs|ps1|crx|iso|torrent|appx|msix)$/i;
const reEsc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ESSENTIAL = ['accounts.google.com', 'accounts.youtube.com', 'login.microsoftonline.com'];
let ws = null, cfg = null, connecting = false, thumbTimer = null, tabsTimer = null, lastNav = {}, lastThumbSize = 0;

/* ---------- settings ---------- */
async function settings() {
  const managed = await chrome.storage.managed.get(['serverUrl', 'enrollCode']).catch(() => ({}));
  const local = await chrome.storage.local.get(['serverUrl', 'enrollCode', 'token', 'tokenServer']);
  return {
    serverUrl: (managed.serverUrl || local.serverUrl || '').replace(/\/+$/, ''),
    enrollCode: managed.enrollCode || local.enrollCode || '',
    managed: !!managed.serverUrl,
    token: local.tokenServer === (managed.serverUrl || local.serverUrl || '').replace(/\/+$/, '') ? local.token : null
  };
}
async function status(s) { await chrome.storage.local.set({ status: s }); }

async function enroll(st) {
  const info = await chrome.identity.getProfileUserInfo({ accountStatus: 'ANY' }).catch(() => ({}));
  // Test-only override: ignored whenever the school manages the extension through policy.
  if (!info.email && !st.managed) info.email = (await chrome.storage.local.get('devEmail')).devEmail;
  if (!info.email) { await status('Sign in to Chrome with your school account.'); return null; }
  const r = await fetch(st.serverUrl + '/api/device/enroll', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: st.enrollCode, email: info.email })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { await status(j.error || 'Could not join the school server.'); return null; }
  await chrome.storage.local.set({ token: j.token, tokenServer: st.serverUrl, email: info.email });
  return j.token;
}

/* ---------- connection ---------- */
async function connect() {
  if (connecting || (ws && ws.readyState <= 1)) return;
  connecting = true;
  try {
    const st = await settings();
    if (!st.serverUrl || !st.enrollCode) { await status('Not set up yet. Your school installs this automatically.'); return; }
    const token = st.token || await enroll(st);
    if (!token) return;
    ws = new WebSocket(st.serverUrl.replace(/^http/, 'ws') + '/ws');
    ws.onopen = () => { ws.send(JSON.stringify({ type: 'hello', token })); status('Connected'); sendTabs(); };
    ws.onmessage = e => handle(JSON.parse(e.data));
    ws.onclose = () => { ws = null; stopThumbs(); status('Reconnecting…'); setTimeout(connect, 5000); };
    ws.onerror = () => {};
  } catch (err) {
    await status('Can’t reach the school server.');
  } finally { connecting = false; }
}
const send = m => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

async function handle(m) {
  if (m.type === 'config') return applyConfig(m.config);
  if (m.type === 'pass') { await chrome.storage.local.set({ pass: m.pass, passError: null }); updateBadge(); return; }
  if (m.type === 'passError') { await chrome.storage.local.set({ passError: m.error }); return; }
  if (m.type === 'reenroll') { await chrome.storage.local.remove(['token']); ws?.close(); return; }
  if (m.type === 'cmd') {
    if (m.cmd === 'push' && /^https?:\/\//.test(m.url)) {
      const win = await chrome.windows.getLastFocused().catch(() => null);
      await chrome.tabs.create({ url: m.url, active: true, ...(win ? { windowId: win.id } : {}) });
    } else if (m.cmd === 'close' && m.tabId) {
      await chrome.tabs.remove(m.tabId).catch(() => {});
    } else if (m.cmd === 'closeAll') {
      const tabs = await chrome.tabs.query({});
      const web = tabs.filter(t => /^https?:|^chrome-extension:/.test(t.url || t.pendingUrl || ''));
      if (web.length && web.length === tabs.length) await chrome.tabs.create({ active: true });
      await chrome.tabs.remove(web.map(t => t.id)).catch(() => {});
    }
    sendTabs();
  }
}

/* ---------- filtering ---------- */
async function applyConfig(c) {
  const wasLocked = cfg?.mode === 'lock';
  cfg = c;
  await chrome.storage.local.set({ cfg: c });
  const blockedPage = chrome.runtime.getURL('blocked.html');
  const rules = [];
  const redirectTo = { type: 'redirect', redirect: { regexSubstitution: blockedPage + '#\\0' } };
  const main = ['main_frame'];

  if (c.mode === 'lock') {
    rules.push({ id: RULE.LOCK, priority: 100, action: { type: 'redirect', redirect: { extensionPath: '/lock.html' } }, condition: { regexFilter: '^https?://', resourceTypes: main } });
  }
  if (['filter', 'focus', 'lock', 'allowonly'].includes(c.mode)) {
    if (c.riskDomains?.length) rules.push({ id: RULE.RISK, priority: 50, action: redirectTo, condition: { regexFilter: '^https?://.*', requestDomains: c.riskDomains, resourceTypes: main } });
    if (c.mode === 'focus' || c.mode === 'allowonly') {
      const ok = c.mode === 'focus' ? c.focusDomains : c.allowOnlyDomains;
      rules.push({ id: RULE.BLOCK_ALL, priority: 10, action: redirectTo, condition: { regexFilter: '^https?://.*', resourceTypes: main } });
      rules.push({ id: RULE.ALLOW, priority: 20, action: { type: 'allow' }, condition: { requestDomains: [...ok, ...ESSENTIAL], resourceTypes: main } });
    } else {
      if (c.blockDomains?.length) rules.push({ id: RULE.BLOCK, priority: 10, action: redirectTo, condition: { regexFilter: '^https?://.*', requestDomains: c.blockDomains, resourceTypes: main } });
      if (c.allowDomains?.length) rules.push({ id: RULE.ALLOW, priority: 20, action: { type: 'allow' }, condition: { requestDomains: c.allowDomains, resourceTypes: main } });
    }
    // Path rules (e.g. youtube.com/shorts) and keywords, Chromebook-only refinements
    (c.blockPaths || []).slice(0, 150).forEach((e, i) => { const [d, ...rest] = e.split('/');
      rules.push({ id: RULE.PATH_BLOCK + i, priority: 25, action: redirectTo, condition: { regexFilter: `^https?://([^/]*\\.)?${reEsc(d)}/${reEsc(rest.join('/'))}([/?#].*)?$`, isUrlFilterCaseSensitive: false, resourceTypes: main } }); });
    (c.allowPaths || []).slice(0, 150).forEach((e, i) => { const [d, ...rest] = e.split('/');
      rules.push({ id: RULE.PATH_ALLOW + i, priority: 30, action: { type: 'allow' }, condition: { regexFilter: `^https?://([^/]*\\.)?${reEsc(d)}/${reEsc(rest.join('/'))}([/?#].*)?$`, isUrlFilterCaseSensitive: false, resourceTypes: main } }); });
    if (c.mode !== 'lock') (c.keywords || []).slice(0, 100).forEach((k, i) => {
      rules.push({ id: RULE.KEYWORD + i, priority: 60, action: redirectTo, condition: { regexFilter: '^https?://.*' + k.split(/\s+/).map(reEsc).join('(\\+|%20|-|_| )') + '.*', isUrlFilterCaseSensitive: false, resourceTypes: main } }); });
    const reachYT = c.mode === 'filter' ? !c.blockDomains.includes('youtube.com') : c.mode === 'focus' ? c.focusDomains.some(f => f === 'youtube.com') : c.mode === 'allowonly' ? c.allowOnlyDomains.includes('youtube.com') : false;
    if (c.youtube && c.youtube !== 'off' && reachYT) rules.push({ id: RULE.YT, priority: 45, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'YouTube-Restrict', operation: 'set', value: c.youtube === 'strict' ? 'Strict' : 'Moderate' }] },
      condition: { requestDomains: ['youtube.com', 'youtube-nocookie.com', 'youtubei.googleapis.com'], resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest'] } });
    if (c.safeSearch) {
      const reachable = d => c.mode === 'focus' ? c.focusDomains.some(f => d === f || d.endsWith('.' + f)) : c.mode === 'allowonly' ? c.allowOnlyDomains.includes(d) : !c.blockDomains.includes(d);
      const ss = (okId, fixId, domain, path, key, value) => {
        if (!reachable(domain)) return;
        rules.push({ id: okId, priority: 41, action: { type: 'allow' }, condition: { regexFilter: `[?&]${key}=${value}(&|$)`, requestDomains: [domain], resourceTypes: main } });
        rules.push({ id: fixId, priority: 40, action: { type: 'redirect', redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key, value }] } } } }, condition: { urlFilter: path, requestDomains: [domain], resourceTypes: main } });
      };
      ss(RULE.G_OK, RULE.G_FIX, 'google.com', '/search?', 'safe', 'active');
      ss(RULE.B_OK, RULE.B_FIX, 'bing.com', '/search?', 'adlt', 'strict');
      ss(RULE.D_OK, RULE.D_FIX, 'duckduckgo.com', '/?', 'kp', '1');
    }
  }
  const old = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old.map(r => r.id), addRules: rules });

  await updateBadge();
  if (c.monitor === false) { stopThumbs(); send({ type: 'tabs', tabs: [] }); }
  if (c.mode === 'lock' && !wasLocked) await lockOpenTabs();
  if (c.mode !== 'lock' && wasLocked) await unlockTabs();
  await enforceOnOpenTabs();
  c.watch && c.monitor !== false ? startThumbs() : stopThumbs();
}

async function updateBadge() {
  const c = cfg || {}; const { pass } = await chrome.storage.local.get('pass');
  const off = c.mode === 'off', onPass = pass && pass.status === 'active';
  await chrome.action.setIcon({ path: { 16: `icons/${off ? 'off' : 'icon'}16.png`, 32: `icons/${off ? 'off' : 'icon'}32.png` } });
  await chrome.action.setBadgeText({ text: onPass ? 'PASS' : off ? 'OFF' : c.mode === 'lock' ? 'LOCK' : c.mode === 'focus' ? 'FOCUS' : '' });
  await chrome.action.setBadgeBackgroundColor({ color: onPass ? '#43b08f' : off ? '#9aa3b4' : c.mode === 'lock' ? '#f6a272' : '#3d9cf5' });
  await chrome.action.setTitle({ title: `Managed by Hearth${c.school ? ' · ' + c.school : ''}${off ? ' (Hearth is off for ' + c.offClass + ')' : ''}` });
}

// Lock: send each window's active web tab to the lock page, remembering where it was.
async function lockOpenTabs() {
  const tabs = await chrome.tabs.query({ active: true });
  const saved = {};
  for (const t of tabs) if (/^https?:/.test(t.url || '')) { saved[t.id] = t.url; await chrome.tabs.update(t.id, { url: chrome.runtime.getURL('lock.html') }).catch(() => {}); }
  await chrome.storage.local.set({ lockedFrom: saved });
}
async function unlockTabs() {
  const { lockedFrom = {} } = await chrome.storage.local.get('lockedFrom');
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) if ((t.url || '').startsWith(chrome.runtime.getURL('lock.html'))) {
    const back = lockedFrom[t.id];
    back ? chrome.tabs.update(t.id, { url: back }).catch(() => {}) : chrome.tabs.remove(t.id).catch(() => {});
  }
  await chrome.storage.local.set({ lockedFrom: {} });
}
// After a rule change, reload any open tab that is now blocked (or no longer blocked).
async function enforceOnOpenTabs() {
  const tabs = await chrome.tabs.query({});
  const blockedPage = chrome.runtime.getURL('blocked.html');
  for (const t of tabs) {
    const url = t.url || '';
    if (url.startsWith(blockedPage)) {
      const orig = decodeURIComponent(url.split('#').slice(1).join('#'));
      if (orig && !reasonFor(orig)) chrome.tabs.update(t.id, { url: orig }).catch(() => {});
    } else if (/^https?:/.test(url) && reasonFor(url)) {
      chrome.tabs.update(t.id, { url: blockedPage + '#' + url }).catch(() => {});
    }
  }
}

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } }
const under = (h, list) => (list || []).some(d => h === d || h.endsWith('.' + d));
// Why a URL is blocked under the current config, or null.
function reasonFor(url) {
  if (!cfg || cfg.mode === 'off' || cfg.mode === 'unassigned') return null;
  const h = hostOf(url); if (!h) return null;
  if (under(h, cfg.riskDomains)) return categoryOf(h) || 'Blocked';
  if (cfg.mode === 'focus') return under(h, [...cfg.focusDomains, ...ESSENTIAL]) ? null : 'Class focus';
  const pathHit = list => (list || []).some(e => { const [d, ...r] = e.split('/'); let u; try { u = new URL(url); } catch { return false; }
    return under(h, [d]) && (u.pathname.toLowerCase() + '/').startsWith('/' + r.join('/').toLowerCase() + '/'); });
  if (pathHit(cfg.allowPaths)) return null;
  if (pathHit(cfg.blockPaths)) return 'Blocked page';
  if (cfg.mode === 'allowonly') return under(h, [...cfg.allowOnlyDomains, ...ESSENTIAL]) ? null : 'Not on the approved list';
  if (under(h, cfg.allowDomains)) return null;
  const dec = (() => { try { return decodeURIComponent(url).toLowerCase(); } catch { return url.toLowerCase(); } })();
  const kw = (cfg.keywords || []).find(k => dec.replace(/%20|[+_-]/g, ' ').includes(k));
  if (kw) return 'Keyword';
  if (under(h, cfg.blockDomains)) return categoryOf(h) || 'Blocked site';
  return null;
}
function categoryOf(h) {
  for (const [cat, list] of Object.entries(cfg?.categories || {})) if (under(h, list)) return cat;
  return null;
}

/* ---------- reporting ---------- */
async function sendTabs() {
  clearTimeout(tabsTimer);
  tabsTimer = setTimeout(async () => {
    if (cfg?.monitor === false) return send({ type: 'tabs', tabs: [] });
    const [tabs, win] = await Promise.all([chrome.tabs.query({}), chrome.windows.getLastFocused().catch(() => null)]);
    const blockedPage = chrome.runtime.getURL('blocked.html');
    send({ type: 'tabs', tabs: tabs.filter(t => !(t.url || '').startsWith('chrome://') || t.active).map(t => {
      const url = t.url || t.pendingUrl || '';
      const blocked = url.startsWith(blockedPage) ? decodeURIComponent(url.split('#').slice(1).join('#')) : null;
      return { id: t.id, url: blocked || url, title: blocked ? 'Blocked' : t.title, active: t.active && (!win || t.windowId === win.id), blocked };
    }) });
  }, 600);
}
chrome.tabs.onUpdated.addListener((id, ch) => { if (ch.url || ch.title || ch.status === 'complete') sendTabs(); });
chrome.tabs.onRemoved.addListener(sendTabs);
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  sendTabs();
  if (cfg?.mode === 'lock') {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t && /^https?:/.test(t.url || '')) {
      const { lockedFrom = {} } = await chrome.storage.local.get('lockedFrom');
      lockedFrom[t.id] = t.url; await chrome.storage.local.set({ lockedFrom });
      chrome.tabs.update(tabId, { url: chrome.runtime.getURL('lock.html') }).catch(() => {});
    }
  }
});
chrome.windows.onFocusChanged.addListener(sendTabs);
chrome.webNavigation.onCompleted.addListener(async d => {
  if (d.frameId !== 0 || !/^https?:/.test(d.url) || cfg?.monitor === false) return;
  const key = d.tabId + d.url;
  if (lastNav[key] && Date.now() - lastNav[key] < 5000) return;
  lastNav[key] = Date.now();
  const t = await chrome.tabs.get(d.tabId).catch(() => null);
  send({ type: 'nav', url: d.url, title: t?.title || '' });
});

/* ---------- screen pictures (only while a teacher has the class open) ---------- */
function startThumbs() { if (!thumbTimer) { thumbTimer = setInterval(captureThumb, 8000); captureThumb(); } }
function stopThumbs() { clearInterval(thumbTimer); thumbTimer = null; lastThumbSize = 0; }
async function captureThumb() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    const dataUrl = await chrome.tabs.captureVisibleTab(win.id, { format: 'jpeg', quality: 60 });
    const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
    const w = 420, h = Math.round(bmp.height * w / bmp.width); // small pictures keep the free hosting tier's bandwidth low
    const cv = new OffscreenCanvas(w, h);
    cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
    const blob = await cv.convertToBlob({ type: 'image/jpeg', quality: 0.5 });
    if (blob.size === lastThumbSize) return; // screen unchanged
    lastThumbSize = blob.size;
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    send({ type: 'thumb', data: 'data:image/jpeg;base64,' + btoa(bin) });
  } catch { /* chrome:// pages and minimized windows can't be captured */ }
}

/* ---------- messages from extension pages ---------- */
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.type === 'blockedHit') {
    const reason = reasonFor(m.url) || 'Blocked';
    if (cfg?.monitor !== false) send({ type: 'nav', url: m.url, title: 'Blocked', blocked: reason });
    sendTabs();
    reply({ reason, policy: cfg?.policyName, school: cfg?.school, focusClass: cfg?.focusClass, message: cfg?.blockMessage, afterHours: cfg?.afterHours });
  } else if (m.type === 'passRequest') {
    chrome.storage.local.set({ passError: null });
    send({ type: 'passRequest', dest: m.dest, classId: m.classId }); reply({ ok: !!ws && ws.readyState === 1 });
  } else if (m.type === 'passBack') {
    send({ type: 'passBack' }); reply({ ok: true });
  } else if (m.type === 'request') {
    send({ type: 'request', url: m.url, reason: m.reason });
    reply({ ok: !!ws && ws.readyState === 1 });
  } else if (m.type === 'reconnect') {
    chrome.storage.local.remove(['token']).then(() => { ws?.close(); connect(); reply({ ok: true }); });
    return true;
  }
});

/* ---------- risky downloads ---------- */
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (cfg?.blockDownloads && cfg.mode !== 'off' && (RISKY_FILES.test(item.filename || '') || RISKY_FILES.test(new URL(item.finalUrl || item.url).pathname))) {
    chrome.downloads.cancel(item.id).then(() => chrome.downloads.erase({ id: item.id })).catch(() => {});
    if (cfg.monitor !== false) send({ type: 'nav', url: item.finalUrl || item.url, title: 'Download: ' + (item.filename || ''), blocked: 'Download blocked' });
    return;
  }
  suggest();
});

/* ---------- lifecycle ---------- */
chrome.runtime.onInstalled.addListener(d => {
  chrome.alarms.create('tick', { periodInMinutes: 0.5 });
  if (d.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('notice.html') });
  connect();
});
chrome.runtime.onStartup.addListener(() => { chrome.alarms.create('tick', { periodInMinutes: 0.5 }); connect(); });
chrome.alarms.onAlarm.addListener(() => { connect(); send({ type: 'ping' }); });
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'managed' || (area === 'local' && (ch.serverUrl || ch.enrollCode))) { ws?.close(); connect(); } });
setInterval(() => send({ type: 'ping' }), 20000); // keeps the service worker and socket alive
chrome.storage.local.get('cfg').then(({ cfg: c }) => { if (c) cfg = c; connect(); });
