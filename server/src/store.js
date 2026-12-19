// Storage: Postgres when DATABASE_URL is set, otherwise JSON files in ./data (for local use).
// The school's configuration is one JSON document; browsing activity is a separate append-only table.
import fs from 'fs';
import path from 'path';
import pg from 'pg';

const EMPTY = () => ({
  settings: {}, users: [], policies: [], students: [], classes: [], requests: [], devices: [], locks: {}
});

export let state = EMPTY();
let pool = null;
let dataDir = null;
let events = []; // file mode only
let saveTimer = null;

export async function init() {
  if (process.env.DATABASE_URL) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false }
    });
    await pool.query(`CREATE TABLE IF NOT EXISTS hearth_kv (k TEXT PRIMARY KEY, v JSONB NOT NULL)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS hearth_events (
      id BIGSERIAL PRIMARY KEY, ts BIGINT NOT NULL, student_id TEXT NOT NULL,
      domain TEXT, url TEXT, title TEXT, category TEXT, blocked TEXT)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS hearth_events_st ON hearth_events (student_id, ts)`);
    const r = await pool.query(`SELECT v FROM hearth_kv WHERE k='state'`);
    if (r.rows[0]) state = { ...EMPTY(), ...r.rows[0].v };
  } else {
    dataDir = process.env.DATA_DIR || path.resolve('data');
    fs.mkdirSync(dataDir, { recursive: true });
    const f = path.join(dataDir, 'state.json');
    if (fs.existsSync(f)) state = { ...EMPTY(), ...JSON.parse(fs.readFileSync(f, 'utf8')) };
    const e = path.join(dataDir, 'events.json');
    if (fs.existsSync(e)) events = JSON.parse(fs.readFileSync(e, 'utf8'));
  }
}

export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}

async function flush() {
  try {
    if (pool) {
      await pool.query(`INSERT INTO hearth_kv (k, v) VALUES ('state', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [state]);
    } else {
      fs.writeFileSync(path.join(dataDir, 'state.json.tmp'), JSON.stringify(state));
      fs.renameSync(path.join(dataDir, 'state.json.tmp'), path.join(dataDir, 'state.json'));
    }
  } catch (err) { console.error('save failed', err); }
}

let eventsTimer = null;
export async function addEvent(ev) {
  if (pool) {
    await pool.query(`INSERT INTO hearth_events (ts, student_id, domain, url, title, category, blocked) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [ev.ts, ev.studentId, ev.domain, (ev.url || '').slice(0, 2000), (ev.title || '').slice(0, 300), ev.category, ev.blocked || null]);
  } else {
    events.push(ev);
    if (events.length > 200000) events = events.slice(-150000);
    clearTimeout(eventsTimer);
    eventsTimer = setTimeout(() => fs.writeFileSync(path.join(dataDir, 'events.json'), JSON.stringify(events)), 1000);
  }
}

export async function queryEvents(studentIds, since, until = Date.now()) {
  if (!studentIds.length) return [];
  if (pool) {
    const r = await pool.query(`SELECT ts, student_id, domain, url, title, category, blocked FROM hearth_events
      WHERE student_id = ANY($1) AND ts >= $2 AND ts <= $3 ORDER BY ts ASC LIMIT 20000`, [studentIds, since, until]);
    return r.rows.map(x => ({ ts: Number(x.ts), studentId: x.student_id, domain: x.domain, url: x.url, title: x.title, category: x.category, blocked: x.blocked }));
  }
  const set = new Set(studentIds);
  return events.filter(e => set.has(e.studentId) && e.ts >= since && e.ts <= until).slice(-20000);
}

export async function purgeEvents(before) {
  if (pool) await pool.query(`DELETE FROM hearth_events WHERE ts < $1`, [before]);
  else events = events.filter(e => e.ts >= before);
}

export async function deleteStudentEvents(studentId) {
  if (pool) await pool.query(`DELETE FROM hearth_events WHERE student_id = $1`, [studentId]);
  else events = events.filter(e => e.studentId !== studentId);
}
