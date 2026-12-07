/* =====================================================================================
 * travel-journey.js — Tahap 4: perekam trip ringkas + pin catatan pribadi di peta. Butuh travel-ctx.js (dimuat lebih dulu).
 *
 *   TravelJourney.feed('vehicle' | 'person', { lat, lng|lon, speedKmh, ts })   // dipanggil tiap posisi baru
 *   TravelJourney.trips()                      // ringkasan trip (BUKAN dump GPS mentah)
 *   TravelPins.attach(map)                     // gambar pin + tekan-tahan peta (contextmenu) = tambah pin
 *   TravelPins.list() / add() / remove() / exportJson() / importJson(text)
 *
 * Penyimpanan 100% localStorage: tc_trips_v1, tc_trip_cur_v1, tc_pins_v1. Tidak ada tabel D1, tidak ada jaringan.
 * Perekam hanya melihat posisi yang diterima aplikasi (aplikasi terbuka / polling GPS GS10G); trip yang terputus > 30 menit ditutup di sampel terakhir.
 * ===================================================================================== */
(function (global) {
  'use strict';
  var T = global.TravelCtx;
  if (!T) { console.warn('[travel-journey] travel-ctx.js belum dimuat'); return; }
  var U = T.util, ic = U.ic, esc = U.esc, jget = U.jget, jset = U.jset, hav = U.hav, clock = U.clock, D = global.document;

  /* ===================== Journey recorder ===================== */
  var TRIPS_KEY = 'tc_trips_v1', CUR_KEY = 'tc_trip_cur_v1', TRIP_MAX = 60;
  var MOVE_KMH = 5, STILL_END_MS = 10 * 60e3, STOP_MIN_MS = 5 * 60e3, GAP_END_MS = 30 * 60e3, MIN_TRIP_M = 300, MIN_TRIP_MS = 3 * 60e3, JUMP_M = 3000;
  var cur = jget(CUR_KEY, {}) || {}, saveAt = 0;

  function trips() { var a = jget(TRIPS_KEY, []); return Array.isArray(a) ? a : []; }
  function nameAt(lat, lon) {
    var best = null, list = [];
    try { list = T.arrive.areas(); } catch (e) { list = []; }
    list.forEach(function (a) { var d = hav(lat, lon, a.lat, a.lon); if (d <= 450 && (!best || d < best.d)) best = { d: d, n: a.name, mode: a.kind === 'transit' ? a.mode : null }; });
    try { var pl = (T.providers.getPlaces && T.providers.getPlaces()) || []; pl.forEach(function (p) { var d = hav(lat, lon, +p.lat, +p.lng); if (d <= Math.max(200, +p.radius || 0) && (!best || d < best.d)) best = { d: d, n: p.name, mode: null }; }); } catch (e) { /* abaikan */ }
    return best || { n: (+lat).toFixed(4) + ', ' + (+lon).toFixed(4), mode: null };
  }
  function persistCur(force) { var n = Date.now(); if (force || n - saveAt > 10e3) { saveAt = n; jset(CUR_KEY, cur); } }

  function modeFor(subject, t0, t1, from, to) {
    if (subject === 'vehicle') return 'Motor';
    var all = trips();
    for (var i = all.length - 1; i >= 0; i--) {      // trip orang yang berimpit dengan trip motor = ikut naik motor
      var v = all[i]; if (v.s !== 'v') continue;
      var ov = Math.min(t1, v.t1) - Math.max(t0, v.t0);
      if (ov > 0.5 * (t1 - t0)) return 'Motor';
    }
    if (from.mode || to.mode) return from.mode || to.mode;       // ujung perjalanan di stasiun KRL / LRT
    return 'Lainnya';
  }
  function finalize(subject, st, endTs) {
    var dur = endTs - st.t0;
    if (st.dist < MIN_TRIP_M || dur < MIN_TRIP_MS) return null;            // derau GPS / pindah kecil: bukan trip
    var from = nameAt(st.from.lat, st.from.lon), to = nameAt(st.last.lat, st.last.lon);
    var rec = {
      id: subject[0] + st.t0.toString(36), s: subject === 'vehicle' ? 'v' : 'p', t0: st.t0, t1: endTs, min: Math.round(dur / 60e3),
      km: +(st.dist / 1000).toFixed(1), vmax: Math.round(st.max), from: from.n, to: to.n,
      mode: modeFor(subject, st.t0, endTs, from, to),
      stops: st.stops.slice(0, 8)                                           // titik berhenti lama: { la, lo, at, min }
    };
    var a = trips(); a.push(rec); if (a.length > TRIP_MAX) a = a.slice(a.length - TRIP_MAX);
    jset(TRIPS_KEY, a);
    return rec;
  }
  function feed(subject, pos) {
    if (subject !== 'vehicle' && subject !== 'person') return;
    if (!pos) return;
    var lat = +pos.lat, lon = +(pos.lng != null ? pos.lng : pos.lon), ts = +pos.ts || Date.now();
    if (!isFinite(lat) || !isFinite(lon) || (lat === 0 && lon === 0)) return;
    var st = cur[subject] || (cur[subject] = { on: false, mv: 0, last: null });
    var prev = st.last, dt = prev ? ts - prev.ts : 0;
    if (prev && ts <= prev.ts) return;                                         // sampel basi / duplikat
    var disp = prev ? hav(prev.lat, prev.lon, lat, lon) : 0;
    if (st.on && prev && dt > GAP_END_MS) { finalize(subject, st, prev.ts); cur[subject] = st = { on: false, mv: 0, last: null }; prev = null; disp = 0; dt = 0; }
    var kmh = pos.speedKmh != null && isFinite(pos.speedKmh) ? +pos.speedKmh : (prev && dt > 0 ? disp / (dt / 1000) * 3.6 : 0);
    var moving = kmh >= MOVE_KMH && (disp >= 15 || !prev);
    if (!st.on) {
      st.mv = moving ? st.mv + 1 : 0;
      if (st.mv >= 2) { st.on = true; st.t0 = prev ? prev.ts : ts; st.from = prev ? { lat: prev.lat, lon: prev.lon } : { lat: lat, lon: lon }; st.dist = prev ? disp : 0; st.max = kmh; st.stops = []; st.still = null; st.mv = 0; }
    } else {
      if (disp < JUMP_M) st.dist += disp;                                      // lompatan GPS besar diabaikan
      if (kmh > st.max && kmh < 200) st.max = kmh;
      if (!moving) {
        if (!st.still) st.still = { lat: lat, lon: lon, since: ts };
        else if (hav(st.still.lat, st.still.lon, lat, lon) > 60) st.still = { lat: lat, lon: lon, since: ts };   // melayang: mulai hitung ulang
        else if (ts - st.still.since >= STILL_END_MS) {
          var rec = finalize(subject, st, st.still.since);
          cur[subject] = { on: false, mv: 0, last: { lat: lat, lon: lon, ts: ts } }; persistCur(true);
          if (rec) { try { global.dispatchEvent(new CustomEvent('tc:trip', { detail: rec })); } catch (e) { /* abaikan */ } }
          return;
        }
      } else if (st.still) {
        var held = ts - st.still.since;
        if (held >= STOP_MIN_MS && st.stops.length < 8) st.stops.push({ la: +st.still.lat.toFixed(5), lo: +st.still.lon.toFixed(5), at: st.still.since, min: Math.round(held / 60e3) });
        st.still = null;
      }
    }
    st.last = { lat: lat, lon: lon, ts: ts };
    persistCur(false);
  }
  global.TravelJourney = { feed: feed, trips: trips, clear: function () { jset(TRIPS_KEY, []); cur = {}; jset(CUR_KEY, {}); } };

  /* ===================== Pin catatan lokal ===================== */
  var PINS_KEY = 'tc_pins_v1', PIN_MAX = 300, NOTE_MAX = 140;
  var KINDS = { tambal_ban: 'Tambal ban', putar_balik: 'Putaran balik ditutup', genangan: 'Genangan', tps_brebet: 'Titik rawan TPS brebet', lainnya: 'Lainnya' };
  var KIND_SHORT = { tambal_ban: 'Ban', putar_balik: 'Putar', genangan: 'Air', tps_brebet: 'TPS', lainnya: 'Cat.' };
  function pins() { var a = jget(PINS_KEY, []); return Array.isArray(a) ? a : []; }
  function cleanPin(p) {
    if (!p || typeof p !== 'object') return null;
    var lat = +p.lat, lon = +(p.lon != null ? p.lon : p.lng);
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    var kind = KINDS[p.kind] ? p.kind : 'lainnya', note = String(p.note == null ? '' : p.note).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, NOTE_MAX);
    var at = +p.at; if (!isFinite(at) || at <= 0) at = Date.now();
    var id = String(p.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || ('p' + at.toString(36) + Math.random().toString(36).slice(2, 6));
    return { id: id, lat: +lat.toFixed(6), lon: +lon.toFixed(6), kind: kind, note: note, at: at };
  }
  function pinsSave(a) { if (a.length > PIN_MAX) a = a.slice(a.length - PIN_MAX); var ok = jset(PINS_KEY, a); try { global.dispatchEvent(new CustomEvent('tc:pins')); } catch (e) { /* abaikan */ } return ok; }
  function pinAdd(p) { var c = cleanPin(p); if (!c) return null; var a = pins(); a.push(c); pinsSave(a); return c; }
  function pinRemove(id) { pinsSave(pins().filter(function (p) { return p.id !== id; })); }
  function exportJson() { return JSON.stringify({ app: 'CatatanPribadi', v: 1, kind: 'pins', exportedAt: new Date().toISOString(), pins: pins() }, null, 1); }
  function importJson(text) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('JSON kosong');
    if (text.length > 400000) throw new Error('Berkas terlalu besar (maks 400 KB)');
    var j; try { j = JSON.parse(text); } catch (e) { throw new Error('Bukan JSON yang valid'); }
    var arr = Array.isArray(j) ? j : (j && Array.isArray(j.pins) ? j.pins : null);
    if (!arr) throw new Error('Format tidak dikenali: butuh { "pins": [...] }');
    var a = pins(), have = {}; a.forEach(function (p) { have[p.id] = 1; have[p.kind + '|' + p.lat.toFixed(4) + '|' + p.lon.toFixed(4)] = 1; });
    var added = 0, skipped = 0;
    arr.slice(0, 500).forEach(function (raw) {
      var c = cleanPin(raw); if (!c) { skipped++; return; }
      var k2 = c.kind + '|' + c.lat.toFixed(4) + '|' + c.lon.toFixed(4);
      if (have[c.id] || have[k2]) { skipped++; return; }
      have[c.id] = 1; have[k2] = 1; a.push(c); added++;
    });
    pinsSave(a); return { added: added, skipped: skipped, total: pins().length };
  }

  /* ---------- gambar pin di peta Leaflet ---------- */
  var L = global.L, layers = [];
  function pinIcon(k) {
    return L.divIcon({ className: '', iconSize: [44, 44], iconAnchor: [22, 40], popupAnchor: [0, -36],
      html: '<div style="display:flex;flex-direction:column;align-items:center;color:var(--tc-accent,#4b2fd9);filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))">' + ic('pin').replace('class="tc-i"', 'class="tc-i" style="width:30px;height:30px;fill:var(--tc-bg,#fff)"') +
        '<span style="font:700 10px/1 system-ui,sans-serif;background:var(--tc-bg,#fff);color:var(--tc-ink,#0f172a);border:1px solid var(--tc-line,#e2e8f0);border-radius:6px;padding:1px 4px;margin-top:-2px">' + esc(KIND_SHORT[k] || 'Cat.') + '</span></div>' });
  }
  function popupHtml(p) {
    return '<div style="min-width:170px"><b>' + esc(KINDS[p.kind]) + '</b><div>' + esc(p.note || '(tanpa catatan)') + '</div><div style="opacity:.7;font-size:12px">' +
      esc(new Date(p.at).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })) + '</div>' +
      '<button type="button" data-pin-del="' + esc(p.id) + '" style="min-height:44px;margin-top:6px;width:100%">Hapus pin</button></div>';
  }
  function redraw() {
    layers.forEach(function (o) {
      o.group.clearLayers();
      pins().forEach(function (p) { L.marker([p.lat, p.lon], { icon: pinIcon(p.kind), title: KINDS[p.kind] + (p.note ? ': ' + p.note : ''), keyboard: false }).bindPopup(popupHtml(p)).addTo(o.group); });
    });
  }
  function attach(map) {
    if (!L || !map || map._tcPins) return map && map._tcPins;
    var o = { map: map, group: L.layerGroup().addTo(map) }; layers.push(o); map._tcPins = o;
    map.on('contextmenu', function (e) { openAdd(e.latlng.lat, e.latlng.lng); });          // tekan-tahan di peta
    map.on('popupopen', function (e) {
      var b = e.popup.getElement && e.popup.getElement() && e.popup.getElement().querySelector('[data-pin-del]');
      if (b) b.addEventListener('click', function () { pinRemove(b.getAttribute('data-pin-del')); map.closePopup(); });
    });
    redraw(); return o;
  }
  global.addEventListener('tc:pins', redraw);
  global.TravelPins = { attach: attach, list: pins, add: pinAdd, remove: pinRemove, exportJson: exportJson, importJson: importJson, kinds: KINDS, openAdd: function (lat, lon) { openAdd(lat, lon); } };

  /* ---------- sheet: tambah pin ---------- */
  function kindOptions(sel) { return Object.keys(KINDS).map(function (k) { return '<option value="' + k + '"' + (k === sel ? ' selected' : '') + '>' + esc(KINDS[k]) + '</option>'; }).join(''); }
  function openAdd(lat, lon) {
    if (lat == null) { var q = T.providers.getPos ? T.providers.getPos() : null; if (!q) { U.toast('Lokasi belum tersedia. Tekan-tahan peta untuk memilih titik.', true); return; } lat = +q.lat; lon = +(q.lng != null ? q.lng : q.lon); }
    var ctl = T.sheet.open({ title: 'Pin catatan', html:
      '<div class="tc-soft" style="margin-bottom:8px">' + ic('pin') + ' ' + (+lat).toFixed(5) + ', ' + (+lon).toFixed(5) + '</div>' +
      '<label class="tc-soft" for="tcPinKind">Jenis</label><select id="tcPinKind" class="tc-in">' + kindOptions('tambal_ban') + '</select>' +
      '<label class="tc-soft" for="tcPinNote" style="display:block;margin-top:8px">Catatan (maks ' + NOTE_MAX + ' huruf)</label><input id="tcPinNote" class="tc-in" maxlength="' + NOTE_MAX + '" autocomplete="off" placeholder="mis. buka sampai 21.00">' +
      '<div style="margin-top:12px"><button type="button" class="tc-btn pri blk" data-tc="save">' + ic('plus') + 'Simpan pin</button></div>',
      onAction: function (a) {
        if (a !== 'save') return;
        var p = pinAdd({ lat: lat, lon: lon, kind: ctl.el.querySelector('#tcPinKind').value, note: ctl.el.querySelector('#tcPinNote').value });
        if (p) { U.toast('Pin disimpan'); ctl.close(); } else U.toast('Pin gagal disimpan', true);
      } });
  }

  /* ---------- bagian di hub: trip + pin ---------- */
  function tripHtml() {
    var a = trips().slice(-6).reverse();
    return '<div class="tc-h3">Ringkasan trip</div>' + (a.length ? a.map(function (t) {
      var d = new Date(t.t0), day = d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
      return '<div class="tc-card"><div class="tc-row sp"><b>' + ic(t.mode === 'Motor' ? 'moto' : 'train') + ' ' + esc(t.mode) + '</b><span class="tc-tag">' + t.min + ' mnt · ' + t.km + ' km</span></div>' +
        '<div class="tc-soft">' + esc(day) + ' · ' + clock(t.t0) + ' → ' + clock(t.t1) + ' (' + (t.s === 'v' ? 'Yamaha Gear 125' : 'orang') + ')</div>' +
        '<div>' + esc(t.from) + ' → ' + esc(t.to) + '</div>' +
        (t.stops && t.stops.length ? '<div class="tc-soft">Berhenti lama: ' + t.stops.map(function (s) { return s.min + ' mnt (' + clock(s.at) + ')'; }).join(', ') + '</div>' : '') + '</div>';
    }).join('') + '<button type="button" class="tc-btn sm" data-tc="trip-clear">' + ic('trash') + 'Hapus riwayat trip</button>'
      : '<div class="tc-card tc-soft">Belum ada trip. Trip dicatat otomatis saat posisi bergerak &ge; 5 km/j dan aplikasi menerima posisi.</div>');
  }
  function pinHtml() {
    var a = pins().slice(-5).reverse();
    return '<div class="tc-h3">Pin catatan (' + pins().length + ')</div>' +
      '<div class="tc-grid"><button type="button" class="tc-btn" data-tc="pin-here">' + ic('pin') + 'Pin di sini</button><button type="button" class="tc-btn" data-tc="pin-tools">' + ic('down') + 'Ekspor / impor</button></div>' +
      '<div class="tc-soft" style="margin:6px 0">Atau tekan-tahan di peta untuk menaruh pin.</div>' +
      a.map(function (p) { return '<div class="tc-row sp" style="padding:4px 0"><span>' + esc(KINDS[p.kind]) + (p.note ? ' · ' + esc(p.note) : '') + '</span><button type="button" class="tc-btn sm" data-tc="pin-del" data-id="' + esc(p.id) + '" aria-label="Hapus pin">' + ic('trash') + '</button></div>'; }).join('');
  }
  function openTools() {
    var ctl = T.sheet.open({ title: 'Ekspor / impor pin', html:
      '<div class="tc-soft">Ekspor menyalin atau mengunduh JSON pin. Impor menambahkan pin baru tanpa menimpa yang sudah ada.</div>' +
      '<div class="tc-grid" style="margin:8px 0"><button type="button" class="tc-btn" data-tc="copy">' + ic('up') + 'Salin JSON</button><button type="button" class="tc-btn" data-tc="dl">' + ic('down') + 'Unduh .json</button></div>' +
      '<label class="tc-soft" for="tcPinImp">Tempel JSON untuk diimpor</label><textarea id="tcPinImp" class="tc-in" rows="6" spellcheck="false" placeholder=\'{"pins":[...]}\' style="font-family:monospace;font-size:13px"></textarea>' +
      '<div style="margin-top:8px"><button type="button" class="tc-btn pri blk" data-tc="imp">' + ic('plus') + 'Impor</button></div><div class="tc-soft" data-msg style="margin-top:8px" role="status"></div>',
      onAction: function (a) {
        var msg = ctl.el.querySelector('[data-msg]');
        if (a === 'copy') {
          var txt = exportJson();
          if (global.navigator.clipboard && global.navigator.clipboard.writeText) global.navigator.clipboard.writeText(txt).then(function () { msg.textContent = 'JSON disalin (' + pins().length + ' pin).'; }, function () { ctl.el.querySelector('#tcPinImp').value = txt; msg.textContent = 'Penyalinan diblokir; JSON ditaruh di kotak teks, salin manual.'; });
          else { ctl.el.querySelector('#tcPinImp').value = txt; msg.textContent = 'JSON ditaruh di kotak teks, salin manual.'; }
        } else if (a === 'dl') {
          try { var u = global.URL.createObjectURL(new Blob([exportJson()], { type: 'application/json' })), l = D.createElement('a'); l.href = u; l.download = 'pin-catatan-' + new Date().toISOString().slice(0, 10) + '.json'; D.body.appendChild(l); l.click(); l.remove(); setTimeout(function () { global.URL.revokeObjectURL(u); }, 4000); msg.textContent = 'Unduhan dimulai. Bila tak ada berkas, pakai Salin JSON.'; }
          catch (e) { msg.textContent = 'Unduh tidak didukung di sini; pakai Salin JSON.'; }
        } else if (a === 'imp') {
          try { var r = importJson(ctl.el.querySelector('#tcPinImp').value); msg.textContent = 'Impor selesai: ' + r.added + ' baru, ' + r.skipped + ' dilewati. Total ' + r.total + ' pin.'; }
          catch (e) { msg.textContent = 'Gagal impor: ' + e.message; }
        }
      } });
  }
  T.hubSections.push({
    html: function () { return tripHtml() + pinHtml(); },
    onAction: function (a, b, ctl, render) {
      if (a === 'trip-clear') { global.TravelJourney.clear(); render(); return true; }
      if (a === 'pin-del') { pinRemove(b.getAttribute('data-id')); render(); return true; }
      if (a === 'pin-here') { openAdd(); return true; }
      if (a === 'pin-tools') { openTools(); return true; }
      return false;
    }
  });
})(window);
