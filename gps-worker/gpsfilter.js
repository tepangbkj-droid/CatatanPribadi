// DIHASILKAN dari gps-filter.js oleh tools/sync-copies.mjs. Jangan diedit langsung.
/* =====================================================================================
 * gps-filter.js — penghalus posisi untuk pantauan live. Tanpa dependensi, tanpa jaringan.
 *
 *   var f = GpsFilter.create({ defaultAcc: 12, maxAcc: 150 });
 *   var out = f.push({ lat, lng, ts, acc?, speedKmh?, heading?, sats? });
 *   out = { lat, lng, acc (perkiraan galat, m), speedKmh, heading|null, quality: 'baik'|'sedang'|'rendah', held, rejected|null }
 *
 * Tahapan: (1) buang fix basi / mundur waktu, (2) buang akurasi buruk, (3) buang lompatan mustahil (> 216 km/j), tetapi menerima
 * setelah 3 kali berturut-turut agar tidak beku saat memang pindah jauh (mis. sinyal hilang lalu pulih), (4) Kalman posisi dengan
 * derau proses mengikuti kecepatan, (5) kunci posisi saat diam supaya titik tidak "menari" di tempat parkir, (6) kecepatan & arah
 * dihaluskan (arah dari perpindahan >= 8 m bila perangkat tidak memberi arah).
 * ===================================================================================== */
(function (global) {
  'use strict';
  var RAD = Math.PI / 180, M_LAT = 111320;

  function accFromSats(n) {                         // perkiraan galat GS10G dari jumlah satelit bila perangkat tak memberi akurasi
    if (!(n >= 0) || n === 0) return null;
    return n >= 10 ? 6 : n >= 8 ? 9 : n >= 6 ? 14 : n >= 4 ? 25 : 60;
  }
  function create(o) {
    o = o || {};
    var defAcc = o.defaultAcc > 0 ? o.defaultAcc : 15, maxAcc = o.maxAcc > 0 ? o.maxAcc : 150;
    var maxMps = o.maxSpeedMps > 0 ? o.maxSpeedMps : 38.9;             // 140 km/j (Gear 125 / jalan kota)
    var holdKmh = o.holdKmh > 0 ? o.holdKmh : 2.5;                      // di bawah ini dianggap diam
    var s = null;                                                       // state

    function toXY(lat, lng) { return { x: (lng - s.o.lng) * M_LAT * Math.cos(s.o.lat * RAD), y: (lat - s.o.lat) * M_LAT }; }
    function toLL(x, y) { return { lat: s.o.lat + y / M_LAT, lng: s.o.lng + x / (M_LAT * Math.cos(s.o.lat * RAD)) }; }
    function qual(a) { return a < 15 ? 'baik' : a < 40 ? 'sedang' : 'rendah'; }
    function snapshot(rej) {
      var p = s.hold ? s.hold : { x: s.x, y: s.y }, ll = toLL(p.x, p.y), a = Math.sqrt(s.p);
      return { lat: ll.lat, lng: ll.lng, acc: a, speedKmh: s.kmh, heading: s.head, quality: qual(a), held: !!s.hold, rejected: rej || null };
    }
    function reset() { s = null; }

    function push(f) {
      if (!f) return null;
      var lat = +f.lat, lng = +f.lng, ts = +f.ts || Date.now();
      if (!isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return s ? snapshot('invalid') : null;
      var acc = f.acc > 0 ? +f.acc : (accFromSats(+f.sats) || defAcc);
      var satsBad = f.sats >= 0 && f.sats !== null && f.sats !== '' && +f.sats < 4;   // satelit < 4 (bila diketahui) = fix tidak dipercaya
      if (!s) {
        s = { lastAcc: acc, o: { lat: lat, lng: lng }, x: 0, y: 0, p: acc * acc, t: ts, kmh: f.speedKmh >= 0 ? +f.speedKmh : 0, head: isFinite(f.heading) && f.heading >= 0 ? +f.heading : null,
          vx: 0, vy: 0, hold: null, still: 0, bad: 0, rej: 0, lastXY: { x: 0, y: 0 }, lastHeadAt: { x: 0, y: 0 } };
        return snapshot(null);
      }
      if (ts <= s.t) return snapshot('stale');                          // duplikat / mundur
      var dt = Math.min(120, (ts - s.t) / 1000), m = toXY(lat, lng);
      if (acc > maxAcc && s.rej < 5) { s.rej++; return snapshot('akurasi'); }      // 5x berturut-turut buruk: terima dengan bobot kecil
      // sinyal kasar (BTS/Wi-Fi, > 45 m) tepat setelah fix bagus (<= 25 m) atau satelit < 4: tahan posisi lama (maks 4x berturut-turut, lalu diterima)
      if (((acc > 45 && s.lastAcc <= 25) || satsBad) && s.rej < 4) { s.rej++; return snapshot('akurasi'); }
      if (acc <= maxAcc) s.rej = 0;

      var dx = m.x - s.x, dy = m.y - s.y, dist = Math.hypot(dx, dy);
      var impliedMps = dist / dt, rawDt = (ts - s.t) / 1000;
      if ((impliedMps > maxMps && dist > 3 * acc + 50) || (rawDt < 5 && dist > 400)) {   // > 140 km/j, atau > 400 m dalam < 5 dtk = lompatan                  // lompatan mustahil
        if (++s.bad < 3) return snapshot('lompatan');
        s.o = { lat: lat, lng: lng }; s.x = 0; s.y = 0; s.p = acc * acc; s.t = ts; s.hold = null; s.vx = s.vy = 0; s.bad = 0;   // pindah sungguhan: mulai ulang
        return snapshot(null);
      }
      s.bad = 0; s.lastAcc = acc;

      var devKmh = isFinite(f.speedKmh) && f.speedKmh >= 0 ? +f.speedKmh : null;
      var curKmh = devKmh != null ? devKmh : impliedMps * 3.6;
      var mps = Math.max(0, curKmh / 3.6);

      // Kalman posisi: derau proses mengikuti kecepatan (lebih longgar saat melaju, ketat saat diam)
      var q = Math.max(1.5, mps * 0.6);
      s.p += dt * q * q;
      var R = Math.max(4, acc) * Math.max(4, acc), K = s.p / (s.p + R);
      var px = s.x + s.vx * dt * 0.5, py = s.y + s.vy * dt * 0.5;       // prediksi gerak dipakai separuh (lebih tahan belokan/derau)
      s.x = px + K * (m.x - px); s.y = py + K * (m.y - py); s.p = (1 - K) * s.p;
      s.vx += 0.4 * ((dx / dt) - s.vx); s.vy += 0.4 * ((dy / dt) - s.vy);
      s.t = ts;
      s.kmh = s.kmh + 0.45 * (curKmh - s.kmh);

      // kunci saat diam: titik tidak bergerak sampai benar-benar pergi (>= max(2*akurasi, 25 m) selama 3 sampel)
      if (s.kmh < holdKmh && (devKmh == null || devKmh < holdKmh + 1)) {
        if (!s.hold) s.hold = { x: s.x, y: s.y };
        var dh = Math.hypot(m.x - s.hold.x, m.y - s.hold.y);
        if (dh > Math.max(2 * acc, 25)) { if (++s.still >= 3) { s.hold = null; s.still = 0; } } else s.still = 0;
        if (s.hold) s.kmh = 0;
      } else { s.hold = null; s.still = 0; }

      // arah
      if (isFinite(f.heading) && f.heading >= 0 && mps > 1.5) s.head = +f.heading;
      else {
        var hx = s.x - s.lastHeadAt.x, hy = s.y - s.lastHeadAt.y;
        if (Math.hypot(hx, hy) >= 8 && !s.hold) { var h = (Math.atan2(hx, hy) / RAD + 360) % 360; s.head = s.head == null ? h : circMix(s.head, h, 0.5); s.lastHeadAt = { x: s.x, y: s.y }; }
      }
      return snapshot(null);
    }
    function circMix(a, b, w) { var d = ((b - a + 540) % 360) - 180; return (a + d * w + 360) % 360; }
    return { push: push, reset: reset, state: function () { return s ? snapshot(null) : null; } };
  }
  global.GpsFilter = { create: create, accFromSats: accFromSats };
})(globalThis);

export const GpsFilter = globalThis.GpsFilter;
