#!/usr/bin/env python3
"""Menerapkan upgrade pelacakan keluarga ke index.html (anchor-based, aman dijalankan SEKALI; gagal bila anchor tidak ditemukan).
Pemakaian:  python3 apply_index_upgrade.py index.html"""
import sys, io
path = sys.argv[1] if len(sys.argv) > 1 else 'index.html'
s = io.open(path, encoding='utf-8').read()
if 'UPGRADE-LIFE360' in s:
    sys.exit('index.html sudah di-upgrade (penanda UPGRADE-LIFE360 ditemukan).')

def rep(a, b, n=1):
    global s
    c = s.count(a)
    if c != n:
        sys.exit('ANCHOR TIDAK COCOK (%d != %d):\n%s' % (c, n, a[:200]))
    s = s.replace(a, b)

# ---- 1. native start: kirim URL worker agar layanan Android bisa memanggil /api/notify ----
rep("name:locMyName(), color:locColorFor(uid) }); }\n  catch(e){ locLastErr = 'layanan native: '",
    "name:locMyName(), color:locColorFor(uid), workerUrl:(GPS_WORKER_URL || '') }); }\n  catch(e){ locLastErr = 'layanan native: '")

# ---- 2. konstanta trip & akurasi ----
rep("const LOC_TRIP_END_MS = 3 * 60 * 1000;     // diam >3 menit = perjalanan selesai",
    "const LOC_TRIP_END_MS = 4 * 60 * 1000;     // diam >=4 menit = perjalanan selesai")
rep("const LOC_MAX_ACC = 60;                    // titik dengan akurasi lebih kasar dari ini (m) dibuang",
    "const LOC_MAX_ACC = 45;                    // titik dengan akurasi lebih kasar dari ini (m) dibuang")

# ---- 3. waktu diam persisten: nilai awal TIDAK lagi Date.now() saat app dibuka ----
rep("let locPrev = null, locSpeed = 0, locMode = 'diam', locModeSince = Date.now();",
    "let locPrev = null, locSpeed = 0, locMode = 'diam', locModeSince = (()=>{ try{ const z = JSON.parse(localStorage.getItem('loc_still') || 'null'); if(z && z.since && z.since <= Date.now()) return z.since; }catch(e){} return Date.now(); })();")
rep("locMode = 'diam'; locModeSince = now; locSpeed = 0; locModeCand = 'diam'; locModeCandN = 0;",
    "locMode = 'diam'; locModeSince = locStill ? locStill.since : now; locSpeed = 0; locModeCand = 'diam'; locModeCandN = 0;")
rep("if(locModeCandN >= 2){ locMode = cand; locModeSince = t; locModeCandN = 0; modeChanged = true; }",
    "if(locModeCandN >= 2){ locMode = cand; locModeSince = (cand === 'diam' && locStill) ? locStill.since : t; locModeCandN = 0; modeChanged = true; }")
rep("  locPrev = cur;\n  try{ rideOnFix(",
    "  locPrev = cur;\n  locStillStep(cur, raw*3.6);\n  try{ rideOnFix(")
rep("  me.mode = locMode; me.modeSince = locModeSince; me.speedKmh = Math.round(locSpeed*3.6);",
    "  me.mode = locMode; me.modeSince = locModeSince; me.speedKmh = Math.round(locSpeed*3.6); me.stationarySince = locStill ? locStill.since : locModeSince;")
rep("      mode: locMode, modeSince: locModeSince, speedKmh: Math.round(locSpeed*3.6),\n",
    "      mode: locMode, modeSince: locModeSince, speedKmh: Math.round(locSpeed*3.6),\n      stationarySince: locStill ? locStill.since : locModeSince, stationaryLat: locStill ? locStill.lat : cur.lat, stationaryLng: locStill ? locStill.lng : cur.lng,\n")
rep("lat, lng, accuracy, speedKmh, mode: kmh >= GPS_MOVING_KMH ? 'kendara' : 'diam' };" if False else "lat, lng, accuracy:0, updatedMs, speedKmh:kmh, mode: kmh >= GPS_MOVING_KMH ? 'kendara' : 'diam' };",
    "lat, lng, accuracy:0, updatedMs, speedKmh:kmh, mode: kmh >= GPS_MOVING_KMH ? 'kendara' : 'diam', stationarySince: Number(gpsTrk.stationarySince) || null };")

# ---- 4. UI status: Diam / Bergerak ----
rep("""        l1 = m.isTracker
          ? (fresh ? (m.mode === 'diam' ? '🅿️ Berhenti' : `🚗 Bergerak • ${m.speedKmh} km/j`) : '🕒 Terakhir terlihat')
          : fresh ? `${info.ic} ${info.label}${m.speedKmh && m.mode !== 'diam' ? ' • ' + m.speedKmh + ' km/j' : ''}` : '🕒 Terakhir terlihat';
        if(pl) l1 += ` • di ${pl.icon || '📍'} ${pl.name}`;
        if(fresh && m.mode === 'diam' && m.modeSince) l1 += ` • sejak ${locClock(m.modeSince)} (${locSpan(Date.now() - m.modeSince)})`;""",
"""        l1 = m.isTracker
          ? (fresh ? (m.mode === 'diam' ? '🅿️ Diam' : `🚗 Bergerak • ${m.speedKmh} km/jam`) : '🕒 Terakhir terlihat')
          : fresh ? (m.mode === 'diam' ? `${info.ic} Diam` : `${info.ic} Bergerak • ${m.speedKmh || 0} km/jam`) : '🕒 Terakhir terlihat';
        if(pl) l1 += ` • di ${pl.icon || '📍'} ${pl.name}`;
        else if(fresh && m.mode === 'diam'){ const st0 = locStreetFor(m, true); if(st0) l1 += ` • di ${st0}`; }
        if(fresh && m.mode === 'diam' && (m.stationarySince || m.modeSince)) l1 += ` • ${locDiamText(m.stationarySince || m.modeSince)}`;
        else if(fresh && m.mode !== 'diam'){ const st1 = locStreetFor(m, false); if(st1) l1 += ` • menuju ${st1}`; }""")

# ---- 5. geofence: anti-jitter >=60 dtk + teks sesuai spesifikasi ----
rep("""    if(nowIn === was){ locFenceCnt[pl.id] = 0; return; }
    locFenceCnt[pl.id] = (locFenceCnt[pl.id] || 0) + 1;
    if(locFenceCnt[pl.id] < 2) return;           // konfirmasi 2 sampel berturut-turut
    locFenceCnt[pl.id] = 0;""",
"""    if(nowIn === was){ locFenceCnt[pl.id] = 0; locFenceAt[pl.id] = 0; return; }
    locFenceCnt[pl.id] = (locFenceCnt[pl.id] || 0) + 1;
    if(!locFenceAt[pl.id]) locFenceAt[pl.id] = Date.now();
    if(locFenceCnt[pl.id] < 2 || Date.now() - locFenceAt[pl.id] < 60000) return;   // 2 sampel berturut-turut DAN bertahan >=60 dtk
    locFenceCnt[pl.id] = 0; locFenceAt[pl.id] = 0;""")
rep("  if(ev.type === 'arrive') return `${ev.icon || '📍'} ${who} tiba di ${ev.placeName || 'suatu tempat'}`;\n  if(ev.type === 'leave') return `🚪 ${who} meninggalkan ${ev.placeName || 'suatu tempat'}`;",
    "  if(ev.type === 'arrive') return `📍 ${who} telah TIBA di ${ev.placeName || 'suatu tempat'} pada pukul ${locClock(ev.atMs || Date.now())}`;\n  if(ev.type === 'leave') return `🚨 ${who} baru saja KELUAR dari area ${ev.placeName || 'suatu tempat'} pada pukul ${locClock(ev.atMs || Date.now())}`;")
rep("  if(ev.type === 'lowbat') return `🪫 Baterai ${who} tinggal ${ev.battery}%`;",
    "  if(ev.type === 'lowbat') return `🪫 Baterai ${who} tinggal ${ev.battery}%` + (typeof ev.lat === 'number' ? ` — lokasi terakhir: https://maps.google.com/?q=${ev.lat},${ev.lng}` : '');")
rep("locEmit('lowbat', null, { battery:bat.battery });",
    "locEmit('lowbat', null, { battery:bat.battery, lat: locLastPos ? locLastPos.lat : null, lng: locLastPos ? locLastPos.lng : null });")
rep("""  try{ addDocFast(locEventsColRef(), ev); }catch(e){ console.warn('locEmit', e); }
  if(locStore('loc_tg') !== 'off'){""",
"""  try{ addDocFast(locEventsColRef(), ev); }catch(e){ console.warn('locEmit', e); }
  // push FCM ke keluarga + Telegram dari server (token bot hanya di Cloudflare)
  let wk = null;
  const wkType = { arrive:'geo_arrive', leave:'geo_leave', lowbat:'lowbat' }[type];
  if(wkType) wk = await wkPost('/api/notify', { type:wkType, who:ev.who, placeName:ev.placeName, battery:ev.battery, lat:ev.lat, lng:ev.lng, atMs:ev.atMs, noTelegram: locStore('loc_tg') === 'off' });
  if(locStore('loc_tg') !== 'off' && !(wk && wk.telegram)){""")
rep("  if(locLastPos && now - locLastWrite >= LOC_HEARTBEAT) locWriteState();\n  }",
    "  if(locLastPos && now - locLastWrite >= LOC_HEARTBEAT) locWriteState();\n    if(locLastPos && locPlaces.length) locCheckPlaces({ lat:locLastPos.lat, lng:locLastPos.lng, acc:locLastPos.acc || 0 });\n  }")

# ---- 6. trip: mulai >15 m selama >30 dtk ----
rep("""    if(!moving || !locAnchor){ locAnchor = cur; locRecent = []; }
    else{
      locRecent.push(cur); if(locRecent.length > 20) locRecent.shift();       // simpan titik awal gerak supaya jejak tidak terpotong
      if(locDistanceM(locAnchor, cur) >= Math.max(30, Math.min(acc, 60))) locTripStart(locAnchor, cur);
    }""",
"""    if(!moving || !locAnchor){ locAnchor = cur; locRecent = []; locMoveFirst = 0; }
    else{
      if(!locMoveFirst) locMoveFirst = cur.t;
      locRecent.push(cur); if(locRecent.length > 20) locRecent.shift();       // simpan titik awal gerak supaya jejak tidak terpotong
      if(locDistanceM(locAnchor, cur) >= Math.max(15, Math.min(acc, 45)) && cur.t - locMoveFirst >= 30000){ locMoveFirst = 0; locTripStart(locAnchor, cur); }   // >15 m selama >30 dtk
    }""")

# ---- 7. antrean offline untuk trip ----
rep("""  try{
    await setDoc(doc(locTripsColRef(locDeviceId()), tr.id), {
      name: locMyName() || 'Tanpa nama', mode,""",
"""  try{
    const tripData = {
      name: locMyName() || 'Tanpa nama', mode,""")
rep("""      startName: sn || null, endName: en || null
    });
  }catch(e){ console.error('locEndTrip', e); }""",
"""      startName: sn || null, endName: en || null
    };
    const q0 = locQLoad(); q0.push({ uid: locDeviceId(), id: tr.id, data: tripData }); locQSave(q0);   // simpan lokal dulu (anti-putus), lalu unggah
    locQFlush();
  }catch(e){ console.error('locEndTrip', e); }""")
rep("  if(locNative() && locIsSharing()) locRefreshPermStatus();\n", "  if(locNative() && locIsSharing()) locRefreshPermStatus();\n  locQFlush();\n")

# ---- 8. Minta update: push senyap + bangunkan layanan native ----
rep("    await setDoc(locDocRef(id), { pingAt: Date.now(), pingBy: locMyName() || 'Seseorang' }, { merge:true });\n",
    "    await setDoc(locDocRef(id), { pingAt: Date.now(), pingBy: locMyName() || 'Seseorang' }, { merge:true });\n    wkPost('/api/ping', { targetId:id, by:locMyName() || 'Seseorang' });      // silent FCM: bangunkan layanan di HP target\n")
rep("  if(locNative()){ if(locLastPos) locWriteState(); return; }     // native: pakai plugin, bukan GPS web",
    "  if(locNative()){ const NP = nativeFamilyPlugin(); if(NP && NP.pingNow) NP.pingNow().catch(()=>{}); if(locLastPos) locWriteState(); return; }     // native: layanan ambil titik segar")
rep("      const d = (n && n.data) || {};\n      if(d.type !== 'sos') return;",
    "      const d = (n && n.data) || {};\n      if(d.type === 'ping'){ locPushNow(true); return; }\n      if(d.type !== 'sos') return;")

# ---- 9. SOS: alarm layar penuh lewat worker (data-only FCM) di samping jalur lama ----
rep("    if(!SOS_PUSH_URL) return 'drop';\n",
    "    if(!SOS_PUSH_URL) return 'drop';\n    try{ const b0 = JSON.parse(it.body); wkPost('/api/notify', { type:'sos', who:b0.name, lat:b0.lat, lng:b0.lng, atMs:Date.now() }); }catch(e){}\n")

# ---- 10. sinkron Tempat ke worker (geofence GPS tracker oleh cron) ----
rep("    locPlaces = snap.docs.map(d=>({ id:d.id, ...d.data(), radius:Number(d.data().radius||200) }));\n",
    "    locPlaces = snap.docs.map(d=>({ id:d.id, ...d.data(), radius:Number(d.data().radius||200) }));\n    locSyncPlaces();\n")

# ---- 11. riwayat mengikuti jalan: perjalanan keluarga ----
i0 = s.index("  // jalur berwarna menurut kecepatan\n")
i1 = s.index("  const line = P.map(p=>[p.lat, p.lng]);", i0)
s = s[:i0] + "  tdDrawLine(P, null);\n" + s[i1:]
rep("  locScrollToMap();\n  tdResolveNames();\n}\nfunction tdPlaceLabel",
    "  locScrollToMap();\n  tdResolveNames();\n  tdSnapTrip(tr, D);\n}\nfunction tdPlaceLabel")
# ---- 12. riwayat mengikuti jalan: GPS tracker ----
rep("      let seg = [pts[0]];\n      const flush = ()=>{ if(seg.length > 1) L.polyline(seg.map(p=>[p.lat, p.lon]), { color:'#0E9F8E', weight:4, opacity:.9 }).addTo(kdHistLayer); };",
    "      let seg = [pts[0]]; const kdSegs = [];\n      const flush = ()=>{ if(seg.length > 1){ const pl = L.polyline(seg.map(p=>[p.lat, p.lon]), { color:'#0E9F8E', weight:4, opacity:.9 }).addTo(kdHistLayer); kdSegs.push({ seg, pl }); } };")
rep("      flush();\n      pts.forEach(p=>{ if(p.late)", "      flush();\n      kdSnapSegments(kdSegs);\n      pts.forEach(p=>{ if(p.late)")

# ---- 13. tombol anti-mati per merek HP ----
rep("""<input type="checkbox" id="optNotif" role="switch"></label>
      </div>""",
"""<input type="checkbox" id="optNotif" role="switch"></label>
        <button class="btn lc-set hidden" id="btnOemKeepAlive" type="button" style="width:100%;min-height:48px;text-align:left"><span class="lc-set-t">🛡️ Anti-mati HP <b id="oemBrandLbl"></b><small id="oemHint">Pengaturan agar pelacakan tidak dimatikan sistem.</small></span></button>
      </div>""")

# ---- 14. blok fungsi baru ----
BLOCK = r'''
// ===================== UPGRADE-LIFE360: diam persisten, antrean offline, push keluarga, snap jalan, OEM =====================
const LOC_STILL_R = 40;                      // radius diam (m)
let locStill = null, locFenceAt = {}, locMoveFirst = 0, locQBusy = false, locStreet = {};
try{ locStill = JSON.parse(locStore('loc_still') || 'null'); }catch(e){ locStill = null; }

/** Titik pusat diam + waktu mulai diam. TIDAK direset saat app dibuka / ping baru selama masih <= 40 m dari pusat. */
function locStillStep(cur, kmh){
  const t = cur.t || Date.now();
  if(!locStill || !isFinite(locStill.lat)) locStill = { lat:cur.lat, lng:cur.lng, since:t, moveN:0 };
  else{
    const d = locDistanceM(locStill, cur);
    if(d > LOC_STILL_R) locStill = { lat:cur.lat, lng:cur.lng, since:t, moveN:0 };
    else if(kmh >= 5){ locStill.moveN = (locStill.moveN || 0) + 1; if(locStill.moveN >= 2) locStill = { lat:cur.lat, lng:cur.lng, since:t, moveN:0 }; }
    else locStill.moveN = 0;
  }
  locStore('loc_still', JSON.stringify(locStill));
}
function locDwell(ms){ const m = Math.max(1, Math.round(ms/60000)); return m < 60 ? `${m} menit` : `${Math.floor(m/60)} jam ${m % 60} menit`; }
function locDiamText(since){ return `sudah ${locDwell(Date.now() - since)} (sejak ${locClock(since)})`; }
/** Nama jalan/area (Nominatim, di-cache) untuk "menuju ..." / "di ...". */
function locStreetFor(m, still){
  if(!locIsFresh(m) || !locHasPos(m)) return '';
  let rec = locStreet[m.id];
  if(!rec) rec = locStreet[m.id] = { name:'', at:0, busy:false, pos:null };
  const moved = !rec.pos || locDistanceM(rec.pos, m) > (still ? 60 : 80);
  if(!rec.busy && moved && Date.now() - rec.at > 60000){
    rec.busy = true;
    locReverse(m.lat, m.lng).then(n=>{ rec.name = n || rec.name; rec.pos = { lat:m.lat, lng:m.lng }; rec.at = Date.now(); rec.busy = false; if(n && activeTab === 'lokasi') renderLokasi(); })
      .catch(()=>{ rec.at = Date.now(); rec.busy = false; });
  }
  return rec.name || '';
}

/** Panggilan ke gps-worker dengan Firebase ID token + X-Family (zero-trust). Gagal = null (tidak pernah melempar). */
async function wkPost(path, body){
  try{
    if(!GPS_WORKER_URL || !familyReady || !familyId || !auth.currentUser) return null;
    const tok = await auth.currentUser.getIdToken();
    const r = await fetch(GPS_WORKER_URL.replace(/\/+$/, '') + path, { method:'POST', headers:{ 'content-type':'application/json', 'authorization':'Bearer ' + tok, 'x-family':familyId }, body:JSON.stringify(body) });
    if(!r.ok) return null;
    return await r.json();
  }catch(e){ return null; }
}

// ----- Antrean offline: trip disimpan lokal dulu, diunggah berurutan saat sinyal kembali -----
function locQLoad(){ try{ return JSON.parse(locStore('loc_tripq') || '[]'); }catch(e){ return []; } }
function locQSave(q){ locStore('loc_tripq', JSON.stringify(q.slice(-30))); }
async function locQFlush(){
  if(locQBusy || !uid || !familyReady || navigator.onLine === false) return;
  const q = locQLoad(); if(!q.length) return;
  locQBusy = true;
  try{
    const keep = [];
    for(let i = 0; i < q.length; i++){
      const it = q[i];
      if(it.uid !== uid){ keep.push(it); continue; }
      try{ await Promise.race([ setDoc(doc(locTripsColRef(uid), it.id), it.data), new Promise((_, rej)=>setTimeout(()=>rej(new Error('timeout')), 10000)) ]); }
      catch(e){ keep.push(...q.slice(i)); break; }
    }
    locQSave(keep);
  }finally{ locQBusy = false; }
}
window.addEventListener('online', ()=>{ locQFlush(); if(locLastPos && locIsSharing()) locWriteState(); });
setInterval(locQFlush, 60000);

// ----- Sinkron Tempat ke worker (geofence GPS tracker oleh cron) -----
let locPlSig = '', locPlTimer = null;
function locSyncPlaces(){
  const arr = locPlaces.map(p=>({ id:p.id, name:p.name, icon:p.icon || '', lat:p.lat, lng:p.lng, radius:p.radius }));
  const sig = JSON.stringify(arr); if(sig === locPlSig) return;
  clearTimeout(locPlTimer);
  locPlTimer = setTimeout(async ()=>{ const r = await wkPost('/api/places/sync', { places:arr }); if(r && r.ok) locPlSig = sig; }, 4000);
}

// ----- Riwayat menempel jalan raya (OSRM/TomTom lewat /api/snap-roads; gagal = polyline biasa) -----
const tdSnapCache = {};
function tdDrawLine(P, S){
  if(TD.lineLayer){ try{ locLayerRoute.removeLayer(TD.lineLayer); }catch(e){} }
  const g = TD.lineLayer = L.layerGroup().addTo(locLayerRoute);
  const pts = S && S.length > 1 ? S : P.map(p=>[p.lat, p.lng]);
  const kmhAt = (i)=> P[Math.min(P.length - 1, Math.max(1, Math.round(i*(P.length - 1)/Math.max(1, pts.length - 1))))].kmh;
  let seg = [pts[0]], col = tdSpeedColor(kmhAt(1));
  for(let i = 1; i < pts.length; i++){
    const c2 = tdSpeedColor(kmhAt(i));
    seg.push(pts[i]);
    if(c2 !== col || i === pts.length - 1){
      L.polyline(seg, { color:'#fff', weight:9, opacity:.9, lineCap:'round', lineJoin:'round' }).addTo(g);
      L.polyline(seg, { color:col, weight:5, opacity:1, lineCap:'round', lineJoin:'round' }).addTo(g);
      seg = [pts[i]]; col = c2;
    }
  }
}
async function tdSnapTrip(tr, D){
  const key = tr.id || ('s' + tr.startAt);
  let S = tdSnapCache[key];
  if(S === undefined){
    const P = D.pts, step = Math.max(1, Math.ceil(P.length/300));
    const pts = P.filter((_, i)=> i % step === 0 || i === P.length - 1).map(p=>[+p.lat.toFixed(6), +p.lng.toFixed(6), p.t]);
    const r = await wkPost('/api/snap-roads', { mode: tr.mode || 'kendara', points: pts });
    S = tdSnapCache[key] = (r && r.ok && r.snapped && r.line && r.line.length > 1) ? r.line : null;
  }
  if(S && TD.tr === tr) tdDrawLine(D.pts, S);
}
async function kdSnapSegments(segs){
  for(const s of segs.slice(0, 12)){
    const step = Math.max(1, Math.ceil(s.seg.length/300));
    const sample = s.seg.filter((_, i)=> i % step === 0 || i === s.seg.length - 1);
    if(sample.length < 2) continue;
    const r = await wkPost('/api/snap-roads', { mode:'kendara', points: sample.map(p=>[p.lat, p.lon, null]) });
    if(r && r.ok && r.snapped && r.line && r.line.length > 1 && kdHistLayer.hasLayer(s.pl)){
      kdHistLayer.removeLayer(s.pl);
      L.polyline(r.line, { color:'#0E9F8E', weight:4, opacity:.9 }).addTo(kdHistLayer);
    }
  }
}

// ----- Pintasan pengaturan anti-mati sesuai merek HP -----
async function locOemInit(){
  const P = nativeFamilyPlugin(), b = document.getElementById('btnOemKeepAlive');
  if(!P || !P.oemInfo || !b) return;
  try{
    const i = await P.oemInfo();
    b.classList.remove('hidden');
    document.getElementById('oemBrandLbl').textContent = '(' + (i.manufacturer || i.brand) + ')';
    document.getElementById('oemHint').textContent = i.label || '';
    b.onclick = ()=>{ Promise.resolve(P.openOemSettings()).then(r=>{ if(!r || !r.opened) showToast('Buka Pengaturan HP › Aplikasi › Buku Kas › Baterai', true); }).catch(()=>{}); };
  }catch(e){}
}
setTimeout(locOemInit, 2500);
// ===================== /UPGRADE-LIFE360 =====================
'''
rep("function locNotify(title, body){ if(locStore('loc_notif') === 'on') appNotify(title, body, false); }\n",
    "function locNotify(title, body){ if(locStore('loc_notif') === 'on') appNotify(title, body, false); }\n" + BLOCK)
# deklarasi let diletakkan di blok; locFenceAt dipakai di locCheckPlaces (dipanggil runtime, setelah blok dievaluasi)
io.open(path, 'w', encoding='utf-8').write(s)
print('OK: index.html di-upgrade')
