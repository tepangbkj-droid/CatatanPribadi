/* =====================================================================================
 * map-pro.js — peta layar penuh ala Google Maps untuk SEMUA peta Leaflet di aplikasi.
 *
 *   MapPro.enhance(map, { host, locate, onChange })
 *       Menambah tombol ⛶ (layar penuh) + ◎ (lokasiku) di peta.
 *       host   : elemen yang dibuat layar penuh (default: .loc-mapbox terdekat, atau wadah peta)
 *       locate : false untuk menyembunyikan tombol ◎ (default true)
 *       extras : [{ icon, title, fn(inst) }] tombol tambahan
 *       onChange(isFull) : dipanggil saat masuk / keluar layar penuh
 *   MapPro.open(map) / MapPro.close(map) / MapPro.isFull(map)
 *   MapPro.routePreview(map, { pts:[{lat,lng}], dest:{lat,lng,name}, dur, total })  /  MapPro.clearRoutePreview(map)
 *       Kartu ringkas di peta: 2-3 CCTV ATCS aktif terdekat di sepanjang rute (klik = putar stream) + prakiraan BMKG di titik tujuan.
 *       Otomatis dipanggil saat window menerima event 'nav:route' (detail = { map, pts, dest, dur, total }).
 *
 * Cara kerja: elemen host dipindahkan sementara ke <body> (supaya tidak terpengaruh
 * transform/overflow induknya), lalu dikembalikan persis ke tempat semula saat keluar.
 * Tombol Back (Android / gesture) menutup layar penuh, bukan keluar dari aplikasi.
 * ===================================================================================== */
(function (global) {
  'use strict';
  var L = global.L;
  if (!L) { console.warn('[map-pro] Leaflet belum dimuat'); return; }

  var CSS = '' +
    ':root{--mp-top:116px}' +
    'body.mp-lock{overflow:hidden !important;touch-action:none}' +
    '.mp-full{position:fixed !important;inset:0 !important;width:100% !important;height:100% !important;max-width:none !important;margin:0 !important;border-radius:0 !important;border:0 !important;z-index:99100 !important;background:#e5e7eb;box-shadow:none !important;overflow:hidden !important}' +
    '.mp-full.leaflet-container{height:100% !important}' +
    '.mp-full > .leaflet-container,.mp-full #locMap,.mp-full #rdMap{height:100% !important;width:100% !important;border-radius:0 !important}' +
    '.mp-full .leaflet-top{top:var(--mp-top)}' +
    '.mp-full .leaflet-bottom{bottom:env(safe-area-inset-bottom,0px)}' +
    '.mp-full .mk-tools{bottom:calc(30px + env(safe-area-inset-bottom,0px))}' +
    '.mp-full .loc-fab{bottom:calc(30px + env(safe-area-inset-bottom,0px))}' +
    '.mp-full .mk-hint{top:calc(10px + env(safe-area-inset-top,0px));left:64px;right:136px}' +
    '.mp-full:not(.nv-host) .leaflet-top.leaflet-right,.mp-full:not(.nv-host).leaflet-container .leaflet-top.leaflet-right{top:calc(10px + env(safe-area-inset-top,0px)) !important}' +
    '.mp-ctl a.mp-fs,.mp-ctl a.mp-me{display:flex !important;align-items:center;justify-content:center;width:34px;height:34px;font-size:19px;line-height:1;color:#111827;text-decoration:none;cursor:pointer}' +
    '.mp-ctl a.mp-me.busy{opacity:.45}' +
    '.mp-close,.mp-sos{display:none;position:absolute;z-index:1200;border:0;font-family:inherit;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
    '.mp-full .mp-close,.mp-full .mp-sos{display:flex;align-items:center;justify-content:center}' +
    '.mp-close{left:8px;top:calc(8px + env(safe-area-inset-top,0px));width:46px;height:46px;border-radius:50%;background:#fff;color:#111827;font-size:20px;font-weight:700;box-shadow:0 3px 12px rgba(0,0,0,.35)}' +
    '.mp-sos{left:8px;top:calc(62px + env(safe-area-inset-top,0px));width:46px;height:46px;border-radius:50%;background:#D90429;color:#fff;font-size:13px;font-weight:800;letter-spacing:.4px;box-shadow:0 3px 12px rgba(217,4,41,.55);border:2px solid #fff}' +
    '.mp-me-dot{width:16px;height:16px;border-radius:50%;background:#2E8BFF;border:3px solid #fff;box-shadow:0 0 0 7px rgba(46,139,255,.25),0 2px 8px rgba(0,0,0,.4)}' +
    '.mp-rp{position:absolute;left:8px;right:8px;bottom:calc(10px + env(safe-area-inset-bottom,0px));z-index:1150;max-width:420px;margin:0 auto;background:#fff;color:#111827;border-radius:14px;box-shadow:0 4px 16px rgba(0,0,0,.3);font:13px/1.35 system-ui,-apple-system,sans-serif;overflow:hidden}' +
    '.mp-rp.mp-rp-min .mp-rp-body{display:none}' +
    '.mp-rp-hd{display:flex;align-items:center;gap:8px;padding:6px 6px 6px 12px;min-height:44px}' +
    '.mp-rp-hd b{flex:1;font-size:13px}' +
    '.mp-rp-btn{border:0;background:transparent;color:inherit;font:inherit;min-width:44px;min-height:44px;cursor:pointer;border-radius:10px;-webkit-tap-highlight-color:transparent}' +
    '.mp-rp-wx{display:flex;gap:8px;align-items:center;padding:6px 12px 8px;border-top:1px solid rgba(128,128,128,.25)}' +
    '.mp-rp-wx .e{font-size:24px;line-height:1}' +
    '.mp-rp-wx.rain{background:#DBEAFE;color:#1E3A8A}' +
    '.mp-rp-wx.warn{background:#FEF3C7;color:#78350F}' +
    '.mp-rp-row{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:0;border-top:1px solid rgba(128,128,128,.25);background:transparent;color:inherit;font:inherit;padding:6px 12px;min-height:44px;cursor:pointer;-webkit-tap-highlight-color:transparent}' +
    '.mp-rp-row small,.mp-rp-wx small{display:block;opacity:.7;font-size:11.5px}' +
    '.mp-rp-row .t{flex:1;min-width:0}.mp-rp-row .t span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.mp-rp-play{max-height:240px;overflow:hidden;background:#000}' +
    '.mp-rp-muted{padding:8px 12px;opacity:.7;font-size:12px;border-top:1px solid rgba(128,128,128,.25)}' +
    '@media (prefers-color-scheme:dark){.mp-rp{background:#1f2937;color:#f3f4f6}.mp-rp-wx.rain{background:#1E3A8A;color:#DBEAFE}.mp-rp-wx.warn{background:#78350F;color:#FEF3C7}}' +
    '@media (prefers-color-scheme:dark){.mp-ctl a.mp-fs,.mp-ctl a.mp-me{background:#1f2937;color:#f3f4f6}}';

  function injectCss() {
    if (document.getElementById('mpCss')) return;
    var s = document.createElement('style'); s.id = 'mpCss'; s.textContent = CSS; document.head.appendChild(s);
  }

  var cur = null; // instance yang sedang layar penuh
  function toast(t) { try { if (typeof global.showToast === 'function') global.showToast(t); } catch (e) {} }

  function settle(inst) {
    [30, 200, 500].forEach(function (ms) { setTimeout(function () { try { inst.map.invalidateSize({ animate: false }); } catch (e) {} }, ms); });
  }

  function enter(inst) {
    if (inst.full) return;
    if (cur && cur !== inst) doExit(cur, false);
    var h = inst.host;
    inst.ph = document.createComment('mp-ph');
    if (h.parentNode) h.parentNode.insertBefore(inst.ph, h);
    document.body.appendChild(h);
    h.classList.add('mp-full');
    inst.full = true; cur = inst;
    document.body.classList.add('mp-lock');
    try { history.pushState({ mp: 1 }, ''); inst.pushed = true; } catch (e) { inst.pushed = false; }
    settle(inst);
    var c = inst.map.getCenter(); try { inst.map.setView(c, inst.map.getZoom(), { animate: false }); } catch (e) {}
    if (inst.o.onChange) try { inst.o.onChange(true); } catch (e) {}
  }

  function doExit(inst, fromPop) {
    if (!inst.full) return;
    var h = inst.host;
    h.classList.remove('mp-full');
    if (inst.ph && inst.ph.parentNode) { inst.ph.parentNode.insertBefore(h, inst.ph); inst.ph.parentNode.removeChild(inst.ph); }
    else if (h.parentNode === document.body) { document.body.removeChild(h); }   // tempat asal sudah hilang
    inst.ph = null; inst.full = false;
    if (cur === inst) cur = null;
    document.body.classList.remove('mp-lock');
    if (inst.pushed && !fromPop) { inst.pushed = false; /* biarkan entri history; popstate berikutnya diabaikan */ inst.skipPop = true; try { history.back(); } catch (e) {} }
    inst.pushed = false;
    settle(inst);
    if (inst.o.onChange) try { inst.o.onChange(false); } catch (e) {}
  }

  window.addEventListener('popstate', function () {
    if (cur) { var i = cur; i.pushed = false; doExit(i, true); return; }
  });

  function toggle(inst) { inst.full ? doExit(inst, false) : enter(inst); }

  /* ---------- lokasiku ---------- */
  function locate(inst, btn) {
    if (!navigator.geolocation) { toast('GPS tidak tersedia di perangkat ini'); return; }
    btn.classList.add('busy');
    navigator.geolocation.getCurrentPosition(function (p) {
      btn.classList.remove('busy');
      var ll = [p.coords.latitude, p.coords.longitude];
      if (!inst.meMk) inst.meMk = L.marker(ll, { icon: L.divIcon({ className: '', iconSize: [16, 16], iconAnchor: [8, 8], html: '<div class="mp-me-dot"></div>' }), interactive: false, zIndexOffset: 900 }).addTo(inst.map);
      else inst.meMk.setLatLng(ll);
      inst.map.flyTo(ll, Math.max(inst.map.getZoom(), 16), { duration: 0.8 });
    }, function () { btn.classList.remove('busy'); toast('Lokasi tidak bisa diambil. Cek izin lokasi.'); }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 15000 });
  }

  function enhance(map, o) {
    if (!map || map._mp) return map && map._mp;
    injectCss();
    o = o || {};
    var cont = map.getContainer();
    var host = o.host || (cont.closest && cont.closest('.loc-mapbox')) || cont;
    var inst = { map: map, host: host, o: o, full: false, ph: null, pushed: false };

    // tombol tutup + SOS (hanya tampil saat layar penuh; lihat CSS)
    var close = document.createElement('button'); close.type = 'button'; close.className = 'mp-close'; close.setAttribute('aria-label', 'Tutup layar penuh'); close.textContent = '✕';
    close.addEventListener('click', function (e) { e.stopPropagation(); doExit(inst, false); });
    host.appendChild(close);
    var sos = document.createElement('button'); sos.type = 'button'; sos.className = 'mp-sos'; sos.setAttribute('aria-label', 'Tombol darurat SOS'); sos.textContent = 'SOS';
    sos.addEventListener('click', function (e) { e.stopPropagation(); var b = document.getElementById('btnSos'); if (b) b.click(); });
    if (document.getElementById('btnSos')) host.appendChild(sos);
    ['click', 'dblclick', 'mousedown', 'touchstart'].forEach(function (ev) { L.DomEvent.on(close, ev, L.DomEvent.stopPropagation); L.DomEvent.on(sos, ev, L.DomEvent.stopPropagation); });

    var Ctl = L.Control.extend({
      options: { position: o.position || 'topright' },
      onAdd: function () {
        var b = L.DomUtil.create('div', 'leaflet-bar mp-ctl');
        var a = L.DomUtil.create('a', 'mp-fs', b); a.href = '#'; a.title = 'Layar penuh'; a.setAttribute('role', 'button'); a.setAttribute('aria-label', 'Layar penuh'); a.textContent = '⛶';
        L.DomEvent.on(a, 'click', function (e) { L.DomEvent.preventDefault(e); toggle(inst); });
        if (o.locate !== false) {
          var m = L.DomUtil.create('a', 'mp-me', b); m.href = '#'; m.title = 'Lokasiku'; m.setAttribute('role', 'button'); m.setAttribute('aria-label', 'Lokasiku'); m.textContent = '◎';
          L.DomEvent.on(m, 'click', function (e) { L.DomEvent.preventDefault(e); locate(inst, m); });
        }
        (o.extras || []).forEach(function (x) {
          var e = L.DomUtil.create('a', 'mp-me', b); e.href = '#'; e.title = x.title || ''; e.setAttribute('role', 'button'); e.setAttribute('aria-label', x.title || ''); e.textContent = x.icon;
          L.DomEvent.on(e, 'click', function (ev) { L.DomEvent.preventDefault(ev); try { x.fn(inst); } catch (err) {} });
        });
        L.DomEvent.disableClickPropagation(b);
        return b;
      }
    });
    inst.ctl = new Ctl().addTo(map);
    map._mp = inst;
    return inst;
  }


  /* ---------- pratinjau rute: CCTV ATCS sepanjang jalur + cuaca tujuan ---------- */
  function withTimeout(p, ms) { return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error('waktu habis')); }, ms); })]); }
  function mk(tag, cls, txt) { var n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; }
  function fmtKm(m) { return (m / 1000).toFixed(1).replace('.', ','); }
  function sampleRoute(pts, maxN) {                 // <= maxN titik, awal & akhir dipertahankan (pencarian CCTV tetap ringan)
    if (!pts || pts.length <= maxN) return pts || [];
    var step = (pts.length - 1) / (maxN - 1), out = [];
    for (var i = 0; i < maxN - 1; i++) out.push(pts[Math.round(i * step)]);
    out.push(pts[pts.length - 1]); return out;
  }
  function closeRp(inst) {
    var rp = inst.rp; if (!rp) return;
    if (rp.player) { try { rp.player.destroy(); } catch (e) {} }
    if (rp.el && rp.el.parentNode) rp.el.parentNode.removeChild(rp.el);
    inst.rp = null;
  }
  function rpState(map) { return map && (map._mp || (map._mpl = map._mpl || { host: map.getContainer() })); }
  function clearRoutePreview(map) { var inst = rpState(map); if (inst) { inst.rpTok = (inst.rpTok || 0) + 1; inst.rpSig = null; closeRp(inst); } }

  function routePreview(map, o) {
    o = o || {};
    var inst = rpState(map);
    var pts = (o.pts || []).filter(function (p) { return p && isFinite(p.lat) && isFinite(p.lng); });
    if (!inst || pts.length < 2) return Promise.resolve(null);
    var last = pts[pts.length - 1], dest = o.dest && isFinite(o.dest.lat) && isFinite(o.dest.lng) ? o.dest : { lat: last.lat, lng: last.lng, name: '' };
    var sig = pts.length + ':' + pts[0].lat.toFixed(4) + ',' + pts[0].lng.toFixed(4) + '>' + last.lat.toFixed(4) + ',' + last.lng.toFixed(4);
    if (inst.rpSig === sig && Date.now() - (inst.rpAt || 0) < 600000) return Promise.resolve(null);   // rute sama: jangan bangun ulang (nvShow dipanggil berkali-kali); cuaca disegarkan tiap 10 menit
    var tok = inst.rpTok = (inst.rpTok || 0) + 1;
    inst.rpSig = sig; inst.rpAt = Date.now(); closeRp(inst);
    injectCss();

    var host = o.container || inst.host || map.getContainer();
    var el = mk('div', 'mp-rp'); el.setAttribute('role', 'region'); el.setAttribute('aria-label', 'Pratinjau rute: CCTV dan cuaca tujuan');
    var hd = mk('div', 'mp-rp-hd'), title = mk('b', null, 'Pratinjau rute'), tog = mk('button', 'mp-rp-btn', '▾'), x = mk('button', 'mp-rp-btn', '✕');
    tog.type = x.type = 'button'; tog.setAttribute('aria-label', 'Ciutkan / buka pratinjau'); x.setAttribute('aria-label', 'Tutup pratinjau rute');
    hd.appendChild(title); hd.appendChild(tog); hd.appendChild(x);
    var body = mk('div', 'mp-rp-body'), wx = mk('div', 'mp-rp-wx'), list = mk('div'), play = mk('div', 'mp-rp-play'); play.style.display = 'none';
    wx.appendChild(mk('span', 'e', '⏳')); var wxt = mk('div'); wxt.appendChild(mk('span', null, 'Memuat cuaca tujuan…')); wx.appendChild(wxt);
    list.appendChild(mk('div', 'mp-rp-muted', 'Mencari CCTV ATCS di sepanjang rute…'));
    body.appendChild(wx); body.appendChild(play); body.appendChild(list);
    el.appendChild(hd); el.appendChild(body);
    ['click', 'dblclick', 'mousedown', 'touchstart', 'wheel'].forEach(function (ev) { L.DomEvent.on(el, ev, L.DomEvent.stopPropagation); });
    tog.addEventListener('click', function () { var m = el.classList.toggle('mp-rp-min'); tog.textContent = m ? '▸' : '▾'; if (m && inst.rp && inst.rp.player) { try { inst.rp.player.destroy(); } catch (e) {} inst.rp.player = null; play.style.display = 'none'; } });
    x.addEventListener('click', function () { clearRoutePreview(map); inst.rpSig = sig; });   // tutup sampai rute berubah
    host.appendChild(el);
    inst.rp = { el: el, player: null };

    function stale() { return tok !== inst.rpTok; }
    var etaMs = o.dur ? Date.now() + o.dur * 1000 : 0;

    // cuaca di titik tujuan
    var pw = (global.BmkgLayers && global.BmkgLayers.destinationWeather)
      ? withTimeout(global.BmkgLayers.destinationWeather(map, dest.lat, dest.lng, etaMs), 15000)
      : Promise.reject(new Error('BMKG belum aktif'));
    pw.then(function (w) {
      if (stale()) return;
      wx.className = 'mp-rp-wx' + (w.alert ? ' warn' : w.rain ? ' rain' : '');
      wx.textContent = ''; wx.appendChild(mk('span', 'e', w.alert ? '⚠️' : w.emoji));
      var t = mk('div'), nm = dest.name ? String(dest.name).split(',')[0] : (w.name || 'Tujuan');
      var b = mk('b', null, 'Cuaca di ' + nm + ': ' + (w.desc || '—') + (w.temp != null ? ', ' + Math.round(w.temp) + '°C' : ''));
      t.appendChild(b);
      var sm = mk('small', null, w.alert ? 'Peringatan dini BMKG: ' + w.alert : (w.rain ? 'Siapkan jas hujan & kurangi kecepatan. ' : '') + 'Prakiraan BMKG saat perkiraan tiba' + (w.humidity != null ? ' • lembap ' + Math.round(w.humidity) + '%' : ''));
      t.appendChild(sm); wx.appendChild(t);
      if (w.utc != null) { try { var hh = new Date(w.utc).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }).replace('.', ':'); sm.textContent += ' (' + hh + ' WIB)'; } catch (e) {} }
    }, function () {
      if (stale()) return;
      wx.textContent = ''; wx.appendChild(mk('span', 'e', '🌡️')); var t = mk('div'); t.appendChild(mk('span', null, 'Prakiraan cuaca tujuan belum bisa dimuat (server BMKG lambat / belum aktif).')); wx.appendChild(t);
    });

    // CCTV ATCS aktif terdekat di jalur
    var pc = (global.CctvPublic && global.CctvPublic.routePreview)
      ? withTimeout(global.CctvPublic.routePreview(sampleRoute(pts, 400), { offM: 200, limit: 3 }), 12000)
      : Promise.reject(new Error('CCTV belum dimuat'));
    return pc.then(function (r) {
      if (stale()) return r;
      list.textContent = '';
      var cams = (r && r.cams) || [];
      title.textContent = 'Pratinjau rute' + (r && r.total ? ' • ' + fmtKm(r.total) + ' km' : '') + (cams.length ? ' • ' + cams.length + ' CCTV' : '');
      if (!cams.length) { list.appendChild(mk('div', 'mp-rp-muted', 'Tidak ada CCTV ATCS aktif yang tercatat di sepanjang rute ini.')); return r; }
      cams.forEach(function (it) {
        var row = mk('button', 'mp-rp-row'); row.type = 'button';
        row.appendChild(mk('span', null, '🔴'));
        var t = mk('div', 't'); t.appendChild(mk('span', null, it.cam.title || 'CCTV'));
        t.appendChild(mk('small', null, 'km ' + fmtKm(it.alongM) + ' dari awal • ±' + Math.round(it.off) + ' m dari jalur' + (it.cam.provider ? ' • ' + it.cam.provider : '')));
        row.appendChild(t); row.appendChild(mk('span', null, '▶'));
        row.addEventListener('click', function () {
          if (stale() || !global.CctvPublic || !global.CctvPublic.mount) return;
          if (inst.rp && inst.rp.player) { try { inst.rp.player.destroy(); } catch (e) {} inst.rp.player = null; }
          play.textContent = ''; play.style.display = 'block';
          try { inst.rp.player = global.CctvPublic.mount(it.cam, play); } catch (e) { play.style.display = 'none'; toast('CCTV tidak bisa dibuka'); return; }
          try { map.panTo([it.cam.lat, it.cam.lng], { animate: true }); } catch (e) {}
        });
        list.appendChild(row);
      });
      return r;
    }, function () {
      if (stale()) return null;
      list.textContent = ''; list.appendChild(mk('div', 'mp-rp-muted', 'Daftar CCTV rute belum bisa dimuat. Coba hitung rute lagi.')); return null;
    });
  }

  // Dengarkan event 'nav:route' (dikirim saat rute baru dihitung) -> kartu pratinjau dibuat otomatis.
  window.addEventListener('nav:route', function (e) {
    var d = e && e.detail; if (!d || !d.map) return;
    try { routePreview(d.map, d); } catch (err) { console.warn('[map-pro] routePreview', err); }
  });

  global.MapPro = {
    enhance: enhance,
    routePreview: routePreview,
    clearRoutePreview: clearRoutePreview,
    open: function (m) { if (m && m._mp) enter(m._mp); },
    close: function (m) { if (m && m._mp) doExit(m._mp, false); },
    isFull: function (m) { return !!(m && m._mp && m._mp.full); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
