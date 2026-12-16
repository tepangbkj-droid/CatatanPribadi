// Sandbox telemetri QA (admin). Lokal di perangkat ini: tidak mengubah data server, riwayat, odometer asli, atau lokasi yang dilihat orang lain.
(function () {
  window.ADM_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/></svg>';
  document.head.insertAdjacentHTML('beforeend', `<style>
  .adm-sheet{--b:rgba(255,255,255,.92);--f:#15202b;--c:rgba(127,127,127,.14);background:var(--b);color:var(--f);border:0;border-radius:20px;box-shadow:0 12px 40px rgba(0,0,0,.3);backdrop-filter:blur(16px);padding:16px;width:min(94vw,440px);max-height:80vh;overflow:auto;box-sizing:border-box;font:14px/1.4 system-ui}
  @media(prefers-color-scheme:dark){.adm-sheet{--b:rgba(24,30,40,.94);--f:#eef2f7}}
  div.adm-sheet{position:fixed;left:3vw;right:3vw;bottom:calc(env(safe-area-inset-bottom,0px) + 8px);margin:auto;z-index:10000;max-height:62vh}
  .adm-sheet button,.adm-sheet input,.adm-sheet select{font:inherit;color:inherit;min-height:42px;border:0;border-radius:12px;background:var(--c);padding:0 12px;margin:3px 0;box-sizing:border-box}
  .adm-sheet option{color:#000}.adm-sheet input[type=password],.adm-sheet input:not([type]),.adm-sheet select,.adm-sheet input[type=range]{width:100%}
  .adm-head{display:flex;gap:8px;align-items:center}.adm-head b{flex:1;font-size:17px}
  .adm-badge{border-radius:12px;padding:8px 12px;font-weight:600;background:#16a34a33}.adm-badge.off{background:#f59e0b44}
  .adm-row{display:flex;justify-content:space-between;align-items:center}
  .adm-sheet .adm-switch{appearance:none;width:52px;min-height:30px;border-radius:30px;padding:0;background:radial-gradient(circle at 15px 15px,#fff 11px,#8888 12px)}
  .adm-sheet .adm-switch:checked{background:radial-gradient(circle at 37px 15px,#fff 11px,#16a34a 12px)}
  .sim-badge{position:fixed;top:calc(env(safe-area-inset-top,0px) + 4px);left:50%;transform:translateX(-50%);z-index:10001;background:#dc2626;color:#fff;border-radius:99px;padding:5px 14px;font:700 12px system-ui;white-space:nowrap}
  </style>`);
  const maps = [];
  window.L?.Map.addInitHook(function () { maps.push(this); });
  let close = null;
  window.stopSimulasi = () => close?.();
  window.openSimulasi = function (trips) {
    close?.();
    if (!window.L) return alert('Peta belum siap, coba lagi.');
    const usable = trips.filter((t) => t.route && t.route.length > 1);
    const el = document.createElement('div'), badge = document.createElement('div');
    el.className = 'adm-sheet'; badge.className = 'sim-badge'; badge.textContent = 'MODE SIMULASI QA AKTIF';
    el.innerHTML = `<div class="adm-head">${window.ADM_ICON}<b>Sandbox Telemetri</b><button id="sMin">Kecilkan</button></div><div id="sHud" class="adm-badge off">Ketuk peta untuk memindahkan titik</div>
    <div id="sBody"><div id="sMap" style="height:180px;border-radius:14px"></div>
    <input id="sQ" placeholder="Lat,Lng atau nama tempat"><button id="sFind">Pindahkan</button> <button id="sFence">Geofence uji 100 m</button>
    <label>Kecepatan <output id="oV">30</output> km/jam<input type="range" id="sV" min="0" max="120" value="30"></label>
    <label>Akurasi <output id="oA">8</output> m<input type="range" id="sA" min="3" max="50" value="8"></label>
    <label class="adm-row">ACC<input type="checkbox" class="adm-switch" id="sAcc" checked></label>
    <button id="sFrom">Jadikan titik awal</button> <button id="sTo">Rute ke titik ini</button>
    <select id="sTrip"><option value="">Pilih riwayat perjalanan…</option>${usable.map((t, i) => `<option value="${i}">${new Date(t.startedAt).toLocaleString('id-ID')} · ${t.distKm} km</option>`).join('')}</select>
    <label class="adm-row"><span>Balik rute</span><input type="checkbox" class="adm-switch" id="sRev"></label>
    <button id="sPlay">Play</button> <button id="sPause">Pause</button> <button id="sStop">Stop</button>
    <select id="sRate">${[1, 2, 5, 10].map((n) => `<option value="${n}">${n}×</option>`).join('')}</select>
    <input type="range" id="sSeek" min="0" max="1000" value="0" aria-label="Progres rute"></div>
    <button id="sEnd" style="width:100%;background:#dc2626;color:#fff">Hentikan Simulasi &amp; Kembali ke GPS Asli</button>`;
    document.body.append(badge, el);
    const $ = (id) => el.querySelector('#' + id);
    let here = L.latLng(-6.373, 106.815), from = null, path = [here], cum = [0], at = 0, odo = 0, head = 0, playing = false, fence = null;
    const own = L.map($('sMap')).setView(here, 14);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap' }).addTo(own);
    const layer = (m) => ({
      m, dot: L.circleMarker(here, { color: '#dc2626', radius: 9, fillOpacity: .9 }).bindTooltip('SIMULASI', { permanent: true }).addTo(m),
      acc: L.circle(here, { radius: 8, color: '#dc2626', weight: 1 }).addTo(m),
    });
    const layers = [layer(own)];
    const pick = (e) => setPath([e.latlng]);
    const sync = () => { for (const m of maps) if (m.getContainer().isConnected && !layers.some((l) => l.m === m)) { layers.push(layer(m)); m.on('click', pick); draw(); } };
    const total = () => cum[cum.length - 1];
    function draw() {
      for (const l of layers) { l.dot.setLatLng(here); l.acc.setLatLng(here).setRadius(+$('sA').value); if (l.m._loaded) l.m.panTo(here, { animate: false }); }
      const v = playing && $('sAcc').checked ? $('sV').value : 0;
      $('sHud').textContent = `${v} km/jam · arah ${Math.round(head)}° · odo uji ${(odo / 1000).toFixed(2)} km · ±${$('sA').value} m · ACC ${$('sAcc').checked ? 'ON' : 'OFF'}` + (fence ? (own.distance(here, fence.getLatLng()) <= 100 ? ' · DALAM geofence' : ' · LUAR geofence') : '');
    }
    function setPath(pts) {
      playing = false; path = pts.map((p) => L.latLng(p)); cum = [0]; at = 0;
      for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + own.distance(path[i - 1], path[i]));
      here = path[0]; $('sSeek').value = 0; if (path.length > 1) own.fitBounds(L.latLngBounds(path)); draw();
    }
    function seek(m) {
      at = Math.max(0, Math.min(total(), m)); if (path.length < 2) return;
      let i = 1; while (i < path.length - 1 && cum[i] < at) i++;
      const a = path[i - 1], b = path[i], f = (at - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
      here = L.latLng(a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f);
      head = (Math.atan2((b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat) * 180 / Math.PI + 360) % 360;
      $('sSeek').value = 1000 * at / (total() || 1); draw();
    }
    const timer = setInterval(() => {
      sync();
      if (!playing || !$('sAcc').checked) return;
      const step = $('sV').value / 3.6 * 0.5 * $('sRate').value, before = at;
      seek(at + step); odo += at - before; if (at >= total()) { playing = false; } draw();
    }, 500);
    own.on('click', (e) => setPath([e.latlng]));
    sync();
    $('sFind').onclick = async () => {
      const q = $('sQ').value.trim(), m = q.match(/^(-?[\d.]+)\s*,\s*(-?[\d.]+)$/);
      if (m) return setPath([[+m[1], +m[2]]]);
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(q)).then((x) => x.json()).catch(() => []);
      if (r[0]) { setPath([[+r[0].lat, +r[0].lon]]); own.setView(here, 16); } else $('sHud').textContent = 'Tempat tidak ditemukan';
    };
    $('sFence').onclick = () => { fence?.remove(); fence = L.circle(here, { radius: 100, color: '#2563eb' }).addTo(own); draw(); };
    $('sFrom').onclick = () => { from = here; $('sHud').textContent = 'Titik awal disimpan. Ketuk tujuan, lalu "Rute ke titik ini".'; };
    $('sTo').onclick = async () => {
      if (!from) return void ($('sHud').textContent = 'Pilih titik awal dulu');
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${here.lng},${here.lat}?overview=full&geometries=geojson`).then((x) => x.json()).catch(() => null);
      if (r?.routes?.[0]) setPath(r.routes[0].geometry.coordinates.map((c) => [c[1], c[0]])); else $('sHud').textContent = 'Rute tidak tersedia';
    };
    const trip = () => { const t = usable[$('sTrip').value]; if ($('sTrip').value !== '' && t) setPath($('sRev').checked ? [...t.route].reverse() : t.route); };
    $('sTrip').onchange = trip; $('sRev').onchange = trip;
    $('sPlay').onclick = () => { if (at >= total()) seek(0); playing = path.length > 1; };
    $('sPause').onclick = () => { playing = false; draw(); };
    $('sStop').onclick = () => { playing = false; odo = 0; seek(0); draw(); };
    $('sSeek').oninput = () => seek($('sSeek').value / 1000 * total());
    for (const [s, o] of [['sV', 'oV'], ['sA', 'oA']]) $(s).oninput = () => { $(o).value = $(s).value; draw(); };
    $('sAcc').onchange = draw;
    $('sMin').onclick = () => { $('sBody').hidden = !$('sBody').hidden; own.invalidateSize(); };
    close = () => { clearInterval(timer); for (const l of layers) { if (l.m !== own) l.m.off('click', pick); l.dot.remove(); l.acc.remove(); } own.remove(); el.remove(); badge.remove(); close = null; };
    $('sEnd').onclick = close;
    draw();
  };
})();
