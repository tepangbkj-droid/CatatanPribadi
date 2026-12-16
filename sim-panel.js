// Mode SIMULASI (admin). Hanya berjalan di layar ini: tidak menulis ke server, riwayat, odometer, atau lokasi live.
window.openSimulasi = async function (trips) {
  if (!window.L) {
    const base = 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/';
    document.head.insertAdjacentHTML('beforeend', `<link rel="stylesheet" href="${base}leaflet.css">`);
    await new Promise((ok, no) => { const s = document.createElement('script'); s.src = base + 'leaflet.js'; s.onload = ok; s.onerror = no; document.head.appendChild(s); });
  }
  const P = { 'Rumah Beji': [-6.373, 106.815], 'Green Pramuka Square': [-6.189, 106.874], 'Stasiun Cawang': [-6.2426, 106.8587], 'Stasiun Gondangdia': [-6.186, 106.8326] };
  const usable = trips.filter((t) => t.route && t.route.length > 1);
  const when = (ms) => new Date(ms).toLocaleString('id-ID');
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;background:Canvas;color:CanvasText;padding:env(safe-area-inset-top) 6px 6px';
  el.innerHTML = `<b style="background:#c00;color:#fff;text-align:center;padding:8px">SIMULASI — BUKAN LOKASI ASLI</b>
  <div><select id="sT"><option value="">Titik manual</option>${usable.map((t, i) => `<option value="${i}">${when(t.startedAt)} · ${t.distKm} km · ${t.route.length} titik</option>`).join('')}</select>
  <select id="sP">${Object.keys(P).map((k) => `<option>${k}</option>`).join('')}</select>
  <label><input type="checkbox" id="sR">Balik rute</label> <label>Mulai <input type="datetime-local" id="sW"></label>
  <label>km/jam <input id="sV" type="number" value="30" min="0" max="140" style="width:4em"></label>
  <label>Arah° <input id="sH" type="number" value="0" min="0" max="359" style="width:4em"></label>
  <label><input type="checkbox" id="sA" checked>ACC ON</label>
  <label>Menit (0 = manual) <input id="sD" type="number" value="30" style="width:4em"></label>
  <select id="sX"><option value="1">1×</option><option value="10">10×</option><option value="60">60×</option></select>
  <button id="sGo">Putar</button> <button id="sStop">Stop</button> <button id="sNo">Tutup</button></div>
  <div id="sI">Ketuk peta untuk memilih titik manual.</div><div id="sM" style="flex:1;min-height:200px"></div>`;
  document.body.appendChild(el);
  const $ = (id) => el.querySelector('#' + id);
  const map = L.map($('sM')).setView(P['Rumah Beji'], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap' }).addTo(map);
  const mark = L.circleMarker(P['Rumah Beji'], { color: '#c00', radius: 9 }).addTo(map).bindTooltip('SIMULASI', { permanent: true });
  let timer = null, line = null, point = P['Rumah Beji'];
  const stop = () => { clearInterval(timer); timer = null; };
  const place = (p) => { point = p; mark.setLatLng(p); map.panTo(p); };
  map.on('click', (e) => { stop(); place([e.latlng.lat, e.latlng.lng]); });
  $('sP').onchange = () => { stop(); place(P[$('sP').value]); };
  $('sStop').onclick = stop;
  $('sNo').onclick = () => { stop(); map.remove(); el.remove(); };
  $('sGo').onclick = () => {
    stop(); if (line) line.remove(); line = null;
    const t = usable[$('sT').value === '' ? -1 : +$('sT').value], x = +$('sX').value;
    const t0 = $('sW').value ? new Date($('sW').value).getTime() : Date.now();
    let route = null, cum = [0], dur = (+$('sD').value || 0) * 60, ms = 0, from = point;
    if (t) {
      route = $('sR').checked ? [...t.route].reverse() : t.route;
      for (let i = 1; i < route.length; i++) cum.push(cum[i - 1] + map.distance(route[i - 1], route[i]));
      dur = t.durationSec || cum[cum.length - 1] / 8;
      line = L.polyline(route, { color: '#c00', dashArray: '6 8' }).addTo(map); map.fitBounds(line.getBounds());
    }
    timer = setInterval(() => {
      ms += 500 * x; let sec = ms / 1000; const end = dur > 0 && sec >= dur; if (end) sec = dur;
      let p, v = +$('sV').value || 0;
      if (route) {
        const d = cum[cum.length - 1] * sec / dur; let i = 1; while (i < cum.length - 1 && cum[i] < d) i++;
        const f = Math.min(1, (d - cum[i - 1]) / (cum[i] - cum[i - 1] || 1)), a = route[i - 1], b = route[i];
        p = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; v = cum[cum.length - 1] / dur * 3.6;
        mark.setLatLng(p); point = p;
      } else {
        if (!$('sA').checked) v = 0;
        const m = v / 3.6 * sec, h = (+$('sH').value || 0) * Math.PI / 180;
        place([from[0] + m * Math.cos(h) / 111320, from[1] + m * Math.sin(h) / (111320 * Math.cos(from[0] * Math.PI / 180))]);
      }
      $('sI').textContent = `SIMULASI · ${when(t0 + sec * 1000)} · ${Math.round(v)} km/jam · ACC ${$('sA').checked ? 'ON' : 'OFF'}`;
      if (end) stop();
    }, 500);
  };
};
