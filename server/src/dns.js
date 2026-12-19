// Minimal DNS-over-HTTPS (RFC 8484) filtering resolver used for iPads.
// Parses the question, decides allow / block / SafeSearch rewrite, and forwards allowed
// queries to an upstream DoH resolver. Only A/AAAA answers are rewritten; everything else passes through.

const UPSTREAM = process.env.UPSTREAM_DOH || 'https://cloudflare-dns.com/dns-query';
const T = { A: 1, CNAME: 5, AAAA: 28, HTTPS: 65 };

export function parseQuery(buf) {
  if (buf.length < 17) throw new Error('short');
  const id = buf.readUInt16BE(0), flags = buf.readUInt16BE(2), qd = buf.readUInt16BE(4);
  if (qd < 1) throw new Error('no question');
  let off = 12; const labels = [];
  while (true) {
    const len = buf[off];
    if (len === 0) { off++; break; }
    if (len > 63 || off + len >= buf.length) throw new Error('bad name');
    labels.push(buf.toString('latin1', off + 1, off + 1 + len)); off += len + 1;
  }
  const qtype = buf.readUInt16BE(off), qclass = buf.readUInt16BE(off + 2);
  return { id, rd: flags & 0x0100, name: labels.join('.').toLowerCase(), qtype, qclass, qEnd: off + 4 };
}

function encodeName(name) {
  const parts = name.split('.').filter(Boolean);
  return Buffer.concat([...parts.map(p => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'latin1')])), Buffer.from([0])]);
}
function rr(nameBuf, type, ttl, rdata) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0); h.writeUInt16BE(1, 2); h.writeUInt32BE(ttl, 4); h.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([nameBuf, h, rdata]);
}
const QPTR = Buffer.from([0xc0, 0x0c]); // pointer to the question name

export function buildResponse(qbuf, q, answers = [], rcode = 0) {
  const h = Buffer.alloc(12);
  h.writeUInt16BE(q.id, 0);
  h.writeUInt16BE(0x8000 | 0x0080 | (q.rd ? 0x0100 : 0) | rcode, 2);
  h.writeUInt16BE(1, 4); h.writeUInt16BE(answers.length, 6);
  return Buffer.concat([h, qbuf.subarray(12, q.qEnd), ...answers]);
}

// "Blocked" answer: 0.0.0.0 / :: so apps fail fast instead of hanging.
export function blockedAnswer(qbuf, q) {
  if (q.qtype === T.A) return buildResponse(qbuf, q, [rr(QPTR, T.A, 30, Buffer.from([0, 0, 0, 0]))]);
  if (q.qtype === T.AAAA) return buildResponse(qbuf, q, [rr(QPTR, T.AAAA, 30, Buffer.alloc(16))]);
  return buildResponse(qbuf, q, []);
}

function readName(buf, off) {
  const labels = []; let jumped = false, next = off, guard = 0;
  while (guard++ < 128) {
    const len = buf[off];
    if (len === 0) { if (!jumped) next = off + 1; break; }
    if ((len & 0xc0) === 0xc0) { if (!jumped) next = off + 2; off = ((len & 0x3f) << 8) | buf[off + 1]; jumped = true; continue; }
    labels.push(buf.toString('latin1', off + 1, off + 1 + len)); off += len + 1;
  }
  return [labels.join('.'), next];
}
function addressRecords(resp) {
  const an = resp.readUInt16BE(6), qd = resp.readUInt16BE(4);
  let off = 12;
  for (let i = 0; i < qd; i++) { off = readName(resp, off)[1] + 4; }
  const out = [];
  for (let i = 0; i < an; i++) {
    off = readName(resp, off)[1];
    const type = resp.readUInt16BE(off), ttl = resp.readUInt32BE(off + 4), len = resp.readUInt16BE(off + 8);
    const rdata = resp.subarray(off + 10, off + 10 + len);
    if (type === T.A || type === T.AAAA) out.push({ type, ttl: Math.min(ttl, 300), rdata: Buffer.from(rdata) });
    off += 10 + len;
  }
  return out;
}

const cache = new Map(); // key -> { buf, exp }
async function upstream(qbuf) {
  const r = await fetch(UPSTREAM, { method: 'POST', headers: { 'Content-Type': 'application/dns-message', Accept: 'application/dns-message' }, body: qbuf, signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error('upstream ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
function minTtl(resp) { try { const a = addressRecords(resp); return a.length ? Math.min(...a.map(x => x.ttl)) : 60; } catch { return 60; } }

export async function forward(qbuf, q) {
  const key = q.name + '/' + q.qtype;
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) { const b = Buffer.from(hit.buf); b.writeUInt16BE(q.id, 0); return b; }
  const resp = await upstream(qbuf);
  if (cache.size > 20000) cache.clear();
  cache.set(key, { buf: resp, exp: Date.now() + Math.max(10, Math.min(minTtl(resp), 300)) * 1000 });
  return resp;
}

// Answer `name` as a CNAME to `target` (how Google, YouTube, Bing and DuckDuckGo SafeSearch is enforced over DNS).
export async function rewriteTo(qbuf, q, target) {
  if (q.qtype !== T.A && q.qtype !== T.AAAA) return buildResponse(qbuf, q, []);
  const sub = Buffer.concat([Buffer.from([0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]), encodeName(target), Buffer.from([0, q.qtype, 0, 1])]);
  const subQ = parseQuery(sub);
  const resp = await forward(sub, subQ);
  const tName = encodeName(target);
  const answers = [rr(QPTR, T.CNAME, 300, tName), ...addressRecords(resp).filter(a => a.type === q.qtype).map(a => rr(tName, a.type, a.ttl, a.rdata))];
  return buildResponse(qbuf, q, answers);
}

export const SAFE_TARGETS = [
  [['google.com', 'www.google.com'], 'forcesafesearch.google.com'],
  [['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtubei.googleapis.com', 'youtube.googleapis.com', 'www.youtube-nocookie.com'], 'restrict.youtube.com'],
  [['bing.com', 'www.bing.com'], 'strict.bing.com'],
  [['duckduckgo.com', 'www.duckduckgo.com', 'start.duckduckgo.com'], 'safe.duckduckgo.com']
];
export function safeTarget(name, safeSearch, youtube = 'moderate') {
  for (const [names, t] of SAFE_TARGETS) if (names.includes(name)) {
    if (t === 'restrict.youtube.com') return youtube === 'strict' ? 'restrict.youtube.com' : youtube === 'moderate' ? 'restrictmoderate.youtube.com' : null;
    return safeSearch ? t : null;
  }
  return null;
}

// Domains an iPad needs even when everything else is blocked (Class focus or paused internet).
export const APPLE_ESSENTIAL = ['apple.com', 'icloud.com', 'icloud-content.com', 'apple-dns.net', 'mzstatic.com', 'cdn-apple.com',
  'aaplimg.com', 'apple-cloudkit.com', 'apple-livephotoskit.com', 'itunes.com', 'safebrowsing.apple', 'apple-mapkit.com'];
// Shared content hosts many school sites load from; allowed during Class focus so focus sites still work.
export const FOCUS_SUPPORT = ['gstatic.com', 'googleapis.com', 'googleusercontent.com', 'ggpht.com', 'accounts.google.com',
  'login.microsoftonline.com', 'microsoftonline.com', 'msauth.net', 'msftauth.net', 'cloudflare.com', 'jsdelivr.net', 'cloudfront.net', 'akamaihd.net'];

export { T };
