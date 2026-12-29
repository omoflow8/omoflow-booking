// ที่เก็บข้อมูล: ใช้ Neon (PostgreSQL) เมื่อมี DATABASE_URL, ไม่มีก็ใช้ไฟล์ในโฟลเดอร์ data (สำหรับทดลองบนเครื่อง)
const fs = require('fs');
const path = require('path');

const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

let pool = null;
if (DATABASE_URL) {
  const { Pool } = require('pg');
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
  pool = new Pool({ connectionString: DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
  pool.on('error', e => console.error('DB error', e.message));
}
// ตารางทั้งหมดอยู่ใน schema "omoflow" แยกจากตารางของแอปอื่น จึงใช้ฐานข้อมูล Neon ร่วมกับแอปอื่นได้โดยไม่ชนกัน
const SCHEMA = (process.env.DB_SCHEMA || 'omoflow').replace(/[^a-z0-9_]/gi, '') || 'omoflow';
const T = n => `"${SCHEMA}".${n}`;
const q = (sql, args) => pool.query(sql, args);

async function init() {
  if (!pool) { fs.mkdirSync(DATA_DIR, { recursive: true }); return 'file:' + DATA_DIR; }
  await q(`
    create schema if not exists "${SCHEMA}";
    create table if not exists ${T('bookings')} (
      id text primary key,
      created_at timestamptz not null,
      status text not null,
      device_id text,
      data jsonb not null
    );
    create index if not exists bookings_created_idx on ${T('bookings')} (created_at desc);
    create index if not exists bookings_device_idx on ${T('bookings')} (device_id);
    create table if not exists ${T('events')} (
      id bigserial primary key,
      ts timestamptz not null default now(),
      booking_id text,
      action text not null,
      data jsonb not null default '{}'
    );
    create index if not exists events_ts_idx on ${T('events')} (ts desc);
    create table if not exists ${T('settings')} (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now()
    );
    create table if not exists ${T('fuel_prices')} (
      id bigserial primary key,
      checked_at timestamptz not null default now(),
      fuel text not null,
      price numeric(8,2) not null,
      price_tomorrow numeric(8,2),
      note text
    );`);
  return `neon/postgres (schema ${SCHEMA})`;
}

// ---------- file helpers ----------
const fp = n => path.join(DATA_DIR, n);
function readJson(n, d) { try { return JSON.parse(fs.readFileSync(fp(n), 'utf8')); } catch { return d; } }
function writeJson(n, v) { fs.mkdirSync(DATA_DIR, { recursive: true }); const t = fp(n) + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 2)); fs.renameSync(t, fp(n)); }
function appendLine(n, v) { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(fp(n), JSON.stringify(v) + '\n'); }
function readLines(n) { try { return fs.readFileSync(fp(n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } }
const bkkDate = iso => new Date(new Date(iso).getTime() + 7 * 36e5).toISOString().slice(0, 10);

// ---------- bookings ----------
async function listBookings({ from, to, deviceId, limit } = {}) {
  if (!pool) {
    let all = readJson('bookings.json', []);
    if (deviceId) all = all.filter(b => b.deviceId === deviceId);
    if (from || to) all = all.filter(b => { const d = bkkDate(b.createdAt); return (!from || d >= from) && (!to || d <= to); });
    return limit ? all.slice(0, limit) : all;
  }
  const where = [], args = [];
  if (deviceId) { args.push(deviceId); where.push(`device_id = $${args.length}`); }
  if (from) { args.push(from); where.push(`(created_at at time zone 'Asia/Bangkok')::date >= $${args.length}::date`); }
  if (to) { args.push(to); where.push(`(created_at at time zone 'Asia/Bangkok')::date <= $${args.length}::date`); }
  const r = await q(`select data from ${T('bookings')} ${where.length ? 'where ' + where.join(' and ') : ''} order by created_at desc ${limit ? 'limit ' + Number(limit) : ''}`, args);
  return r.rows.map(x => x.data);
}
async function getBooking(id) {
  if (!pool) return readJson('bookings.json', []).find(b => b.id === id) || null;
  const r = await q(`select data from ${T('bookings')} where id = $1`, [id]);
  return r.rows[0]?.data || null;
}
async function saveBooking(b) {
  if (!pool) {
    const all = readJson('bookings.json', []); const i = all.findIndex(x => x.id === b.id);
    if (i >= 0) all[i] = b; else all.unshift(b);
    return writeJson('bookings.json', all);
  }
  await q(`insert into ${T('bookings')} (id, created_at, status, device_id, data) values ($1,$2,$3,$4,$5)
           on conflict (id) do update set status = excluded.status, data = excluded.data`,
    [b.id, b.createdAt, b.status, b.deviceId || null, b]);
}

// ---------- events (ประวัติ / log) ----------
async function addEvent(ev) {
  if (!pool) return appendLine('history.jsonl', { ts: new Date().toISOString(), ...ev });
  await q(`insert into ${T('events')} (booking_id, action, data) values ($1,$2,$3)`, [ev.id || null, ev.action, ev]);
}
async function listEvents(limit = 5000) {
  if (!pool) return readLines('history.jsonl').slice(-limit);
  const r = await q(`select ts, data from ${T('events')} order by id desc limit $1`, [limit]);
  return r.rows.reverse().map(x => ({ ts: x.ts, ...x.data }));
}

// ---------- settings ----------
async function getSetting(key, def) {
  if (!pool) { const s = readJson('settings.json', {}); return s[key] ?? def; }
  const r = await q(`select value from ${T('settings')} where key = $1`, [key]);
  return r.rows[0] ? r.rows[0].value : def;
}
async function setSetting(key, value) {
  if (!pool) { const s = readJson('settings.json', {}); s[key] = value; return writeJson('settings.json', s); }
  await q(`insert into ${T('settings')} (key, value, updated_at) values ($1,$2,now())
           on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(value)]);
}

// ---------- ราคาน้ำมัน ----------
async function addFuelPrice(rec) {
  if (!pool) return appendLine('fuel.jsonl', { checked_at: new Date().toISOString(), ...rec });
  await q(`insert into ${T('fuel_prices')} (fuel, price, price_tomorrow, note) values ($1,$2,$3,$4)`, [rec.fuel, rec.price, rec.price_tomorrow ?? null, rec.note || null]);
}
async function listFuelPrices(limit = 30) {
  if (!pool) return readLines('fuel.jsonl').slice(-limit).reverse();
  const r = await q(`select checked_at, fuel, price::float as price, price_tomorrow::float as price_tomorrow, note from ${T('fuel_prices')} order by id desc limit $1`, [limit]);
  return r.rows;
}

module.exports = { init, listBookings, getBooking, saveBooking, addEvent, listEvents, getSetting, setSetting, addFuelPrice, listFuelPrices, usingDb: !!pool };
