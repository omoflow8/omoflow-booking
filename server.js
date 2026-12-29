// Omo Flow Booking — server (Node 18+)
// แอป PWA + API การจอง + Longdo Map + ฐานข้อมูล Neon + ราคาตามน้ำมันดีเซลบางจาก + แจ้งเตือน LINE
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

loadEnv(path.join(__dirname, '.env'));
const store = require('./store');

const PORT = process.env.PORT || 3000;
const LINE_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const LINE_SECRET = process.env.LINE_CHANNEL_SECRET || '';
const LINE_ADMIN_TO = (process.env.LINE_ADMIN_TO || '').split(',').map(s => s.trim()).filter(Boolean);
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
const CRON_SECRET = process.env.CRON_SECRET || '';
// Longdo Map (ฟรี ขอคีย์ที่ https://map.longdo.com/api) — คีย์เดียวใช้ทั้งแสดงแผนที่และค้นหา/คำนวณเส้นทาง
const LONGDO_KEY = process.env.LONGDO_MAP_KEY || '';
const LONGDO_BROWSER_KEY = process.env.LONGDO_BROWSER_KEY || LONGDO_KEY;
// ราคาน้ำมันบางจาก
const FUEL_API = process.env.FUEL_API_URL || 'https://oil-price.bangchak.co.th/ApiOilPrice2/th';
const FUEL_CHECK_HOURS = Number(process.env.FUEL_CHECK_HOURS || 3);
const PUBLIC = path.join(__dirname, 'public');
const WEB_FILES = new Set(['index.html', 'admin.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png']);

// ---------- ค่าเริ่มต้นของอัตราค่าขนส่ง (แก้ได้ในหน้าแอดมิน แท็บ "ราคา") ----------
const DEFAULT_RATES = {
  vehicles: {
    pickup:     { name: 'รถกระบะ',              base: 350,  perKm: 12, helper: 300, kmPerL: 11 },
    pickup_box: { name: 'กระบะตู้ทึบ',           base: 400,  perKm: 13, helper: 300, kmPerL: 10 },
    truck4:     { name: 'รถ 4 ล้อใหญ่',           base: 800,  perKm: 18, helper: 400, kmPerL: 7 },
    truck6:     { name: 'รถ 6 ล้อ',               base: 1600, perKm: 25, helper: 500, kmPerL: 5 },
    truck10:    { name: 'รถ 10 ล้อ',              base: 3500, perKm: 35, helper: 600, kmPerL: 3.5 },
    cold:       { name: 'รถเย็น (กระบะตู้เย็น)',   base: 700,  perKm: 16, helper: 300, kmPerL: 8 },
  },
  extras: { loading: 150, pod: 50, extraStop: 100 },
  // fuel.refPrice = ราคาดีเซลตอนที่ตั้งราคาต่อ กม. ชุดปัจจุบัน, step = เปลี่ยนทุกกี่บาทให้แจ้งเตือน
  fuel: { name: 'ไฮดีเซล S', refPrice: null, step: 2.5, round: 0.25 },
};
const STATUS = {
  pending: 'รอยืนยัน', confirmed: 'ยืนยันแล้ว', assigned: 'ได้คนขับแล้ว',
  picking: 'กำลังไปรับของ', delivering: 'กำลังจัดส่ง', done: 'ส่งสำเร็จ', cancelled: 'ยกเลิก',
};

async function getRates() {
  const r = await store.getSetting('rates', null);
  if (!r) return structuredClone(DEFAULT_RATES);
  // เรียงประเภทรถตามลำดับเดิมเสมอ (ฐานข้อมูล jsonb ไม่รักษาลำดับ key)
  const vehicles = {};
  for (const k of Object.keys(DEFAULT_RATES.vehicles)) vehicles[k] = { ...DEFAULT_RATES.vehicles[k], ...(r.vehicles?.[k] || {}) };
  for (const k of Object.keys(r.vehicles || {})) vehicles[k] ||= r.vehicles[k];
  return { ...structuredClone(DEFAULT_RATES), ...r, vehicles, extras: { ...DEFAULT_RATES.extras, ...(r.extras || {}) },
    fuel: { ...DEFAULT_RATES.fuel, ...(r.fuel || {}) } };
}

function quote(b, rates) {
  const v = rates.vehicles[b.vehicle];
  if (!v) throw new Error('ประเภทรถไม่ถูกต้อง');
  const km = Math.max(0, Number(b.distanceKm) || 0);
  const stops = Math.max(1, (b.drops || []).length);
  const E = rates.extras;
  const lines = [
    ['ค่าเริ่มต้น ' + v.name, v.base],
    [`ระยะทาง ${km.toFixed(1)} กม. × ${v.perKm}`, Math.round(km * v.perKm)],
  ];
  if (stops > 1) lines.push([`จุดส่งเพิ่ม ${stops - 1} จุด`, (stops - 1) * E.extraStop]);
  if (b.extras?.loading) lines.push(['คนขับช่วยยกของขึ้น-ลง', E.loading]);
  if (b.extras?.helpers) lines.push([`ผู้ช่วยยกของ ${b.extras.helpers} คน`, b.extras.helpers * v.helper]);
  if (b.extras?.pod) lines.push(['ส่งคืนเอกสาร (POD)', E.pod]);
  return { lines, total: lines.reduce((s, l) => s + l[1], 0), perKm: v.perKm, fuelRef: rates.fuel.refPrice };
}

// ---------- LINE ----------
async function linePush(to, text) {
  if (!LINE_TOKEN || !to) { console.log('[LINE ปิดอยู่]', to || '-', '\n' + text); return; }
  try {
    const r = await fetch('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LINE_TOKEN },
      body: JSON.stringify({ to, messages: [{ type: 'text', text: text.slice(0, 4900) }] }),
    });
    if (!r.ok) console.error('LINE push error', r.status, await r.text());
  } catch (e) { console.error('LINE push failed', e.message); }
}
const notifyAdmins = text => LINE_ADMIN_TO.length ? Promise.all(LINE_ADMIN_TO.map(t => linePush(t, text))) : linePush('', text);

const bkkTime = iso => iso ? new Date(iso).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' }) : '';
const bkkDate = iso => new Date(new Date(iso).getTime() + 7 * 36e5).toISOString().slice(0, 10);
function mapsLink(b) {
  const pts = [b.pickupLoc, ...(b.dropLocs || [])];
  if (pts.length < 2 || pts.some(p => !p)) return '';
  const s = p => `${p.lat},${p.lng}`;
  const mid = pts.slice(1, -1).map(s).join('|');
  return `https://www.google.com/maps/dir/?api=1&origin=${s(pts[0])}&destination=${s(pts.at(-1))}${mid ? '&waypoints=' + encodeURIComponent(mid) : ''}&travelmode=driving`;
}
function bookingText(b, head, rates) {
  const link = mapsLink(b);
  return [
    head,
    `เลขที่: ${b.id}`,
    `สถานะ: ${STATUS[b.status]}`,
    `รถ: ${rates.vehicles[b.vehicle]?.name || b.vehicle}`,
    `รับของ: ${b.pickup}`,
    ...b.drops.map((d, i) => `ส่งจุด ${i + 1}: ${d}`),
    `ระยะทาง: ${b.distanceKm} กม.${b.durationMin ? ` (~${b.durationMin} นาที)` : ''}`,
    `เวลา: ${b.when === 'now' ? 'ด่วน (เร็วที่สุด)' : bkkTime(b.when)}`,
    `ผู้ติดต่อ: ${b.contact.name} ${b.contact.phone}`,
    b.driver ? `คนขับ: ${b.driver}${b.plate ? ' (' + b.plate + ')' : ''}` : '',
    b.finalPrice != null ? `ราคา: ${b.finalPrice.toLocaleString()} บาท` : `ราคาประเมิน: ${b.quote.total.toLocaleString()} บาท`,
    b.note ? `หมายเหตุ: ${b.note}` : '',
    link ? `เส้นทาง: ${link}` : '',
  ].filter(Boolean).join('\n');
}
async function notify(b, head) {
  const text = bookingText(b, head, await getRates());
  const targets = new Set([...LINE_ADMIN_TO, b.lineUserId].filter(Boolean));
  if (!targets.size) return linePush('', text);
  await Promise.all([...targets].map(t => linePush(t, text)));
}

// ---------- Longdo Map (เรียกจากเซิร์ฟเวอร์) ----------
const LD = {
  search: process.env.LONGDO_SEARCH_URL || 'https://search.longdo.com',
  api: process.env.LONGDO_API_URL || 'https://api.longdo.com',
};
async function ldFetch(url) {
  const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(LONGDO_KEY));
  const t = await r.text();
  if (!r.ok) throw new Error('Longdo ' + r.status + ': ' + t.slice(0, 120));
  try { return JSON.parse(t); } catch { throw new Error('Longdo ตอบกลับไม่ใช่ JSON: ' + t.slice(0, 120)); }
}
const qs = o => Object.entries(o).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
// ค้นหาสถานที่ (ชื่อร้าน, ถนน, ตำบล ฯลฯ) — คืนพิกัดมาด้วยเลย
async function ldSearch(keyword, limit = 6, near) {
  const j = await ldFetch(`${LD.search}/mapsearch/json/search?` + qs({ keyword, limit, locale: 'th', lon: near?.lng, lat: near?.lat }));
  return (j.data || []).filter(d => isFinite(d.lat) && isFinite(d.lon)).map(d => ({
    id: d.id, lat: +d.lat, lng: +d.lon,
    text: [d.name, d.address].filter(Boolean).join(' · '),
  }));
}
// แปลงที่อยู่เป็นพิกัด (กรณีพิมพ์ที่อยู่เต็ม)
async function ldGeocode(text) {
  const j = await ldFetch(`${LD.search}/addresslookup/api/addr/geocoding?` + qs({ text }));
  const p = Array.isArray(j) ? j.find(x => x.point?.[0]) : null;
  return p ? { lat: +p.point[0].lat, lng: +p.point[0].lon, text } : null;
}
// พิกัด → ที่อยู่
async function ldReverse(lat, lng) {
  const a = await ldFetch(`${LD.api}/map/services/address?` + qs({ lon: lng, lat, locale: 'th', noelevation: 1 }));
  const text = [a.aoi, a.house_num, a.road, a.subdistrict, a.district, a.province, a.postcode].filter(Boolean).join(' ');
  return { lat, lng, text: text || `${lat.toFixed(5)}, ${lng.toFixed(5)}` };
}
// ดึงพิกัดเส้นทางจาก GeoJSON (รองรับ FeatureCollection / Feature / LineString / MultiLineString)
function lineCoords(g, out = []) {
  if (!g) return out;
  if (Array.isArray(g)) { g.forEach(x => lineCoords(x, out)); return out; }
  if (g.type === 'FeatureCollection') return lineCoords(g.features, out);
  if (g.type === 'Feature') return lineCoords(g.geometry, out);
  if (g.type === 'LineString') g.coordinates.forEach(c => out.push(c));
  if (g.type === 'MultiLineString') g.coordinates.forEach(l => l.forEach(c => out.push(c)));
  if (g.type === 'GeometryCollection') return lineCoords(g.geometries, out);
  return out;
}
const thin = (arr, max) => arr.length <= max ? arr : arr.filter((_, i) => i % Math.ceil(arr.length / max) === 0 || i === arr.length - 1);
// คำนวณระยะทางขับรถจริง: Longdo คำนวณทีละช่วง (จุดรับ→ส่ง1→ส่ง2…) แล้วรวมกัน
async function computeRoute(points, withPath = false) {
  let meters = 0, secs = 0; const path = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const p = qs({ flon: a.lng, flat: a.lat, tlon: b.lng, tlat: b.lat, mode: 'c', locale: 'th' }); // c = เส้นทางเร็วสุด ไม่คิดรถติด (ราคาคงที่)
    const j = await ldFetch(`${LD.api}/RouteService/json/route/guide?${p}`);
    const r = j.data?.[0];
    if (!r || !isFinite(r.distance)) throw new Error('หาเส้นทางไม่พบ');
    meters += Number(r.distance); secs += Number(r.interval) || 0;
    if (withPath) {
      try { lineCoords(await ldFetch(`${LD.api}/RouteService/geojson/route?${p}`)).forEach(c => path.push([+c[1], +c[0]])); }
      catch (e) { path.push([a.lat, a.lng], [b.lat, b.lng]); }
    }
  }
  return { km: Math.round(meters / 100) / 10, minutes: Math.round(secs / 60), path: thin(path, 1500) };
}
const validPt = p => p && isFinite(p.lat) && isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;

// ---------- ราคาน้ำมันดีเซลบางจาก ----------
async function fetchDiesel(name) {
  const r = await fetch(FUEL_API, { headers: { 'User-Agent': 'Mozilla/5.0 (OmoFlowBooking)', Accept: 'application/json' } });
  if (!r.ok) throw new Error('บางจากตอบกลับ ' + r.status);
  const j = await r.json();
  const list = JSON.parse(j?.[0]?.OilList || '[]');
  const oil = list.find(o => o.OilName.replace(/\s/g, '') === name.replace(/\s/g, ''));
  if (!oil) throw new Error(`ไม่พบน้ำมัน "${name}" (มี: ${list.map(o => o.OilName).join(', ')})`);
  return { fuel: oil.OilName, price: Number(oil.PriceToday), tomorrow: Number(oil.PriceTomorrow), effective: j[0].OilRemark2 || '' };
}
const roundTo = (x, s) => Math.round(x / s) * s;
// ราคาที่แนะนำ: ต้นทุนน้ำมันต่อ กม. ที่เปลี่ยน = (ราคาใหม่ - ราคาอ้างอิง) / อัตราสิ้นเปลือง (กม./ลิตร)
function suggestRates(rates, price) {
  const ref = rates.fuel.refPrice, out = {};
  for (const [k, v] of Object.entries(rates.vehicles)) {
    const delta = ref ? (price - ref) / (v.kmPerL || 1) : 0;
    out[k] = { name: v.name, perKm: v.perKm, delta: Math.round(delta * 100) / 100,
      suggested: Math.max(0, Math.round(roundTo(v.perKm + delta, rates.fuel.round || 0.25) * 100) / 100) };
  }
  return out;
}
let fuelChecking = null;
function checkFuel(source = 'auto') {
  if (fuelChecking) return fuelChecking;
  fuelChecking = (async () => {
    const rates = await getRates();
    const state = await store.getSetting('fuelState', { lastPrice: null, alertStep: 0 });
    const f = await fetchDiesel(rates.fuel.name);
    state.lastCheckedAt = new Date().toISOString(); state.lastError = null;
    if (f.price !== state.lastPrice || f.tomorrow !== state.lastTomorrow) {
      await store.addFuelPrice({ fuel: f.fuel, price: f.price, price_tomorrow: f.tomorrow, note: f.effective });
      await store.addEvent({ action: 'fuel_price', fuel: f.fuel, price: f.price, tomorrow: f.tomorrow, from: state.lastPrice });
    }
    state.lastPrice = f.price; state.lastTomorrow = f.tomorrow; state.effective = f.effective; state.fuel = f.fuel;
    if (rates.fuel.refPrice == null) { // ครั้งแรก: ใช้ราคาวันนี้เป็นราคาอ้างอิง
      rates.fuel.refPrice = f.price; await store.setSetting('rates', rates);
      await store.addEvent({ action: 'fuel_ref_set', price: f.price, by: 'ระบบ' });
    }
    const diff = Math.round((f.price - rates.fuel.refPrice) * 100) / 100;
    const step = Math.trunc(Math.round(diff / rates.fuel.step * 1000) / 1000); // ทุก ๆ 2.50 บาท = 1 ขั้น
    let alerted = false;
    if (step !== 0 && step !== (state.alertStep || 0)) {
      const sug = suggestRates(rates, f.price);
      const lines = Object.values(sug).map(s => `• ${s.name}: ${s.perKm} → ${s.suggested} บาท/กม. (${s.delta >= 0 ? '+' : ''}${s.delta})`);
      await notifyAdmins([
        `⛽ ราคา${f.fuel} บางจาก${diff > 0 ? 'ขึ้น' : 'ลง'} ${Math.abs(diff).toFixed(2)} บาท`,
        `จาก ${rates.fuel.refPrice.toFixed(2)} → ${f.price.toFixed(2)} บาท/ลิตร`,
        f.tomorrow && f.tomorrow !== f.price ? `ราคาพรุ่งนี้: ${f.tomorrow.toFixed(2)} บาท/ลิตร` : '',
        f.effective,
        '', 'ควรปรับราคาต่อ กม. (ราคาที่แนะนำ):', ...lines,
        '', 'ยืนยันได้ที่หน้าแอดมิน แท็บ "ราคา"',
      ].filter(x => x != null).join('\n'));
      await store.addEvent({ action: 'fuel_alert', price: f.price, ref: rates.fuel.refPrice, diff, step });
      state.alertStep = step; state.lastAlertAt = new Date().toISOString(); alerted = true;
    }
    if (step === 0) state.alertStep = 0;
    await store.setSetting('fuelState', state);
    return { ...f, ref: rates.fuel.refPrice, diff, step, alerted, source };
  })().catch(async e => {
    const state = await store.getSetting('fuelState', {}).catch(() => ({}));
    state.lastError = e.message; state.lastCheckedAt = new Date().toISOString();
    await store.setSetting('fuelState', state).catch(() => {});
    throw e;
  }).finally(() => { fuelChecking = null; });
  return fuelChecking;
}

// ---------- รายงาน ----------
const price = b => Number(b.finalPrice ?? b.quote?.total) || 0;
function report(list, rates, from, to) {
  const done = list.filter(b => b.status === 'done');
  const sum = (arr, f) => arr.reduce((s, x) => s + f(x), 0);
  const group = (arr, key) => {
    const m = {};
    for (const b of arr) { const k = key(b) || '-'; (m[k] ||= { key: k, count: 0, km: 0, revenue: 0 }); m[k].count++; m[k].km += b.distanceKm || 0; m[k].revenue += price(b); }
    return Object.values(m).sort((a, b) => b.revenue - a.revenue);
  };
  const byStatus = {}; for (const k in STATUS) byStatus[k] = list.filter(b => b.status === k).length;
  const days = {};
  for (const b of list) {
    const d = bkkDate(b.createdAt); days[d] ||= { date: d, count: 0, done: 0, cancelled: 0, revenue: 0 };
    days[d].count++; if (b.status === 'done') { days[d].done++; days[d].revenue += price(b); } if (b.status === 'cancelled') days[d].cancelled++;
  }
  const mins = done.filter(b => b.completedAt).map(b => (new Date(b.completedAt) - new Date(b.createdAt)) / 6e4);
  return {
    from, to, total: list.length, byStatus, done: done.length,
    revenue: sum(done, price), km: Math.round(sum(done, b => b.distanceKm || 0) * 10) / 10,
    avgPrice: done.length ? Math.round(sum(done, price) / done.length) : 0,
    avgMinutes: mins.length ? Math.round(sum(mins, x => x) / mins.length) : null,
    successRate: list.length ? Math.round(done.length / list.length * 100) : 0,
    byDay: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)),
    byVehicle: group(done, b => rates.vehicles[b.vehicle]?.name),
    byDriver: group(done, b => b.driver),
  };
}
function csv(rows) {
  const q = v => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  return '\uFEFF' + rows.map(r => r.map(q).join(',')).join('\r\n'); // BOM ให้ Excel อ่านภาษาไทยถูก
}
function reportCsv(list, rates) {
  const head = ['เลขที่', 'วันที่จอง', 'สถานะ', 'ประเภทรถ', 'จุดรับ', 'จุดส่ง', 'ระยะทาง(กม.)', 'ที่มาระยะทาง', 'ราคา/กม.ตอนจอง', 'ราคาดีเซลอ้างอิง',
    'ราคาประเมิน', 'ราคาจริง', 'คนขับ', 'ทะเบียนรถ', 'ผู้ติดต่อ', 'เบอร์โทร', 'เวลาเสร็จ/ยกเลิก', 'ใช้เวลา(นาที)', 'หมายเหตุ'];
  const rows = list.map(b => {
    const end = b.completedAt || b.cancelledAt;
    return [b.id, bkkTime(b.createdAt), STATUS[b.status], rates.vehicles[b.vehicle]?.name, b.pickup, b.drops.join(' | '), b.distanceKm, b.distanceSource || '',
      b.quote?.perKm ?? '', b.quote?.fuelRef ?? '', b.quote?.total, b.finalPrice ?? '', b.driver || '', b.plate || '', b.contact?.name,
      b.contact?.phone, bkkTime(end), b.completedAt ? Math.round((new Date(b.completedAt) - new Date(b.createdAt)) / 6e4) : '', b.note];
  });
  return csv([head, ...rows]);
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise((ok, bad) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => ok(d)); req.on('error', bad); });
}
const json = async req => { const t = await body(req); return t ? JSON.parse(t) : {}; };
const isAdmin = req => req.headers['x-admin-key'] === ADMIN_KEY;
const deny = res => send(res, 403, { error: 'ไม่มีสิทธิ์' });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const P = url.pathname, M = req.method;
  try {
    if (P === '/api/config' && M === 'GET') {
      const rates = await getRates();
      return send(res, 200, { vehicles: rates.vehicles, extras: rates.extras, status: STATUS,
        lineAddFriendUrl: process.env.LINE_ADD_FRIEND_URL || '', mapsKey: LONGDO_BROWSER_KEY, routing: !!LONGDO_KEY });
    }
    if (P === '/api/quote' && M === 'POST') return send(res, 200, quote(await json(req), await getRates()));

    // ----- Longdo Map proxy -----
    if (P.startsWith('/api/maps/')) {
      if (!LONGDO_KEY) return send(res, 503, { error: 'ยังไม่ได้ตั้งค่า LONGDO_MAP_KEY' });
      if (P === '/api/maps/autocomplete' && M === 'GET') {
        const q = (url.searchParams.get('q') || '').trim(); if (q.length < 2) return send(res, 200, []);
        const lat = +url.searchParams.get('lat'), lng = +url.searchParams.get('lng');
        return send(res, 200, await ldSearch(q, 6, lat && lng ? { lat, lng } : null));
      }
      if (P === '/api/maps/geocode' && M === 'GET') {
        const q = (url.searchParams.get('q') || '').trim(), ll = url.searchParams.get('latlng');
        if (ll) { const [lat, lng] = ll.split(',').map(Number); if (!validPt({ lat, lng })) return send(res, 400, { error: 'พิกัดไม่ถูกต้อง' }); return send(res, 200, await ldReverse(lat, lng)); }
        const r = (await ldSearch(q, 1))[0] || await ldGeocode(q);
        return r ? send(res, 200, r) : send(res, 404, { error: 'ไม่พบสถานที่' });
      }
      if (P === '/api/maps/route' && M === 'POST') {
        const { points } = await json(req);
        if (!Array.isArray(points) || points.length < 2 || points.length > 12 || !points.every(validPt)) return send(res, 400, { error: 'จุดไม่ถูกต้อง' });
        return send(res, 200, await computeRoute(points, true));
      }
    }

    // ----- การจอง -----
    if (P === '/api/bookings' && M === 'POST') {
      const b = await json(req), rates = await getRates();
      if (!b.pickup || !b.drops?.length || !b.contact?.name || !b.contact?.phone) return send(res, 400, { error: 'กรอกข้อมูลไม่ครบ' });
      if (!rates.vehicles[b.vehicle]) return send(res, 400, { error: 'ประเภทรถไม่ถูกต้อง' });
      const now = new Date().toISOString();
      const booking = {
        id: 'OF' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(1).toString('hex').toUpperCase(),
        createdAt: now, status: 'pending',
        vehicle: b.vehicle, pickup: String(b.pickup), drops: b.drops.map(String),
        pickupLoc: validPt(b.pickupLoc) ? { lat: +b.pickupLoc.lat, lng: +b.pickupLoc.lng } : null,
        dropLocs: Array.isArray(b.dropLocs) && b.dropLocs.length === b.drops.length && b.dropLocs.every(validPt) ? b.dropLocs.map(p => ({ lat: +p.lat, lng: +p.lng })) : [],
        distanceKm: Number(b.distanceKm) || 0, distanceSource: 'ลูกค้ากรอก',
        when: b.when || 'now', extras: b.extras || {}, contact: b.contact, note: b.note || '',
        lineUserId: (b.lineUserId || '').trim(), deviceId: b.deviceId || '',
      };
      // คำนวณระยะทางจริงจาก Longdo อีกครั้งที่เซิร์ฟเวอร์ (กันการแก้ระยะทางจากฝั่งลูกค้า)
      if (LONGDO_KEY && booking.pickupLoc && booking.dropLocs.length) {
        try { const r = await computeRoute([booking.pickupLoc, ...booking.dropLocs]); booking.distanceKm = r.km; booking.durationMin = r.minutes; booking.distanceSource = 'Longdo Map'; }
        catch (e) { console.error('route failed', e.message); }
      }
      if (!booking.distanceKm) return send(res, 400, { error: 'ไม่ทราบระยะทาง' });
      booking.quote = quote(booking, rates);
      booking.history = [{ at: now, status: 'pending', by: 'ลูกค้า' }];
      await store.saveBooking(booking);
      await store.addEvent({ id: booking.id, action: 'created', status: 'pending', by: 'ลูกค้า', vehicle: booking.vehicle, distanceKm: booking.distanceKm, price: booking.quote.total });
      notify(booking, '🚚 มีการจองรถใหม่');
      return send(res, 201, booking);
    }
    if (P === '/api/bookings' && M === 'GET') {
      if (isAdmin(req)) return send(res, 200, await store.listBookings({ limit: Number(url.searchParams.get('limit')) || 500 }));
      const dev = url.searchParams.get('device');
      return send(res, 200, dev ? await store.listBookings({ deviceId: dev, limit: 100 }) : []);
    }
    const m = P.match(/^\/api\/bookings\/([\w]+)\/status$/);
    if (m && M === 'POST') {
      const { status, driver, plate, finalPrice, adminNote } = await json(req);
      const b = await store.getBooking(m[1]);
      if (!b) return send(res, 404, { error: 'ไม่พบการจอง' });
      const customerCancel = status === 'cancelled' && b.status === 'pending';
      if (!isAdmin(req) && !customerCancel) return deny(res);
      if (!STATUS[status]) return send(res, 400, { error: 'สถานะไม่ถูกต้อง' });
      const now = new Date().toISOString(), by = isAdmin(req) ? 'แอดมิน' : 'ลูกค้า', from = b.status;
      if (isAdmin(req)) {
        if (driver !== undefined) b.driver = String(driver).trim();
        if (plate !== undefined) b.plate = String(plate).trim();
        if (finalPrice !== undefined && finalPrice !== '') b.finalPrice = Number(finalPrice) || 0;
        if (adminNote !== undefined) b.adminNote = String(adminNote).trim();
      }
      const changed = from !== status;
      b.status = status; b.updatedAt = now;
      if (status === 'done' && changed) b.completedAt = now;
      if (status === 'cancelled' && changed) b.cancelledAt = now;
      if (changed) (b.history ||= []).push({ at: now, status, by });
      await store.saveBooking(b);
      await store.addEvent({ id: b.id, action: changed ? 'status' : 'edit', status, from, by, driver: b.driver, plate: b.plate, price: price(b) });
      if (changed) notify(b, status === 'done' ? '✅ ส่งของสำเร็จ' : '🔔 อัปเดตสถานะการจอง');
      return send(res, 200, b);
    }

    // ----- รายงาน (แอดมิน) -----
    if (P.startsWith('/api/report') && M === 'GET') {
      if (!isAdmin(req)) return deny(res);
      const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
      const list = await store.listBookings({ from, to }), rates = await getRates();
      if (P === '/api/report') return send(res, 200, report(list, rates, from, to));
      if (P === '/api/report.csv') {
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="omoflow-report-${from || 'all'}_${to || 'all'}.csv"` });
        return res.end(reportCsv(list, rates));
      }
    }
    if (P === '/api/log.jsonl' && M === 'GET') {
      if (!isAdmin(req)) return deny(res);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': 'attachment; filename="omoflow-history.jsonl"' });
      return res.end((await store.listEvents(20000)).map(e => JSON.stringify(e)).join('\n'));
    }

    // ----- ราคาและน้ำมัน (แอดมิน) -----
    if (P === '/api/rates' && M === 'GET') {
      if (!isAdmin(req)) return deny(res);
      const rates = await getRates(), state = await store.getSetting('fuelState', {});
      return send(res, 200, { rates, fuel: state, suggestion: state.lastPrice && rates.fuel.refPrice ? suggestRates(rates, state.lastPrice) : null,
        history: await store.listFuelPrices(30) });
    }
    if (P === '/api/rates' && M === 'PUT') {
      if (!isAdmin(req)) return deny(res);
      const inb = await json(req), rates = await getRates(), before = structuredClone(rates);
      const st = await store.getSetting('fuelState', {});
      for (const [k, v] of Object.entries(inb.vehicles || {})) if (rates.vehicles[k]) for (const f of ['base', 'perKm', 'helper', 'kmPerL'])
        if (v[f] !== undefined && v[f] !== '' && isFinite(v[f]) && Number(v[f]) >= 0) rates.vehicles[k][f] = Number(v[f]);
      for (const f of ['loading', 'pod', 'extraStop']) if (inb.extras?.[f] !== undefined && isFinite(inb.extras[f])) rates.extras[f] = Number(inb.extras[f]);
      if (inb.fuel) {
        if (typeof inb.fuel.name === 'string' && inb.fuel.name.trim()) rates.fuel.name = inb.fuel.name.trim();
        if (isFinite(inb.fuel.step) && inb.fuel.step > 0) rates.fuel.step = Number(inb.fuel.step);
        if (isFinite(inb.fuel.refPrice) && inb.fuel.refPrice > 0) rates.fuel.refPrice = Number(inb.fuel.refPrice);
      }
      if (inb.applySuggestion) { // ใช้ราคาที่แนะนำทั้งหมด และตั้งราคาน้ำมันปัจจุบันเป็นราคาอ้างอิงใหม่
        if (!st.lastPrice) return send(res, 400, { error: 'ยังไม่มีราคาน้ำมันล่าสุด กด "ตรวจราคาน้ำมันตอนนี้" ก่อน' });
        const sug = suggestRates(rates, st.lastPrice);
        for (const k in sug) rates.vehicles[k].perKm = sug[k].suggested;
        rates.fuel.refPrice = st.lastPrice;
      }
      if (inb.resetRef && st.lastPrice) rates.fuel.refPrice = st.lastPrice;
      if (inb.applySuggestion || inb.resetRef || inb.fuel?.refPrice) { st.alertStep = 0; await store.setSetting('fuelState', st); }
      await store.setSetting('rates', rates);
      const changes = Object.keys(rates.vehicles).filter(k => before.vehicles[k].perKm !== rates.vehicles[k].perKm)
        .map(k => `• ${rates.vehicles[k].name}: ${before.vehicles[k].perKm} → ${rates.vehicles[k].perKm} บาท/กม.`);
      await store.addEvent({ action: 'rates_changed', by: 'แอดมิน', before: before.vehicles, after: rates.vehicles, fuelRef: rates.fuel.refPrice });
      if (changes.length) notifyAdmins(['💰 ปรับราคาต่อ กม. แล้ว', `ราคาดีเซลอ้างอิง: ${rates.fuel.refPrice ?? '-'} บาท/ลิตร`, ...changes].join('\n'));
      return send(res, 200, { rates });
    }
    if (P === '/api/fuel/check' && (M === 'POST' || M === 'GET')) {
      // แอดมินกดเอง หรือให้ cron เรียก: /api/fuel/check?token=CRON_SECRET
      const okCron = CRON_SECRET && url.searchParams.get('token') === CRON_SECRET;
      if (!isAdmin(req) && !okCron) return deny(res);
      try { return send(res, 200, await checkFuel(okCron ? 'cron' : 'admin')); }
      catch (e) { return send(res, 502, { error: 'ดึงราคาน้ำมันไม่สำเร็จ: ' + e.message }); }
    }

    // ----- LINE webhook -----
    if (P === '/webhook' && M === 'POST') {
      const raw = await body(req);
      if (LINE_SECRET) {
        const sig = crypto.createHmac('sha256', LINE_SECRET).update(raw).digest('base64');
        if (sig !== req.headers['x-line-signature']) return send(res, 401, { error: 'bad signature' });
      }
      for (const ev of JSON.parse(raw || '{}').events || []) {
        const id = ev.source?.groupId || ev.source?.userId;
        console.log('[LINE webhook]', ev.type, 'source id =', id);
        const askId = ev.type === 'message' && /^(id|รหัส)$/i.test((ev.message?.text || '').trim());
        if (ev.replyToken && (ev.type === 'follow' || ev.type === 'join' || askId)) {
          await fetch('https://api.line.me/v2/bot/message/reply', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LINE_TOKEN },
            body: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text',
              text: `สวัสดีครับ 👋 รหัส LINE ของ${ev.source?.groupId ? 'กลุ่มนี้ (ใส่ใน LINE_ADMIN_TO)' : 'คุณ (วางในแอป เมนู ตั้งค่า)'}:\n\n${id}` }] }),
          }).catch(() => {});
        }
      }
      return send(res, 200, { ok: true });
    }

    if (P.startsWith('/api/')) return send(res, 404, { error: 'ไม่พบ API' });

    // ----- ไฟล์หน้าเว็บ -----
    let p = path.normalize(decodeURIComponent(P)).replace(/^(\.\.[\/\\])+/, '');
    if (p === '/' || p === '\\') p = '/index.html';
    if (p === '/admin') p = '/admin.html';
    let file = path.join(PUBLIC, p);
    const base = path.basename(p);
    if (!fs.existsSync(file) && WEB_FILES.has(base) && fs.existsSync(path.join(__dirname, base))) file = path.join(__dirname, base);
    if (!(file.startsWith(PUBLIC) || WEB_FILES.has(path.basename(file))) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<p>ไม่พบหน้านี้ <a href="/">กลับหน้าแรก</a></p>');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': ['/sw.js', '/index.html', '/admin.html'].includes(p) ? 'no-cache' : 'public, max-age=300' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error(e); send(res, 500, { error: e.message });
  }
}).listen(PORT, async () => {
  try { console.log('ที่เก็บข้อมูล:', await store.init()); }
  catch (e) { console.error('❌ เชื่อมต่อฐานข้อมูลไม่สำเร็จ:', e.message); }
  if (!store.usingDb) console.log('⚠️ ยังไม่ได้ตั้ง DATABASE_URL — ใช้ไฟล์ในเครื่อง ข้อมูลจะหายเมื่อเซิร์ฟเวอร์รีสตาร์ตบน Render');
  console.log(`Omo Flow Booking เปิดที่ http://localhost:${PORT}  (แอดมิน: /admin)`);
  if (!LINE_TOKEN) console.log('ยังไม่ได้ตั้ง LINE_CHANNEL_ACCESS_TOKEN — ข้อความแจ้งเตือนจะแสดงในคอนโซลแทน');
  if (!LONGDO_KEY) console.log('ยังไม่ได้ตั้ง LONGDO_MAP_KEY — ลูกค้าต้องกรอกระยะทางเอง');
  // ตรวจราคาน้ำมันตอนเปิดเครื่อง และทุก FUEL_CHECK_HOURS ชั่วโมง (Render แผนฟรีหลับเมื่อไม่มีคนใช้ → ใช้ cron ช่วยปลุก ดู README)
  const run = () => checkFuel('auto').then(r => console.log(`⛽ ${r.fuel} ${r.price} (อ้างอิง ${r.ref}, ต่าง ${r.diff})${r.alerted ? ' → แจ้งเตือนแล้ว' : ''}`))
    .catch(e => console.error('⛽ ตรวจราคาน้ำมันไม่สำเร็จ:', e.message));
  setTimeout(run, Number(process.env.FUEL_FIRST_CHECK_MS || 5000)); setInterval(run, FUEL_CHECK_HOURS * 36e5);
});

function loadEnv(f) {
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
