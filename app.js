// Omo Flow Booking — client
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const deviceId = store.get('deviceId') || (() => { const id = crypto.randomUUID(); store.set('deviceId', id); return id; })();
const ICON = { pickup: '🛻', pickup_box: '🚐', truck4: '🚚', truck6: '🚛', truck10: '🚛', cold: '❄️' };

let CFG, vehicle = 'pickup', points = { pickup: null }, dropCount = 0, map, markers = {}, routeLine, distanceManual = false, routeSeq = 0;

function toast(t) { const el = $('#toast'); el.textContent = t; el.classList.add('show'); clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), 2600); }
const baht = n => n.toLocaleString('th-TH') + ' ฿';

// ---------- tabs ----------
$$('.bottom button').forEach(b => b.onclick = () => {
  $$('.bottom button').forEach(x => x.classList.toggle('on', x === b));
  $$('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'list') loadList();
  scrollTo(0, 0);
});

// ---------- init ----------
(async function init() {
  CFG = await fetch('/api/config').then(r => r.json());
  const vEl = $('#vehicles');
  for (const [k, v] of Object.entries(CFG.vehicles)) {
    const b = document.createElement('button'); b.type = 'button';
    b.className = 'veh' + (k === vehicle ? ' on' : ''); b.dataset.v = k;
    b.innerHTML = `<div class="ic">${ICON[k] || '🚚'}</div><b>${v.name}</b><small>เริ่ม ${baht(v.base)} · ${v.perKm} ฿/กม.</small>`;
    b.onclick = () => { vehicle = k; $$('.veh').forEach(x => x.classList.toggle('on', x === b)); updatePrices(); };
    vEl.append(b);
  }
  $$('[data-ex]').forEach(e => e.textContent = '+' + baht(CFG.extras[e.dataset.ex]));
  if (CFG.lineAddFriendUrl) { $('#addFriend').href = CFG.lineAddFriendUrl; $('#addFriend').hidden = false; }
  $('#lineId').value = store.get('lineId', '');
  lineState();
  const c = store.get('contact', {}); $('#cName').value = c.name || ''; $('#cPhone').value = c.phone || '';
  attachAutocomplete('pickup');
  addDrop();
  initMap();
  updatePrices();
})();

// ---------- addresses + Longdo search suggestions ----------
function addDrop() {
  const i = ++dropCount, key = 'drop' + i;
  const d = document.createElement('div'); d.className = 'drop'; d.dataset.key = key;
  d.innerHTML = `<label class="lbl" for="in-${key}">🏁 จุดส่งของ ${$$('.drop').length + 1}</label>
    <div class="addr"><div class="ac"><input id="in-${key}" placeholder="พิมพ์ชื่อสถานที่ / ที่อยู่" autocomplete="off"><div class="sug" hidden></div></div>
    <button class="btn ghost small" type="button" data-geo="${key}">ค้นหา</button>
    ${i > 1 ? '<button class="btn danger small" type="button" data-rm>ลบ</button>' : ''}</div>`;
  $('#drops').append(d);
  d.querySelector('[data-rm]')?.addEventListener('click', () => {
    d.remove(); delete points[key]; removeMarker(key);
    $$('.drop .lbl').forEach((l, n) => l.textContent = `🏁 จุดส่งของ ${n + 1}`); relabelMarkers(); recalc();
  });
  points[key] = null; attachAutocomplete(key); updatePrices();
}
$('#addDrop').onclick = addDrop;
const inputFor = key => key === 'pickup' ? $('#pickup') : $(`.drop[data-key="${key}"] input`);

function attachAutocomplete(key) {
  const inp = inputFor(key), box = inp.parentElement.querySelector('.sug');
  let t, items = [], idx = -1;
  const close = () => { box.hidden = true; idx = -1; };
  const render = () => {
    box.innerHTML = items.map((s, i) => `<button type="button" class="${i === idx ? 'on' : ''}" data-i="${i}">📍 ${esc(s.text)}</button>`).join('');
    box.hidden = !items.length;
  };
  inp.addEventListener('input', () => {
    points[key] = null; removeMarker(key); recalc();
    clearTimeout(t); if (!CFG?.routing) return;
    const q = inp.value.trim(); if (q.length < 2) { items = []; return close(); }
    t = setTimeout(async () => {
      const near = points.pickup && key !== 'pickup' ? `&lat=${points.pickup[0]}&lng=${points.pickup[1]}` : '';
      items = await fetch(`/api/maps/autocomplete?q=${encodeURIComponent(q)}${near}`).then(r => r.ok ? r.json() : []).catch(() => []);
      idx = -1; if (document.activeElement === inp) render();
    }, 350);
  });
  inp.addEventListener('keydown', e => {
    if (box.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); idx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; render(); }
    if (e.key === 'Enter' && idx >= 0) { e.preventDefault(); pick(items[idx]); }
    if (e.key === 'Escape') close();
  });
  inp.addEventListener('blur', () => setTimeout(close, 200));
  box.addEventListener('mousedown', e => { const b = e.target.closest('[data-i]'); if (b) { e.preventDefault(); pick(items[+b.dataset.i]); } });
  function pick(s) { close(); inp.value = s.text; setPoint(key, s.lat, s.lng); } // ผลค้นหา Longdo มีพิกัดมาแล้ว
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

document.addEventListener('click', async e => {
  const key = e.target.dataset?.geo; if (!key) return;
  const q = inputFor(key).value.trim(); if (!q) return toast('กรอกที่อยู่ก่อนกดค้นหา');
  if (!CFG.routing) return toast('ระบบแผนที่ยังไม่เปิดใช้ กรุณากรอกระยะทางเอง');
  e.target.disabled = true;
  try {
    const r = await fetch(`/api/maps/geocode?q=${encodeURIComponent(q)}`);
    const p = await r.json();
    if (!r.ok) toast('ไม่พบสถานที่ ลองพิมพ์ให้ละเอียดขึ้น หรือแตะบนแผนที่');
    else setPoint(key, p.lat, p.lng);
  } catch { toast('ค้นหาไม่สำเร็จ กรุณากรอกระยะทางเอง'); }
  e.target.disabled = false;
});

// ---------- Longdo Map ----------
function initMap() {
  if (!CFG.mapsKey) { $('#map').hidden = true; return; }
  const s = document.createElement('script');
  s.src = `https://api.longdo.com/map/?key=${encodeURIComponent(CFG.mapsKey)}`;
  s.onerror = () => { $('#map').hidden = true; toast('โหลดแผนที่ Longdo ไม่สำเร็จ'); };
  s.onload = () => {
    if (!window.longdo) { $('#map').hidden = true; return; }
    map = new longdo.Map({ placeholder: $('#map'), language: 'th', zoom: 10, location: { lon: 100.5018, lat: 13.7563 } });
    map.Event.bind('click', () => {
      // แตะแผนที่ = ปักหมุดช่องแรกที่ยังว่าง (ถ้าครบแล้ว ใช้จุดส่งสุดท้าย)
      const loc = map.location(longdo.LocationMode.Pointer); if (!loc) return;
      const keys = orderedKeys(); const key = keys.find(k => !points[k]) || keys[keys.length - 1];
      setPoint(key, loc.lat, loc.lon, true);
    });
    for (const k in points) if (points[k]) drawMarker(k);
    drawRoute();
  };
  document.head.append(s);
}
function labelFor(key) { return key === 'pickup' ? 'รับ' : String(orderedKeys().indexOf(key)); }
const pinHtml = (t, c) => `<div style="transform:translate(-50%,-100%);background:${c};color:#fff;font:600 12px/1 sans-serif;padding:6px 8px;border-radius:12px 12px 12px 2px;box-shadow:0 2px 6px #0004;white-space:nowrap">${t}</div>`;
function removeMarker(key) { if (markers[key]) { map?.Overlays.remove(markers[key]); delete markers[key]; } }
function drawMarker(key) {
  if (!map || !points[key]) return;
  removeMarker(key);
  markers[key] = new longdo.Marker({ lon: points[key][1], lat: points[key][0] },
    { title: key === 'pickup' ? 'จุดรับของ' : 'จุดส่งของ', icon: { html: pinHtml(labelFor(key), key === 'pickup' ? '#0f766e' : '#d97706'), offset: { x: 0, y: 0 } } });
  map.Overlays.add(markers[key]);
}
function relabelMarkers() { for (const k of Object.keys(markers)) drawMarker(k); }
async function setPoint(key, lat, lng, reverse) {
  points[key] = [lat, lng];
  drawMarker(key);
  if (map && Object.values(points).filter(Boolean).length === 1) { map.location({ lon: lng, lat }, true); map.zoom(14, true); }
  if (reverse && !inputFor(key).value && CFG.routing) {
    const r = await fetch(`/api/maps/geocode?latlng=${lat},${lng}`).then(r => r.ok ? r.json() : null).catch(() => null);
    if (r?.text) inputFor(key).value = r.text;
  }
  recalc();
}
function orderedKeys() { return ['pickup', ...$$('.drop').map(d => d.dataset.key)]; }
function filledPoints() { return orderedKeys().map(k => points[k]).filter(Boolean).map(([lat, lng]) => ({ lat, lng })); }
let lastPath = [];
async function recalc() {
  const pts = filledPoints();
  if (pts.length < 2 || !CFG?.routing) { $('#routeInfo').textContent = ''; lastPath = []; drawRoute(); return updatePrices(); }
  const seq = ++routeSeq; $('#routeInfo').textContent = 'กำลังคำนวณเส้นทาง…';
  try {
    const r = await fetch('/api/maps/route', { method: 'POST', body: JSON.stringify({ points: pts }) });
    const j = await r.json(); if (seq !== routeSeq) return;
    if (!r.ok) throw new Error(j.error);
    if (!distanceManual) $('#distance').value = j.km;
    $('#routeInfo').textContent = `เส้นทางขับรถจริง ${j.km} กม. · ประมาณ ${j.minutes} นาที (Longdo Map)`;
    lastPath = j.path || []; drawRoute();
  } catch (e) { if (seq === routeSeq) $('#routeInfo').textContent = 'คำนวณเส้นทางไม่สำเร็จ กรุณากรอกระยะทางเอง'; }
  updatePrices();
}
function drawRoute() {
  if (!map) return;
  if (routeLine) { map.Overlays.remove(routeLine); routeLine = null; }
  const ll = (lastPath.length > 1 ? lastPath : Object.values(points).filter(Boolean)).map(([lat, lon]) => ({ lat, lon }));
  if (lastPath.length > 1) {
    routeLine = new longdo.Polyline(ll, { lineWidth: 5, lineColor: 'rgba(15,118,110,0.85)' });
    map.Overlays.add(routeLine);
  }
  if (ll.length > 1) {
    const lats = ll.map(p => p.lat), lons = ll.map(p => p.lon);
    map.bound({ minLon: Math.min(...lons), minLat: Math.min(...lats), maxLon: Math.max(...lons), maxLat: Math.max(...lats) });
  }
}
$('#distance').oninput = () => { distanceManual = $('#distance').value !== ''; updatePrices(); };

// ---------- when / extras ----------
$$('input[name=when]').forEach(r => r.onchange = () => {
  const later = $('input[name=when]:checked').value === 'later';
  const w = $('#whenAt'); w.hidden = !later;
  const now = new Date(), max = new Date(now.getTime() + 14 * 864e5);
  const fmt = d => new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 16);
  w.min = fmt(new Date(now.getTime() + 36e5)); w.max = fmt(max); if (!w.value) w.value = w.min;
});
['#exLoading', '#exHelpers', '#exPod'].forEach(s => $(s).onchange = updatePrices);

// ---------- quote ----------
function locs() { // พิกัดของจุดรับ/ส่ง (ส่งไปให้เซิร์ฟเวอร์คำนวณระยะทางจริง)
  const keys = $$('.drop').map(d => d.dataset.key).filter(k => inputFor(k).value.trim());
  const P = k => points[k] ? { lat: points[k][0], lng: points[k][1] } : null;
  const dropLocs = keys.map(P);
  return { pickupLoc: P('pickup'), dropLocs: dropLocs.every(Boolean) ? dropLocs : [] };
}
function formData() {
  const later = $('input[name=when]:checked').value === 'later';
  return {
    vehicle, pickup: $('#pickup').value.trim(),
    drops: $$('.drop input').map(i => i.value.trim()).filter(Boolean),
    ...locs(),
    distanceKm: +$('#distance').value || 0,
    when: later && $('#whenAt').value ? new Date($('#whenAt').value).toISOString() : 'now',
    extras: { loading: $('#exLoading').checked, helpers: +$('#exHelpers').value, pod: $('#exPod').checked },
    contact: { name: $('#cName').value.trim(), phone: $('#cPhone').value.trim() },
    note: $('#note').value.trim(), lineUserId: store.get('lineId', ''), deviceId,
  };
}
let qTimer;
function updatePrices() {
  if (!CFG) return;
  $('#helperPrice').textContent = '+' + baht(CFG.vehicles[vehicle].helper) + '/คน';
  clearTimeout(qTimer);
  qTimer = setTimeout(async () => {
    const d = formData(); if (!d.drops.length) d.drops = ['-'];
    const q = await fetch('/api/quote', { method: 'POST', body: JSON.stringify(d) }).then(r => r.json()).catch(() => null);
    if (!q?.lines) return;
    $('#quoteLines').innerHTML = q.lines.filter(l => l[1]).map(([t, v]) => `<div><span>${t}</span><span>${baht(v)}</span></div>`).join('');
    $('#total').textContent = baht(q.total);
  }, 150);
}

// ---------- submit ----------
$('#submit').onclick = async () => {
  const d = formData();
  if (!d.pickup) return toast('กรุณากรอกจุดรับของ');
  if (!d.drops.length) return toast('กรุณากรอกจุดส่งของอย่างน้อย 1 จุด');
  if (!d.distanceKm) return toast('กรุณาระบุระยะทาง (กดค้นหาที่อยู่ หรือกรอกเอง)');
  if (!d.contact.name || !/^0\d{8,9}$/.test(d.contact.phone.replace(/\D/g, ''))) return toast('กรุณากรอกชื่อและเบอร์โทรให้ถูกต้อง');
  store.set('contact', d.contact);
  $('#submit').disabled = true;
  try {
    const r = await fetch('/api/bookings', { method: 'POST', body: JSON.stringify(d) });
    const b = await r.json(); if (!r.ok) throw new Error(b.error);
    toast(`จองสำเร็จ เลขที่ ${b.id}` + (d.lineUserId ? ' · แจ้งเตือนส่งเข้า LINE แล้ว' : ''));
    notifyLocal('จองรถสำเร็จ', `${b.id} · ${baht(b.quote.total)}`);
    $('#note').value = '';
    $('[data-tab=list]').click();
  } catch (e) { toast('จองไม่สำเร็จ: ' + e.message); }
  $('#submit').disabled = false;
};

// ---------- list ----------
async function loadList() {
  const el = $('#list'); el.innerHTML = '<p class="hint">กำลังโหลด…</p>';
  try {
    const list = await fetch('/api/bookings?device=' + deviceId).then(r => r.json());
    const prev = store.get('lastStatus', {});
    list.forEach(b => { if (prev[b.id] && prev[b.id] !== b.status) notifyLocal('อัปเดตสถานะ ' + b.id, CFG.status[b.status]); prev[b.id] = b.status; });
    store.set('lastStatus', prev);
    el.innerHTML = list.length ? list.map(b => `
      <div class="card bk">
        <div class="bk-head"><b>${b.id}</b><span class="pill ${b.status}">${CFG.status[b.status]}</span></div>
        <p>${ICON[b.vehicle] || ''} ${CFG.vehicles[b.vehicle].name} · ${b.distanceKm} กม. · <b>${baht(b.quote.total)}</b></p>
        <p>📍 ${esc(b.pickup)}</p>${b.drops.map(x => `<p>🏁 ${esc(x)}</p>`).join('')}
        <p class="hint">${b.when === 'now' ? 'ด่วน' : new Date(b.when).toLocaleString('th-TH')} · จองเมื่อ ${new Date(b.createdAt).toLocaleString('th-TH')}</p>
        ${b.driver ? `<p>🧑‍✈️ คนขับ ${esc(b.driver)}${b.plate ? ' · ' + esc(b.plate) : ''}</p>` : ''}
        ${(b.history || []).length > 1 ? `<details><summary class="hint">ประวัติสถานะ</summary><ul class="hint">${b.history.map(h => `<li>${new Date(h.at).toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' })} — ${CFG.status[h.status]}</li>`).join('')}</ul></details>` : ''}
        ${b.status === 'pending' ? `<button class="btn danger small" data-cancel="${b.id}">ยกเลิกการจอง</button>` : ''}
      </div>`).join('') : '<p class="hint">ยังไม่มีการจอง</p>';
  } catch { el.innerHTML = '<p class="hint">โหลดไม่สำเร็จ (ออฟไลน์?)</p>'; }
}
$('#refresh').onclick = loadList;
document.addEventListener('click', async e => {
  const id = e.target.dataset?.cancel; if (!id || !confirm('ยืนยันยกเลิกการจอง ' + id + ' ?')) return;
  const r = await fetch(`/api/bookings/${id}/status`, { method: 'POST', body: JSON.stringify({ status: 'cancelled' }) });
  toast(r.ok ? 'ยกเลิกแล้ว' : 'ยกเลิกไม่สำเร็จ'); loadList();
});

// ---------- LINE settings ----------
$('#saveLine').onclick = () => {
  const v = $('#lineId').value.trim();
  if (v && !/^[UCR][0-9a-f]{32}$/.test(v)) return toast('รหัส LINE ไม่ถูกต้อง (ขึ้นต้นด้วย U และยาว 33 ตัว)');
  store.set('lineId', v); lineState(); toast(v ? 'บันทึกแล้ว จะได้รับแจ้งเตือนทาง LINE' : 'ปิดการแจ้งเตือน LINE');
};
function lineState() { const v = store.get('lineId', ''); $('#lineState').textContent = v ? '✅ เชื่อมต่อ LINE แล้ว' : 'ยังไม่ได้เชื่อมต่อ LINE'; }

// ---------- PWA ----------
let deferred;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('#installBtn').hidden = false; });
$('#installBtn').onclick = async () => { if (!deferred) return; deferred.prompt(); await deferred.userChoice; deferred = null; $('#installBtn').hidden = true; };
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
function notifyLocal(title, body) {
  if (!('Notification' in window)) return;
  const show = () => navigator.serviceWorker?.ready.then(r => r.showNotification(title, { body, icon: '/icons/icon-192.png' }));
  if (Notification.permission === 'granted') show();
  else if (Notification.permission === 'default') Notification.requestPermission().then(p => p === 'granted' && show());
}
// เช็คสถานะใหม่ทุก 60 วิ ขณะเปิดแอป
setInterval(() => { if ($('#tab-list').classList.contains('active')) loadList(); }, 60000);
