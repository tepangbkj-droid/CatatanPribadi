/* =====================================================================================
 * travel-ctx.js — konteks perjalanan (Tahap 1-3). Satu <script>, tanpa dependensi, tanpa query Overpass.
 *
 *   TravelCtx.init({ workerUrl, getPlaces, getPos, getVehicle, showToast, getPresets, usePreset, openParking })
 *   TravelCtx.fresh      -> status kesegaran data: report(src, {at,cached,estimated,ok}), get(src), badge(src), strip(host), camBadge(cam)
 *   TravelCtx.sheet      -> bottom-sheet satu tangan: open({title, html, onAction}) -> { el, body, set(html), close() }
 *   TravelCtx.corridor   -> preset koridor Yamaha Gear 125 + baseline "lebih padat dari biasanya" + /traffic/corridor-check
 *   TravelCtx.geo        -> onGeoEvent (keluar/tiba), onVehiclePos, rekap jam tersering / durasi di luar / jam tidak wajar
 *   TravelCtx.arrive     -> kartu kontekstual saat mendekati area utama
 *   TravelCtx.openHub()  -> sheet ringkas: koridor, rekap geofence (travel-journey.js menambah trip & pin)
 *
 * Semua UI baru: bottom-sheet, ikon SVG monokrom (garis, currentColor), warna dari variabel CSS --tc-* yang
 * mengikuti tema MANUAL html[data-theme="dark"] (tanpa prefers-color-scheme). Status SELALU berupa teks + bentuk ikon, bukan warna saja.
 * Tidak ada auto-play CCTV: pemutar hanya dipasang setelah tombol "Cek CCTV" diketuk.
 * ===================================================================================== */
(function (global) {
  'use strict';
  var D = global.document;
  var P = { workerUrl: '', getPlaces: null, getPos: null, getVehicle: null, showToast: null, getPresets: null, usePreset: null, openParking: null };
  var VEHICLE_NAME = 'Yamaha Gear 125';

  /* ---------- util ---------- */
  function jget(k, d) { try { var v = global.localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } }
  function jset(k, v) { try { global.localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function toast(m, err) { try { if (P.showToast) P.showToast(m, !!err); } catch (e) { /* abaikan */ } }
  function hav(aLat, aLon, bLat, bLon) {
    var r = Math.PI / 180, dLa = (bLat - aLat) * r, dLo = (bLon - aLon) * r;
    var h = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function base() { return String(P.workerUrl || '').replace(/\/+$/, ''); }
  function clock(ms) { try { return new Date(ms).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', hour12: false }).replace('.', ':'); } catch (e) { return ''; } }
  function ok2(n) { return n < 10 ? '0' + n : '' + n; }

  /* ---------- ikon SVG monokrom ---------- */
  var IC = {
    live: '<circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="8.5"/>',
    cache: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    est: '<path d="M3 12c3-5 6-5 9 0s6 5 9 0"/>',
    off: '<circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/>',
    ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    warn: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.5v.01"/>',
    slow: '<path d="M3 12h4l2-3 3 6 2-3h7"/>',
    cctv: '<path d="M3 8.5l12-3.5 2 6.5L5 15z"/><path d="M11 13.5l1 4h5M17 10l4 1"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h6.5a3 3 0 000-6h-5a3 3 0 010-6H16"/>',
    moto: '<circle cx="5.5" cy="16.5" r="3"/><circle cx="18.5" cy="16.5" r="3"/><path d="M5.5 16.5L9.5 9h5l4 7.5M9.5 9L8 6.5H6M14.5 9L16 6h2"/>',
    train: '<rect x="5" y="3" width="14" height="14" rx="3"/><path d="M5 11h14M9 21l2-4M15 21l-2-4"/>',
    wallet: '<rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1"/>',
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>',
    pin: '<path d="M12 21s-7-6.2-7-11a7 7 0 0114 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
    down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    up: '<path d="M12 16V5M7 9l5-5 5 5M5 20h14"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    layers: '<path d="M12 4l9 5-9 5-9-5z"/><path d="M3 14l9 5 9-5"/>',
    cloud: '<path d="M7 18a4.5 4.5 0 01-.5-9A6 6 0 0118 10a4 4 0 010 8z"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>'
  };
  function ic(n, cls) { return '<svg class="tc-i' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (IC[n] || '') + '</svg>'; }

  /* ---------- CSS: variabel tema manual (tanpa prefers-color-scheme) ---------- */
  var CSS = '' +
    ':root{--tc-bg:#fff;--tc-ink:#0f172a;--tc-soft:#475569;--tc-line:#e2e8f0;--tc-chip:#f1f5f9;--tc-accent:#4b2fd9;--tc-accent-ink:#fff;--tc-back:rgba(10,8,25,.55);--tc-live:#166534;--tc-live-bg:#dcfce7;--tc-cache:#92400e;--tc-cache-bg:#fef3c7;--tc-est:#1e40af;--tc-est-bg:#dbeafe;--tc-off:#991b1b;--tc-off-bg:#fee2e2}' +
    'html[data-theme="dark"]{--tc-bg:#111827;--tc-ink:#f3f4f6;--tc-soft:#aab4c5;--tc-line:#2b3547;--tc-chip:#1f2937;--tc-accent:#a78bfa;--tc-accent-ink:#17102e;--tc-back:rgba(0,0,0,.65);--tc-live:#bbf7d0;--tc-live-bg:#14532d;--tc-cache:#fde68a;--tc-cache-bg:#78350f;--tc-est:#bfdbfe;--tc-est-bg:#1e3a8a;--tc-off:#fecaca;--tc-off-bg:#7f1d1d}' +
    '.tc-i{width:18px;height:18px;flex:none;vertical-align:-3px}' +
    '.tc-badge{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;border-radius:99px;font:600 12px/1.25 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;border:1px solid currentColor;white-space:nowrap}' +
    '.tc-badge .tc-i{width:14px;height:14px;vertical-align:-2px}' +
    '.tc-b-live{color:var(--tc-live);background:var(--tc-live-bg)}.tc-b-cache{color:var(--tc-cache);background:var(--tc-cache-bg)}.tc-b-est{color:var(--tc-est);background:var(--tc-est-bg);border-style:dashed}.tc-b-off{color:var(--tc-off);background:var(--tc-off-bg);border-style:dotted}' +
    '.tc-strip{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0}' +
    '.tc-strip .tc-hub{margin-left:auto}' +
    '#tcSheet{position:fixed;inset:0;z-index:100002;background:var(--tc-back);display:flex;align-items:flex-end;justify-content:center}' +
    '#tcSheet .tc-panel{background:var(--tc-bg);color:var(--tc-ink);width:100%;max-width:520px;max-height:86vh;overflow:auto;border-radius:20px 20px 0 0;padding:6px 16px calc(16px + env(safe-area-inset-bottom,0px));box-shadow:0 -8px 30px rgba(0,0,0,.35);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;overscroll-behavior:contain}' +
    '#tcSheet .tc-grab{width:44px;height:5px;border-radius:9px;background:var(--tc-line);margin:6px auto 10px}' +
    '#tcSheet .tc-head{display:flex;align-items:center;gap:8px;margin-bottom:8px}#tcSheet .tc-head h2{flex:1;margin:0;font-size:17px;font-weight:800}' +
    '.tc-btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:48px;padding:0 16px;border-radius:14px;border:1px solid var(--tc-line);background:var(--tc-chip);color:var(--tc-ink);font:700 15px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;cursor:pointer}' +
    '.tc-btn.pri{background:var(--tc-accent);color:var(--tc-accent-ink);border-color:var(--tc-accent)}.tc-btn.sm{min-height:44px;padding:0 12px;font-size:14px}.tc-btn.blk{width:100%}.tc-btn[disabled]{opacity:.55}' +
    '.tc-card{border:1px solid var(--tc-line);background:var(--tc-chip);border-radius:14px;padding:12px;margin:8px 0}.tc-card.hot{border:2px solid var(--tc-accent)}' +
    '.tc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.tc-row.sp{justify-content:space-between}' +
    '.tc-soft{color:var(--tc-soft);font-size:13px}.tc-h3{margin:12px 0 4px;font-size:13px;font-weight:800;letter-spacing:.02em;text-transform:uppercase;color:var(--tc-soft)}' +
    '.tc-big{font-size:22px;font-weight:800}.tc-tag{display:inline-flex;align-items:center;gap:5px;font-weight:700;font-size:13px;padding:3px 8px;border-radius:8px;border:1px solid var(--tc-line);background:var(--tc-bg)}' +
    '.tc-stage{margin-top:8px;border-radius:12px;overflow:hidden}.tc-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}' +
    '.tc-in{width:100%;min-height:46px;padding:8px 10px;border-radius:12px;border:1px solid var(--tc-line);background:var(--tc-bg);color:var(--tc-ink);font:15px system-ui,sans-serif;box-sizing:border-box}';
  function injectCss() {
    if (!D || D.getElementById('tc-css')) return;
    var s = D.createElement('style'); s.id = 'tc-css'; s.textContent = CSS; (D.head || D.documentElement).appendChild(s);
  }

  /* =====================================================================================
   * TAHAP 1 — kesegaran data: Live / Cache / Estimasi / Offline + umur data
   * ===================================================================================== */
  var SRC = {
    gps:      { name: 'GPS GS10G',   live: 120e3,      dead: 30 * 60e3 },
    geofence: { name: 'Geofence',    live: 10 * 60e3,  dead: 6 * 3600e3 },
    traffic:  { name: 'Trafik',      live: 6 * 60e3,   dead: 60 * 60e3 },
    bmkg:     { name: 'Cuaca BMKG',  live: 3 * 3600e3, dead: 12 * 3600e3 },
    cctv:     { name: 'CCTV publik', live: 2 * 3600e3, dead: 7 * 86400e3 }
  };
  var LABEL = { live: 'Live', cache: 'Cache', est: 'Estimasi', off: 'Offline' };
  var FKEY = 'tc_fresh_v1';
  var fmem = null, fSaveAt = 0;
  function fload() { if (!fmem) fmem = jget(FKEY, {}) || {}; return fmem; }
  function ageText(ms) {
    if (!(ms >= 0)) return '';
    if (ms < 45e3) return 'baru saja';
    var m = Math.round(ms / 60e3); if (m < 60) return m + 'm lalu';
    var h = Math.floor(ms / 3600e3); if (h < 24) return h + 'j lalu';
    return Math.floor(ms / 86400e3) + 'h lalu';
  }
  /** Catat hasil pengambilan data. rec: { at (ms data dibuat), cached, estimated, ok }. Field yang tak diisi mewarisi catatan sebelumnya. */
  function freshReport(key, rec) {
    if (!SRC[key]) return;
    var o = fload(), prev = o[key] || {}, n = {};
    n.at = rec && rec.at != null ? +rec.at : (prev.at || 0);
    n.cached = !!(rec && rec.cached); n.estimated = !!(rec && rec.estimated);
    n.ok = !(rec && rec.ok === false);
    o[key] = n;
    var now = Date.now();
    if (now - fSaveAt > 4000) { fSaveAt = now; jset(FKEY, o); }
    try { global.dispatchEvent(new CustomEvent('tc:fresh', { detail: { key: key } })); } catch (e) { /* abaikan */ }
  }
  function freshState(key, now) {
    var d = SRC[key], r = fload()[key]; now = now || Date.now();
    if (!d || !r || !r.at) return { key: key, name: d ? d.name : key, state: 'off', label: LABEL.off, age: '', text: 'Offline · belum ada data', at: 0 };
    var age = Math.max(0, now - r.at), st;
    var devOff = global.navigator && global.navigator.onLine === false;
    if (r.ok === false || age > d.dead) st = 'off';
    else if (r.estimated) st = 'est';
    else if (r.cached || devOff || age > d.live) st = 'cache';
    else st = 'live';
    var a = ageText(age);
    return { key: key, name: d.name, state: st, label: LABEL[st], age: a, text: LABEL[st] + (a ? ' · ' + a : ''), at: r.at };
  }
  function badgeHtml(s) {
    if (typeof s === 'string') s = freshState(s);
    return '<span class="tc-badge tc-b-' + s.state + '" role="status">' + ic(s.state) + '<span>' + esc(s.name) + '</span><b>' + esc(s.text) + '</b></span>';
  }
  /** Badge per kamera: Offline (ditandai offline / cooldown), Estimasi (koordinat perkiraan), Cache (belum diverifikasi), Live (terverifikasi). */
  function camState(cam) {
    var H = global.CctvPublic && global.CctvPublic.health, h = H && cam && cam.id ? H.get(cam.id) : null, now = Date.now();
    var st, extra = '';
    if (h && h.cd > now) { st = 'off'; extra = ' · cooldown ' + Math.ceil((h.cd - now) / 3600e3) + 'j'; }
    else if (cam && cam.status === 'offline') st = 'off';
    else if (cam && cam.approx) st = 'est';
    else if (cam && cam.status === 'live') st = 'live';
    else st = 'cache';
    var at = h && h.okAt ? h.okAt : (fload().cctv || {}).at || 0, a = at ? ageText(now - at) : '';
    return { key: 'cctv', name: 'Kamera', state: st, label: LABEL[st], age: a, text: LABEL[st] + (a ? ' · ' + (h && h.okAt ? 'tersambung ' : 'data ') + a : '') + extra };
  }
  function camBadge(cam) { return badgeHtml(camState(cam)); }
  var STRIP_KEYS = ['gps', 'geofence', 'traffic', 'bmkg', 'cctv'];
  function stripHtml() { return STRIP_KEYS.map(function (k) { return badgeHtml(k); }).join('') + '<button type="button" class="tc-btn sm tc-hub" data-tc-hub="1">' + ic('route') + 'Perjalanan</button>'; }
  function renderStrips() { var l = D.querySelectorAll('.tc-strip'); for (var i = 0; i < l.length; i++) l[i].innerHTML = stripHtml(); }
  /** Pasang strip status di depan elemen host (di luar area yang di-render ulang). Dipanggil berulang aman. */
  function mountStrip(hostId) {
    injectCss();
    var host = D.getElementById(hostId); if (!host || !host.parentNode) return null;
    var prev = host.previousElementSibling;
    if (prev && prev.classList && prev.classList.contains('tc-strip') && prev.getAttribute('data-for') === hostId) return prev;
    var s = D.createElement('div'); s.className = 'tc-strip'; s.setAttribute('data-for', hostId); s.setAttribute('role', 'group'); s.setAttribute('aria-label', 'Status kesegaran data'); s.innerHTML = stripHtml();
    host.parentNode.insertBefore(s, host); return s;
  }
  var fresh = { report: freshReport, get: freshState, badge: badgeHtml, camState: camState, camBadge: camBadge, ageText: ageText, mountStrip: mountStrip, render: renderStrips };

  /* =====================================================================================
   * Bottom-sheet satu tangan
   * ===================================================================================== */
  var sheetCur = null;
  function sheetClose() {
    if (!sheetCur) return; var s = sheetCur; sheetCur = null;
    try { if (global.CctvPublic && global.CctvPublic.closePlayer) global.CctvPublic.closePlayer(); } catch (e) { /* abaikan */ }
    try { s.el.remove(); } catch (e) { /* abaikan */ }
    if (s.onClose) { try { s.onClose(); } catch (e) { /* abaikan */ } }
    D.removeEventListener('keydown', onKey);
  }
  function onKey(e) { if (e.key === 'Escape') sheetClose(); }
  /** open({ title, html, onAction(name, el, ctl), onClose }) -> ctl. Elemen [data-tc="nama"] di dalamnya memanggil onAction. */
  function sheetOpen(o) {
    injectCss(); sheetClose();
    var el = D.createElement('div'); el.id = 'tcSheet'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', o.title || 'Perjalanan');
    el.innerHTML = '<div class="tc-panel"><div class="tc-grab" aria-hidden="true"></div><div class="tc-head"><h2></h2><button type="button" class="tc-btn sm" data-tc="__close" aria-label="Tutup">' + ic('close') + 'Tutup</button></div><div class="tc-body"></div></div>';
    el.querySelector('h2').textContent = o.title || '';
    var body = el.querySelector('.tc-body'); body.innerHTML = o.html || '';
    var ctl = { el: el, body: body, close: sheetClose, onClose: o.onClose,
      set: function (h) { body.innerHTML = h; }, title: function (t) { el.querySelector('h2').textContent = t; } };
    el.addEventListener('click', function (e) {
      if (e.target === el) { sheetClose(); return; }
      var b = e.target.closest('[data-tc]'); if (!b || !el.contains(b)) return;
      var a = b.getAttribute('data-tc'); if (a === '__close') { sheetClose(); return; }
      if (o.onAction) { try { o.onAction(a, b, ctl); } catch (er) { toast('Gagal: ' + (er && er.message || er), true); } }
    });
    D.addEventListener('keydown', onKey);
    D.body.appendChild(el); sheetCur = ctl;
    return ctl;
  }
  var sheet = { open: sheetOpen, close: sheetClose, isOpen: function () { return !!sheetCur; } };

  /* =====================================================================================
   * CCTV terdekat (dataset kolumnar) + pemutar hanya setelah diketuk
   * ===================================================================================== */
  function cctvAround(lat, lon, o) {
    var CP = global.CctvPublic; o = o || {};
    if (!CP || !CP.getDb) return Promise.resolve({ list: [], radius: 0, error: 'modul CCTV belum dimuat' });
    return CP.getDb().then(function (db) {
      var r = CP.findNearbyLiveCctv(db, lat, lon, { maxRadiusM: 350, limit: 2, bearingDeg: o.bearingDeg });
      if (r.length) return { list: r, radius: 350 };
      r = CP.findNearbyLiveCctv(db, lat, lon, { maxRadiusM: 800, limit: 2, bearingDeg: o.bearingDeg });   // fallback 800 m
      return { list: r, radius: 800 };
    }).catch(function (e) { return { list: [], radius: 0, error: (e && e.message) || 'dataset CCTV gagal dimuat' }; });
  }
  function cctvCards(res, hot) {
    if (res.error) return '<div class="tc-card tc-soft">CCTV tidak dapat dimuat: ' + esc(res.error) + '</div>';
    if (!res.list.length) return '<div class="tc-card tc-soft">' + ic('cctv') + ' Tidak ada CCTV hidup dalam radius ' + (res.radius || 800) + ' m (kamera perkiraan, offline, portal, dan cooldown tidak dipakai).</div>';
    return res.list.map(function (x, i) {
      var c = x.cam;
      return '<div class="tc-card' + (hot ? ' hot' : '') + '"><div class="tc-row sp"><b>' + ic('cctv') + ' ' + esc(x.title) + '</b><span class="tc-tag">' + Math.round(x.dist) + ' m</span></div>' +
        '<div class="tc-row" style="margin:6px 0">' + camBadge(c) + (x.ahead ? '<span class="tc-tag">Di depan arah laju</span>' : '') + '</div>' +
        '<button type="button" class="tc-btn ' + (hot ? 'pri ' : '') + 'blk" data-tc="cctv" data-i="' + i + '">' + ic('cctv') + 'Cek CCTV</button><div class="tc-stage" data-stage="' + i + '"></div></div>';
    }).join('') + '<div class="tc-soft">Radius pencarian ' + res.radius + ' m. Video baru diputar setelah tombol diketuk, berhenti otomatis setelah 3 menit.</div>';
  }
  function playCctv(ctl, res, i) {
    var x = res.list[i], st = ctl.body.querySelector('[data-stage="' + i + '"]'); if (!x || !st) return;
    if (!global.CctvPublic || !global.CctvPublic.mount) { toast('Modul CCTV belum dimuat', true); return; }
    try { global.CctvPublic.setWorker(base()); } catch (e) { /* abaikan */ }
    var l = ctl.body.querySelectorAll('.tc-stage'); for (var k = 0; k < l.length; k++) if (l[k] !== st) l[k].innerHTML = '';
    global.CctvPublic.mount(x.cam, st);        // satu pemutar aktif sekaligus; mount() menutup pemutar sebelumnya
  }

  /* =====================================================================================
   * TAHAP 2 — koridor + baseline + geofence keluar
   * ===================================================================================== */
  // Koordinat titik koridor = PERKIRAAN; TomTom memetakan ke ruas jalan terdekat. Ubah lewat TravelCtx.corridor.save(...) bila perlu.
  var PRESETS = [{
    id: 'gear125', name: 'Margonda – Rasuna Said', vehicle: VEHICLE_NAME,
    points: [{ n: 'Margonda', lat: -6.3705, lon: 106.8338 }, { n: 'Pasar Minggu', lat: -6.2845, lon: 106.8445 }, { n: 'MT Haryono', lat: -6.2500, lon: 106.8610 }, { n: 'Rasuna Said', lat: -6.2275, lon: 106.8300 }]
  }];
  var CORR_KEY = 'tc_corridors_v1', BASE_KEY = 'tc_corr_base_v1', BASE_N_CAP = 20, MARGIN = 0.12, MIN_N = 3;
  function corridors() { var c = jget(CORR_KEY, null); return Array.isArray(c) && c.length ? c : PRESETS; }
  function slotOf(d) { d = d || new Date(); return (d.getDay() === 0 || d.getDay() === 6 ? 'e' : 'w') + Math.floor((d.getHours() * 60 + d.getMinutes()) / 30); }
  var STAT_RANK = { lancar: 0, tersendat: 1, padat: 2 }, STAT_ICON = { lancar: 'ok', tersendat: 'slow', padat: 'warn' }, STAT_LABEL = { lancar: 'Lancar', tersendat: 'Tersendat', padat: 'Padat' };
  /** Perbarui baseline (rata-rata berjalan, maks BASE_N_CAP sampel) dan nilai "lebih padat dari biasanya" untuk koridor + slot 30 menit. */
  function baselineUpdate(corrId, ratio, when) {
    var all = jget(BASE_KEY, {}) || {}, c = all[corrId] || (all[corrId] = {}), s = slotOf(when), b = c[s] || { n: 0, m: 0 };
    var denser = b.n >= MIN_N && ratio < b.m - MARGIN;            // dinilai terhadap baseline SEBELUM sampel ini ikut dihitung
    var prevMean = b.n >= MIN_N ? b.m : null;
    var n = Math.min(BASE_N_CAP, b.n + 1); b.m = +(b.m + (ratio - b.m) / n).toFixed(4); b.n = n; c[s] = b; jset(BASE_KEY, all);
    return { denser: denser, baseline: prevMean, n: b.n - 0, slot: s };
  }
  var corrMemo = {};
  function corridorFetch(points) {
    var q = points.map(function (p) { return p.lat.toFixed(4) + ',' + p.lon.toFixed(4); }).join(';');
    var memo = corrMemo[q]; if (memo && Date.now() - memo.t < 60e3) return Promise.resolve(memo.j);
    if (!base()) return Promise.reject(new Error('Worker belum diisi'));
    var ctl = typeof AbortController === 'function' ? new AbortController() : null, to = setTimeout(function () { if (ctl) ctl.abort(); }, 12000);
    return fetch(base() + '/traffic/corridor-check?points=' + encodeURIComponent(q), ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; }).then(function (j) { j._http = r.status; return j; }); })
      .then(function (j) {
        if (!j || !j.ok) { var e = new Error((j && j.error) || 'gagal'); e.http = j && j._http; throw e; }
        corrMemo[q] = { t: Date.now(), j: j };
        fresh.report('traffic', { at: j.at, cached: j.cache === 'HIT', ok: true });          // umur sebenarnya = waktu Worker mengambil data TomTom
        return j;
      }, function (e) { fresh.report('traffic', { ok: false }); throw e.name === 'AbortError' ? new Error('Server lalu lintas lambat') : e; })
      .then(function (j) { clearTimeout(to); return j; }, function (e) { clearTimeout(to); throw e; });
  }
  function statusHtml(st, ratio) {
    return '<span class="tc-tag">' + ic(STAT_ICON[st] || 'warn') + (STAT_LABEL[st] || st) + (ratio != null ? ' · ' + Math.round(ratio * 100) + '%' : '') + '</span>';
  }
  function corridorCheck(id) {
    var c = corridors().filter(function (x) { return x.id === id; })[0] || corridors()[0];
    return corridorFetch(c.points).then(function (j) {
      var b = baselineUpdate(c.id, j.ratio);
      return { corridor: c, data: j, denser: b.denser, baseline: b.baseline, samples: b.n };
    });
  }
  function openCorridor(id) {
    var c = corridors().filter(function (x) { return x.id === id; })[0] || corridors()[0], res = null;
    var ctl = sheetOpen({ title: 'Koridor ' + c.name, html: '<div class="tc-soft">Memeriksa lalu lintas…</div>', onAction: function (a, b) {
      if (a === 'again') run(true);
      else if (a === 'cctv') playCctv(ctl, res.cams, +b.getAttribute('data-i'));
    } });
    function run() {
      ctl.set('<div class="tc-soft">Memeriksa lalu lintas ' + esc(c.vehicle || '') + '…</div>');
      corridorCheck(c.id).then(function (r) {
        var j = r.data, w = j.worstPoint;
        return cctvAround(w.lat, w.lon).then(function (cams) {
          res = { r: r, cams: cams };
          var hot = j.status !== 'lancar';
          ctl.set('<div class="tc-row sp"><div><div class="tc-big">' + statusHtml(j.status, j.ratio) + '</div>' +
            '<div class="tc-soft">' + j.currentSpeed + ' km/j dari ' + j.freeFlowSpeed + ' km/j (titik terpadat)</div></div>' + badgeHtml('traffic') + '</div>' +
            (r.denser ? '<div class="tc-card hot">' + ic('warn') + ' <b>Lebih padat dari biasanya</b><div class="tc-soft">Rata-rata slot ini ' + Math.round(r.baseline * 100) + '% (dari ' + r.samples + ' sampel).</div></div>'
              : '<div class="tc-soft" style="margin:6px 0">' + (r.baseline == null ? 'Baseline slot ini baru ' + r.samples + ' sampel (butuh ' + MIN_N + ').' : 'Normal untuk slot ini (rata-rata ' + Math.round(r.baseline * 100) + '%).') + '</div>') +
            '<div class="tc-h3">Per titik</div>' + j.points.map(function (p, i) {
              return '<div class="tc-row sp" style="padding:4px 0"><span>' + esc(c.points[i] ? c.points[i].n : 'Titik ' + (i + 1)) + '</span>' + (p.status === 'unknown' ? '<span class="tc-tag">' + ic('off') + 'Tanpa data</span>' : statusHtml(p.status, p.ratio)) + '</div>';
            }).join('') +
            '<div class="tc-h3">CCTV dekat titik terpadat</div>' + cctvCards(cams, hot) +
            '<div style="margin-top:10px"><button type="button" class="tc-btn blk" data-tc="again">' + ic('route') + 'Periksa ulang</button></div>');
        });
      }).catch(function (e) {
        ctl.set('<div class="tc-card">' + ic('off') + ' <b>Lalu lintas tidak tersedia</b><div class="tc-soft">' + esc(e.message || 'gagal') + (e.http === 429 ? ' (kuota TomTom).' : '') + '</div></div>' + badgeHtml('traffic') +
          '<div style="margin-top:10px"><button type="button" class="tc-btn blk" data-tc="again">Coba lagi</button></div>');
      });
    }
    run();
    return ctl;
  }
  var corridor = { list: corridors, check: corridorCheck, open: openCorridor, save: function (arr) { return jset(CORR_KEY, arr); }, baseline: function () { return jget(BASE_KEY, {}); } };

  /* ---------- rekap geofence (Tahap 3.2): localStorage saja, tanpa tabel D1 ---------- */
  var GLOG_KEY = 'tc_geo_log_v1', GLOG_MAX = 300, ALERT_CD_KEY = 'tc_geo_alert_cd_v1', ALERT_CD_MS = 15 * 60e3;
  function glog() { var a = jget(GLOG_KEY, []); return Array.isArray(a) ? a : []; }
  function glogAdd(e) {            // e: { s:'p'|'v', t:'l'|'e', pid, pn, at }
    var a = glog();
    var last = a.length ? a[a.length - 1] : null;
    if (last && last.s === e.s && last.t === e.t && last.pid === e.pid && Math.abs(e.at - last.at) < 120e3) return;   // dedupe laporan ganda (klien + push)
    a.push(e); if (a.length > GLOG_MAX) a = a.slice(a.length - GLOG_MAX); jset(GLOG_KEY, a);
  }
  /** Statistik per subjek: jam keluar tersering, rata-rata durasi di luar (keluar -> masuk lagi di tempat yang sama), dan penanda jam tidak wajar. */
  function geoStats(subject) {
    var s = subject === 'vehicle' ? 'v' : 'p', ev = glog().filter(function (e) { return e.s === s; }).sort(function (a, b) { return a.at - b.at; });
    var hist = []; for (var h = 0; h < 24; h++) hist[h] = 0;
    var open = {}, durs = [], places = {};
    ev.forEach(function (e) {
      var hr = new Date(e.at).getHours();
      if (e.t === 'l') { hist[hr]++; open[e.pid] = e.at; var p = places[e.pid] || (places[e.pid] = { name: e.pn, out: 0, durs: [] }); p.out++; }
      else if (open[e.pid] != null) { var d = e.at - open[e.pid]; delete open[e.pid]; if (d > 0 && d < 3 * 86400e3) { durs.push(d); (places[e.pid] || (places[e.pid] = { name: e.pn, out: 0, durs: [] })).durs.push(d); } }
    });
    var total = hist.reduce(function (a, b) { return a + b; }, 0);
    // jam tidak wajar: kejadian ini nyaris tak punya pembanding di jam sekitarnya (+-1 jam) pada riwayat lain (butuh >= 8 riwayat lain)
    function unusual(hr) { if (total < 9) return false; var near = hist[(hr + 23) % 24] + hist[hr] + hist[(hr + 1) % 24]; return (near - 1) / (total - 1) < 0.05; }
    var order = hist.map(function (n, i) { return { h: i, n: n }; }).filter(function (x) { return x.n > 0; }).sort(function (a, b) { return b.n - a.n; });
    var avg = durs.length ? durs.reduce(function (a, b) { return a + b; }, 0) / durs.length : null;
    var odd = ev.filter(function (e) { return e.t === 'l' && unusual(new Date(e.at).getHours()); }).slice(-5).map(function (e) { return { at: e.at, place: e.pn }; });
    return { subject: subject, total: total, topHours: order.slice(0, 3), avgOutMs: avg, places: places, odd: odd, unusual: unusual, openOut: Object.keys(open).length };
  }
  function durText(ms) { if (ms == null) return '-'; var m = Math.round(ms / 60e3); return m < 60 ? m + ' mnt' : Math.floor(m / 60) + ' j ' + (m % 60) + ' mnt'; }

  /* ---------- keluar geofence: sheet + cooldown 15 menit per subjek+area ---------- */
  function alertKey(subject, ev) {
    var area = ev.placeId ? String(ev.placeId) : (isFinite(ev.lat) && isFinite(ev.lon) ? (+ev.lat).toFixed(3) + ',' + (+ev.lon).toFixed(3) : 'x');
    return subject + '|' + area;
  }
  function alertCooldown(key, consume) {
    var m = jget(ALERT_CD_KEY, {}) || {}, now = Date.now(), t = m[key] || 0;
    if (now - t < ALERT_CD_MS) return true;
    if (consume) { m[key] = now; Object.keys(m).forEach(function (k) { if (now - m[k] > 3600e3) delete m[k]; }); jset(ALERT_CD_KEY, m); }
    return false;
  }
  function normSub(v) { v = String(v || '').toLowerCase(); return /leave|exit|keluar/.test(v) ? 'leave' : /enter|arrive|tiba|masuk/.test(v) ? 'enter' : ''; }
  function subjectOf(ev) {
    var s = String(ev.subject || ev.source || '').toLowerCase();
    return /vehicle|motor|gear|gs10|tracker/.test(s) ? 'vehicle' : 'person';
  }
  /** ev: { sub|type: 'leave'|'enter'|'arrive', subject|source: 'vehicle'|'family'|'person', who, placeId, placeName, lat, lon, atMs, via: 'fg'|'push' } */
  function onGeoEvent(ev) {
    ev = ev || {}; var sub = normSub(ev.sub || ev.type); if (!sub) return false;
    var subject = subjectOf(ev), at = +ev.atMs || +ev.ts || Date.now(), lat = parseFloat(ev.lat), lon = parseFloat(ev.lon != null ? ev.lon : ev.lng);
    glogAdd({ s: subject === 'vehicle' ? 'v' : 'p', t: sub === 'leave' ? 'l' : 'e', pid: String(ev.placeId || ev.placeName || 'x'), pn: ev.placeName || '', at: at });
    if (sub !== 'leave') return false;
    if (!(isFinite(lat) && isFinite(lon))) {                      // tanpa koordinat: pakai posisi terakhir subjek
      var q = subject === 'vehicle' && P.getVehicle ? P.getVehicle() : (P.getPos ? P.getPos() : null);
      if (q && isFinite(q.lat)) { lat = +q.lat; lon = +(q.lng != null ? q.lng : q.lon); }
    }
    if (!(isFinite(lat) && isFinite(lon))) return false;
    if (Date.now() - at > 30 * 60e3) return false;                // kejadian lama (notifikasi basi): tidak dialarm ulang
    if (alertCooldown(alertKey(subject, ev), true)) return false;
    openExitSheet({ subject: subject, who: ev.who, placeName: ev.placeName, lat: lat, lon: lon, at: at });
    return true;
  }
  // batas harian LOKAL panggilan TomTom dari alert keluar geofence (cek koridor manual tidak dibatasi): melindungi kuota gratis
  var TT_LIMIT = 120;
  function ttBudgetOk() {
    var k = 'tc_tt_day_v1', d = new Date().toISOString().slice(0, 10), o = jget(k, null);
    if (!o || o.d !== d) o = { d: d, n: 0 };
    if (o.n >= TT_LIMIT) return false;
    o.n++; jset(k, o); return true;
  }
  function openExitSheet(o) {
    var who = o.subject === 'vehicle' ? VEHICLE_NAME : (o.who || 'Anggota keluarga'), res = { cams: null };
    var ctl = sheetOpen({ title: 'Keluar area' + (o.placeName ? ' ' + o.placeName : ''), html: '', onAction: function (a, b) { if (a === 'cctv') playCctv(ctl, res.cams, +b.getAttribute('data-i')); } });
    function head(trafHtml) {
      return '<div class="tc-row sp"><b>' + ic(o.subject === 'vehicle' ? 'moto' : 'pin') + ' ' + esc(who) + '</b><span class="tc-tag">' + ic('clock') + clock(o.at) + '</span></div>' +
        '<div class="tc-card"><div class="tc-h3" style="margin-top:0">Lalu lintas di sekitar titik keluar</div>' + trafHtml + '</div>';
    }
    ctl.set(head('<div class="tc-soft">Memeriksa…</div>') + '<div class="tc-soft">Mencari CCTV terdekat…</div>');
    var tp = (ttBudgetOk() ? corridorFetch([{ lat: o.lat, lon: o.lon }]) : Promise.reject(new Error('Batas harian lokal ' + TT_LIMIT + ' pengecekan trafik tercapai'))).then(function (j) {
      return '<div class="tc-row sp">' + statusHtml(j.status, j.ratio) + badgeHtml('traffic') + '</div><div class="tc-soft">' + j.currentSpeed + ' km/j dari ' + j.freeFlowSpeed + ' km/j</div>';
    }, function (e) { return '<div class="tc-row sp"><span class="tc-tag">' + ic('off') + 'Tidak tersedia</span>' + badgeHtml('traffic') + '</div><div class="tc-soft">' + esc(e.message || 'gagal') + '</div>'; });
    var traf = '';
    Promise.all([tp, cctvAround(o.lat, o.lon)]).then(function (r) {
      traf = r[0]; res.cams = r[1];
      if (sheetCur !== ctl) return;
      ctl.set(head(traf) + '<div class="tc-h3">CCTV terdekat</div>' + cctvCards(r[1], true) +      // keluar geofence: selalu ditonjolkan
        '<div style="margin-top:8px"><a class="tc-btn blk" href="https://maps.google.com/?q=' + o.lat.toFixed(6) + ',' + o.lon.toFixed(6) + '" target="_blank" rel="noopener">' + ic('pin') + 'Buka di peta</a></div>');
    });
    return ctl;
  }
  // deteksi keluar untuk motor saat aplikasi di latar depan (server tetap mengirim push; cooldown mencegah dobel)
  var vIn = null, vInAt = 0, vCnt = {};
  function onVehiclePos(pos) {
    if (!pos || !isFinite(pos.lat) || !isFinite(pos.lng != null ? pos.lng : pos.lon)) return;
    var lat = +pos.lat, lon = +(pos.lng != null ? pos.lng : pos.lon), places = P.getPlaces ? (P.getPlaces() || []) : [], now = Date.now();
    if (!places.length) return;
    var stale = vIn === null || now - vInAt > 10 * 60e3;
    var cur = {}; places.forEach(function (pl) { if (pl.active === false) return; var d = hav(lat, lon, +pl.lat, +pl.lng), was = !stale && vIn && vIn[pl.id]; cur[pl.id] = was ? d <= pl.radius * 1.15 : d <= pl.radius; });
    if (!stale) {
      places.forEach(function (pl) {
        if (pl.active === false) return;
        if (!!(vIn && vIn[pl.id]) && !cur[pl.id]) {            // sebelumnya di dalam, sekarang di luar: butuh 2 sampel berturut-turut
          vCnt[pl.id] = (vCnt[pl.id] || 0) + 1;
          if (vCnt[pl.id] >= 2) { vCnt[pl.id] = 0; onGeoEvent({ sub: 'leave', subject: 'vehicle', placeId: pl.id, placeName: pl.name, lat: lat, lon: lon, atMs: now, via: 'fg' }); }
          else cur[pl.id] = true;                               // tahan status "di dalam" sampai sampel kedua
        } else vCnt[pl.id] = 0;
      });
    }
    vIn = cur; vInAt = now;
  }
  /** Tap notifikasi: payload SW { sub, source, lat, lon, ts, body } atau FCM data { type:'geo_leave', name, lat, lng, at }. */
  function fromPush(o) {
    o = o || {}; var sub = o.sub || o.type, who = o.name || o.who, place = o.placeName;
    if (o.body) { var m = /^\W*(.+?) baru saja KELUAR dari area (.+?) pada/.exec(String(o.body)); if (m) { who = who || m[1]; place = place || m[2]; } }
    return onGeoEvent({ sub: sub, subject: o.source || (o.senderId && /tracker|gs10/i.test(o.senderId) ? 'vehicle' : ''), who: who, placeName: place, placeId: o.placeId, lat: o.lat, lon: o.lon != null ? o.lon : o.lng, atMs: o.ts || o.at, via: 'push' });
  }
  var geo = { onGeoEvent: onGeoEvent, onVehiclePos: onVehiclePos, fromPush: fromPush, stats: geoStats, log: glog, cooldownLeftMs: function (subject, ev) { var m = jget(ALERT_CD_KEY, {}) || {}, t = m[alertKey(subject, ev)] || 0; return Math.max(0, ALERT_CD_MS - (Date.now() - t)); }, openExitSheet: openExitSheet };

  /* =====================================================================================
   * TAHAP 3 — kartu aksi kontekstual saat mendekati area utama
   * ===================================================================================== */
  // Koordinat bawaan = PERKIRAAN (belum diverifikasi lapangan). Geofence milik pengguna dengan nama yang mirip menimpa koordinat ini otomatis;
  // atau simpan sendiri lewat TravelCtx.arrive.setAreas([...]).
  var AREAS = [
    { id: 'rumah', name: 'Rumah Beji', kind: 'home', lat: -6.3725, lon: 106.8265, r: 300, match: /beji|rumah/i },
    { id: 'krl_depokbaru', name: 'Stasiun KRL Depok Baru', kind: 'transit', mode: 'KRL', lat: -6.3915, lon: 106.8186, r: 350, match: /depok\s*baru/i },
    { id: 'krl_cawang', name: 'Stasiun KRL Cawang', kind: 'transit', mode: 'KRL', lat: -6.2426, lon: 106.8587, r: 350, match: /cawang/i },
    { id: 'lrt_cawang', name: 'LRT Cawang', kind: 'transit', mode: 'LRT', lat: -6.2430, lon: 106.8690, r: 350, match: /lrt\s*cawang/i },
    { id: 'lrt_dukuhatas', name: 'LRT Dukuh Atas', kind: 'transit', mode: 'LRT', lat: -6.2008, lon: 106.8226, r: 350, match: /dukuh\s*atas/i },
    { id: 'lrt_setiabudi', name: 'LRT Setiabudi', kind: 'transit', mode: 'LRT', lat: -6.2134, lon: 106.8307, r: 350, match: /setiabudi/i },
    { id: 'gps', name: 'Green Pramuka Square', kind: 'outlet', lat: -6.1700, lon: 106.8654, r: 300, match: /pramuka|green/i }
  ];
  var AREA_KEY = 'tc_areas_v1', ARR_CD_KEY = 'tc_arrive_cd_v1', ARR_CD_MS = 30 * 60e3;
  function areas() {
    var ov = jget(AREA_KEY, null), list = Array.isArray(ov) && ov.length ? ov : AREAS, pl = P.getPlaces ? (P.getPlaces() || []) : [];
    return list.map(function (a) {
      var m = a.match instanceof RegExp ? a.match : null, hit = null;
      if (m) for (var i = 0; i < pl.length; i++) if (m.test(String(pl[i].name || '')) && isFinite(pl[i].lat) && isFinite(pl[i].lng)) { hit = pl[i]; break; }
      return hit ? { id: a.id, name: a.name, kind: a.kind, mode: a.mode, lat: +hit.lat, lon: +hit.lng, r: Math.max(a.r, +hit.radius || 0) } : a;
    });
  }
  var stopMem = { vehicle: null };
  function nearestArea(lat, lon) {
    var best = null; areas().forEach(function (a) { var d = hav(lat, lon, a.lat, a.lon); if (d <= a.r && (!best || d < best.d)) best = { a: a, d: d }; });
    return best;
  }
  function arrCd(key, consume) {
    var m = jget(ARR_CD_KEY, {}) || {}, now = Date.now();
    if (now - (m[key] || 0) < ARR_CD_MS) return true;
    if (consume) { m[key] = now; jset(ARR_CD_KEY, m); } return false;
  }
  function weatherFor(lat, lon) {
    if (!base()) return Promise.reject(new Error('Worker belum diisi'));
    return fetch(base() + '/api/bmkg?type=weather&lat=' + lat.toFixed(4) + '&lon=' + lon.toFixed(4), { cache: 'no-store' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || 'HTTP ' + r.status); return j; }); })
      .then(function (j) { fresh.report('bmkg', { at: j.fetchedAt || j.at || Date.now(), cached: !!j.stale, ok: true }); return j; }, function (e) { fresh.report('bmkg', { ok: false }); throw e; });
  }
  /** Satu kartu per kemunculan: motor berhenti > transit > outlet/harian. */
  function arriveCheck(subject, lat, lon, speedKmh) {
    if (sheetCur) return false;                                  // jangan menimpa sheet lain yang sedang dibuka
    var near = nearestArea(lat, lon); if (!near) return false;
    var a = near.a, kind;
    if (subject === 'vehicle') { if (!(speedKmh < 3)) { stopMem.vehicle = null; return false; } var t = stopMem.vehicle || (stopMem.vehicle = Date.now()); if (Date.now() - t < 90e3) return false; kind = 'motor'; }
    else kind = a.kind === 'transit' ? 'transit' : 'outlet';
    var key = subject + '|' + a.id + '|' + kind; if (arrCd(key, true)) return false;
    showArrival(kind, a, near.d, lat, lon);
    return true;
  }
  function showArrival(kind, a, dist, lat, lon) {
    var res = { cams: null }, ctl;
    function act(name, b) {
      if (name === 'cctv') return playCctv(ctl, res.cams, +b.getAttribute('data-i'));
      if (name === 'lock') { if (P.openParking) P.openParking({ engine: false, lat: lat, lon: lon }); else global.location.href = './?parking=1'; sheetClose(); }
      else if (name === 'cutoff') { if (P.openParking) P.openParking({ engine: true, lat: lat, lon: lon }); else global.location.href = './?parking=1&engine=cutoff'; sheetClose(); }
      else if (name === 'preset') { var id = b.getAttribute('data-id'); sheetClose(); if (P.usePreset) P.usePreset(id); }
      else if (name === 'weather') loadOutside();
    }
    ctl = sheetOpen({ title: kind === 'motor' ? 'Motor berhenti di ' + a.name : kind === 'transit' ? 'Tiba di ' + a.name : 'Di ' + a.name, html: '', onAction: act });
    var top = '<div class="tc-row sp"><b>' + ic(kind === 'motor' ? 'moto' : kind === 'transit' ? 'train' : 'wallet') + ' ' + esc(a.name) + '</b><span class="tc-tag">' + Math.round(dist) + ' m dari pusat area</span></div>';
    if (kind === 'motor') {
      ctl.set(top + '<div class="tc-soft" style="margin:6px 0">' + esc(VEHICLE_NAME) + ' diam di sekitar area ini.</div>' +
        '<button type="button" class="tc-btn pri blk" data-tc="lock">' + ic('lock') + 'Kunci parkir pintar</button>' +
        '<div style="height:8px"></div><button type="button" class="tc-btn blk" data-tc="cutoff">' + ic('warn') + 'Cut-off mesin</button>' +
        '<div class="tc-soft" style="margin-top:6px">Cut-off tetap meminta sidik jari / kode autentikator di aplikasi.</div>');
    } else if (kind === 'transit') {
      ctl.set(top + '<div class="tc-soft" style="margin:6px 0">Kondisi di luar ' + esc(a.mode || 'stasiun') + ': CCTV terdekat dan cuaca.</div><div data-box="wx" class="tc-soft">Memuat cuaca…</div><div data-box="cam" class="tc-soft">Mencari CCTV…</div>');
      loadOutside();
    } else {
      var pr = P.getPresets ? (P.getPresets() || []).slice(0, 4) : [];
      ctl.set(top + '<div class="tc-h3">Catat cepat ke Buku Kas</div>' + (pr.length ? pr.map(function (p) {
        return '<button type="button" class="tc-btn blk" style="margin:4px 0;justify-content:space-between" data-tc="preset" data-id="' + esc(p.id) + '"><span>' + ic('wallet') + esc(p.label) + '</span><span class="tc-soft">' + (Number(p.amount) > 0 ? (p.type === 'income' ? '+' : '−') + 'Rp' + Math.round(p.amount).toLocaleString('id-ID') : 'isi nominal') + '</span></button>';
      }).join('') : '<div class="tc-card tc-soft">Belum ada preset 1-tap. Buat dari form transaksi (Kas) lalu simpan sebagai preset.</div>'));
    }
    function loadOutside() {
      weatherFor(lat, lon).then(function (j) {
        var c = j.current || {}, box = ctl.body.querySelector('[data-box="wx"]'); if (!box || sheetCur !== ctl) return;
        box.innerHTML = '<div class="tc-row sp"><span>' + ic('cloud') + ' <b>' + (c.temp != null ? Math.round(c.temp) + '°C' : '–') + '</b> ' + esc(c.desc || '') + '</span>' + badgeHtml('bmkg') + '</div>' + (j.rainWarning || j.warning ? '<div class="tc-tag">' + ic('warn') + 'Waspada hujan</div>' : '');
      }, function (e) { var box = ctl.body.querySelector('[data-box="wx"]'); if (box) box.innerHTML = '<div class="tc-row sp"><span class="tc-tag">' + ic('off') + 'Cuaca tidak tersedia</span>' + badgeHtml('bmkg') + '</div>'; });
      cctvAround(lat, lon).then(function (r) { res.cams = r; var box = ctl.body.querySelector('[data-box="cam"]'); if (box && sheetCur === ctl) box.outerHTML = '<div data-box="cam">' + cctvCards(r, false) + '</div>'; });
    }
  }
  var arrive = { check: arriveCheck, areas: areas, setAreas: function (arr) { return jset(AREA_KEY, arr); }, resetAreas: function () { try { global.localStorage.removeItem(AREA_KEY); } catch (e) { /* abaikan */ } } };

  /* =====================================================================================
   * Hub ringkas (travel-journey.js menambahkan bagian trip & pin lewat TravelCtx.hubSections)
   * ===================================================================================== */
  var hubSections = [];
  function geoSectionHtml() {
    function one(sub, title) {
      var s = geoStats(sub), hrs = s.topHours.map(function (x) { return ok2(x.h) + ':00 (' + x.n + '×)'; }).join(', ') || 'belum cukup data';
      return '<div class="tc-card"><div class="tc-row sp"><b>' + ic(sub === 'vehicle' ? 'moto' : 'pin') + ' ' + esc(title) + '</b><span class="tc-tag">' + s.total + ' keluar</span></div>' +
        '<div class="tc-soft">Jam keluar tersering: ' + esc(hrs) + '</div><div class="tc-soft">Rata-rata di luar: ' + durText(s.avgOutMs) + '</div>' +
        (s.odd.length ? '<div class="tc-tag" style="margin-top:6px">' + ic('warn') + 'Jam tidak wajar: ' + s.odd.map(function (x) { return clock(x.at) + (x.place ? ' ' + esc(x.place) : ''); }).join(', ') + '</div>' : '<div class="tc-soft">Tidak ada jam tidak wajar.</div>') + '</div>';
    }
    return '<div class="tc-h3">Rekap keluar-masuk geofence</div>' + one('vehicle', VEHICLE_NAME) + one('person', 'Orang (keluarga)');
  }
  function openHub() {
    var cs = corridors();
    var ctl = sheetOpen({ title: 'Perjalanan', html: '', onAction: function (a, b) {
      if (a === 'corr') { openCorridor(b.getAttribute('data-id')); return; }
      for (var i = 0; i < hubSections.length; i++) if (hubSections[i].onAction && hubSections[i].onAction(a, b, ctl, render)) return;
    } });
    function render() {
      ctl.set('<div class="tc-strip">' + STRIP_KEYS.map(function (k) { return badgeHtml(k); }).join('') + '</div><div class="tc-h3">Koridor</div>' +
        cs.map(function (c) { return '<button type="button" class="tc-btn blk" style="margin:4px 0;justify-content:flex-start" data-tc="corr" data-id="' + esc(c.id) + '">' + ic('route') + esc(c.name) + '<span class="tc-soft" style="margin-left:auto">' + esc(c.vehicle || '') + '</span></button>'; }).join('') +
        geoSectionHtml() + hubSections.map(function (s) { try { return s.html(); } catch (e) { return ''; } }).join(''));
    }
    render(); return ctl;
  }

  /* ---------- init ---------- */
  function init(o) {
    o = o || {}; for (var k in P) if (o[k] != null) P[k] = o[k];
    injectCss();
    if (P.workerUrl && global.CctvPublic && global.CctvPublic.setWorker) { try { global.CctvPublic.setWorker(P.workerUrl); } catch (e) { /* abaikan */ } }
    if (!init.done) {
      init.done = true;
      D.addEventListener('click', function (e) { var b = e.target.closest && e.target.closest('[data-tc-hub]'); if (b) openHub(); });
      global.addEventListener('tc:fresh', renderStrips);
      global.addEventListener('online', renderStrips); global.addEventListener('offline', renderStrips);
      setInterval(function () { if (!D.hidden) renderStrips(); }, 20000);
    }
    renderStrips();
  }

  global.TravelCtx = {
    version: '1.0.0', providers: P, init: init, fresh: fresh, sheet: sheet, corridor: corridor, geo: geo, arrive: arrive, openHub: openHub, cctvAround: cctvAround,
    hubSections: hubSections, util: { ic: ic, esc: esc, hav: hav, jget: jget, jset: jset, clock: clock, durText: durText, cctvCards: cctvCards, playCctv: playCctv, badge: badgeHtml, toast: toast, injectCss: injectCss }
  };
})(window);
