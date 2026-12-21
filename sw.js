// build 1797390389194
// Service worker Buku Kas.
// Tugasnya: (1) membuat app ini bisa "diinstall" di HP, (2) menyimpan cache tampilan dasar agar
// tetap terbuka saat offline, dan (3) memastikan PEMBARUAN SELALU TERAMBIL tanpa install ulang.
//
// Strategi: network-first dengan revalidasi (cache: 'no-cache'), jadi setiap kali online file terbaru
// dari server yang dipakai; cache hanya cadangan saat offline.
// Data transaksi tetap diambil langsung dari Firebase saat online.
//
// Setiap rilis: naikkan VERSION di sini DAN APP_VERSION di index.html.
const VERSION = '4.6.4';
const CACHE_NAME = 'catatanpribadi-v' + VERSION;
const APP_SHELL = ['./', './index.html', './bmkg-layers.js', './map-pro.js', './traffic-layer.js', './cctv-public.js', './admin-panel.js', './gps-access.js', './sim-panel.js', './gps-filter.js', './travel-ctx.js', './travel-journey.js', './manifest.json', './icon-192.png', './icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => /^(buku-kas-shell-|catatanpribadi-)/.test(k) && k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// v4.4.9194: identitas pemilik HP (uid + deviceId + endpoint push) & memori "Konfirmasi Aman" disimpan di cache TERPISAH (tidak ikut terhapus saat versi shell naik).
// Dipakai push handler: (1) SOS dari HP sendiri TIDAK PERNAH ditampilkan (zero self-notification), (2) push SOS terlambat untuk id yang sudah di-ack dibuang.
const SOS_STATE_CACHE = 'bk-sos-state', SOS_IDENT_KEY = './__sos_ident', SOS_ACK_KEY = './__sos_ack';
async function sosStateGet(key) { try { const c = await caches.open(SOS_STATE_CACHE), r = await c.match(key); return r ? await r.json() : null; } catch (e) { return null; } }
async function sosStatePut(key, v) { try { const c = await caches.open(SOS_STATE_CACHE); await c.put(key, new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } })); } catch (e) { /* abaikan */ } }
async function sosRememberAck(id, at) {
  const o = (await sosStateGet(SOS_ACK_KEY)) || {}, now = Date.now(); at = Number(at) || now;
  if (id) o[String(id)] = at;
  const hp = !id || !String(id).startsWith('HP-'); if (hp) o._last = Math.max(Number(o._last) || 0, at);
  Object.keys(o).forEach((k) => { if (k !== '_last' && now - o[k] > 86400000) delete o[k]; });
  await sosStatePut(SOS_ACK_KEY, o);
}
async function sosIsAcked(id, alarmMs) {
  const o = (await sosStateGet(SOS_ACK_KEY)) || {};
  if (id && o[String(id)] && Date.now() - o[String(id)] < 86400000) return true;
  return !!(alarmMs && o._last && Number(alarmMs) <= o._last && !String(id || '').startsWith('HP-'));
}
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING' || event.data?.type === 'SKIP_WAITING') self.skipWaiting();
  const m = event.data || {};
  if (m.type === 'sos-identity') event.waitUntil(sosStatePut(SOS_IDENT_KEY, { uid: String(m.uid || ''), deviceId: String(m.deviceId || ''), endpoint: String(m.endpoint || '') }));
  if (m.type === 'sos-ack-mark') event.waitUntil(sosRememberAck(m.id, m.at));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Jangan sentuh permintaan ke Firebase/Firestore/CDN/API eksternal — biarkan selalu live.
  if (url.origin !== self.location.origin) return;
  // Pengecekan versi dari aplikasi (index.html?_v=...) harus langsung ke jaringan, tanpa cache.
  if (url.searchParams.has('_v')) return;

  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('./index.html') : undefined))
      )
  );
});

// ---------------------------------------------------------------------------------------------
// Web Push alarm kendaraan (GS10G). Muncul walau aplikasi/tab tertutup. Payload dienkripsi AES-128-GCM dari Worker.
// kind === 'sos' => notifikasi darurat: tetap tampil sampai disentuh, berbunyi + bergetar lagi tiap SOS baru.
// ---------------------------------------------------------------------------------------------
const SOS_VIBRATE = [800, 200, 800, 200, 1200];
const SOS_BADGE = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><path fill="#fff" d="M48 8 92 86H4z"/><rect x="43" y="34" width="10" height="28" fill="#000"/><rect x="43" y="68" width="10" height="10" fill="#000"/></svg>');

self.addEventListener('push', (event) => event.waitUntil((async () => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { title: 'Pemberitahuan', body: event.data ? event.data.text() : '' }; }
  const sos = d.kind === 'sos';
  if (sos && !d.test) {
    // v4.4.9194: buang push SOS milik pengirim sendiri (senderUid / senderDeviceId = identitas HP ini) atau id yang sudah di-ack. Chrome mewajibkan notifikasi tampil per push,
    // jadi tampilkan notifikasi senyap lalu tutup seketika (tanpa bunyi, tanpa pesan ke halaman).
    const me = (await sosStateGet(SOS_IDENT_KEY)) || {};
    const own = (d.senderUid && me.uid && String(d.senderUid) === me.uid) || (d.sourceType === 'family_hp' && d.senderDeviceId && me.deviceId && String(d.senderDeviceId) === me.deviceId);
    if (own || (await sosIsAcked(d.alarmId, d.ts))) {
      try { await self.registration.showNotification('Buku Kas', { tag: 'sos-drop', silent: true, requireInteraction: false, data: { kind: 'drop' } }); const l = await self.registration.getNotifications({ tag: 'sos-drop' }); l.forEach((n) => n.close()); } catch (e) { /* abaikan */ }
      return;
    }
  }
  const plock = d.kind === 'parking_lock';          // Kunci Parkir Pintar: motor bergeser saat mesin mati
  const geo = d.kind === 'geofence', geoLeave = geo && d.sub === 'leave';   // Geofence real-time dari Worker: KELUAR lingkaran = tetap tampil sampai disentuh
  const opts = {
    body: String(d.body || '').slice(0, 300),
    icon: 'icon-192.png',
    badge: sos ? SOS_BADGE : 'icon-192.png',        // lencana segitiga peringatan khusus alarm SOS
    tag: String(d.tag || (sos ? 'sos' : 'info')).slice(0, 80),
    renotify: !String(d.tag || '').startsWith('tx-'),  // SOS baru tetap berbunyi lagi; transaksi (tag tx-<id>) diganti diam-diam, tidak bunyi ganda
    requireInteraction: sos || plock || geoLeave,    // tidak hilang sendiri sampai disentuh (SOS, Kunci Parkir, keluar geofence)
    silent: false,
    vibrate: sos ? SOS_VIBRATE : plock ? [500, 150, 500, 150, 500] : geoLeave ? [400, 120, 400, 120, 400] : [200, 100, 200],
    timestamp: Number(d.ts) || Date.now(),
    data: { url: String(d.url || './'), kind: d.kind || 'info', alarmId: d.alarmId || null, lat: d.lat, lon: d.lon, test: !!d.test, sourceType: d.sourceType || '', senderUid: d.senderUid || '', source: d.source || '' },
    actions: sos ? [{ action: 'OPEN_SOS', title: 'Buka SOS' }, { action: 'ACK_SOS', title: 'Konfirmasi Aman' }]
      : plock ? [{ action: 'PLOCK_CUTOFF', title: 'Matikan Mesin' }, { action: 'PLOCK_MAP', title: 'Buka Peta' }]
      : geo ? [{ action: 'GEO_MAP', title: 'Buka Peta' }] : [],
  };
  // Dedup tag (A): app sedang terbuka (foreground) & notifikasi non-darurat => jangan tampilkan di bilah status (in-app toast cukup);
  // notifikasi dengan tag yang sama yang sudah tampil diganti, bukan ditumpuk.
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const visible = wins.some((c) => c.visibilityState === 'visible');
  // (tag yang sama otomatis MENGGANTI notifikasi lama di bilah status, jadi tidak pernah muncul ganda)
  if (!(visible && !sos && String(d.tag || '').startsWith('tx-'))) await self.registration.showNotification(String(d.title || 'Buku Kas'), opts);
  // Aplikasi sedang terbuka: minta ia memunculkan layar darurat + sirene Web Audio.
  wins.forEach((c) => c.postMessage({ type: 'sos-push', payload: { ...d, kind: d.kind || 'info' } }));
})()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const d = event.notification.data || {};
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = wins.find((c) => c.url.startsWith(self.registration.scope));
    // ACK_SOS: SW tidak punya token login -> minta jendela aplikasi menutup alarm; tanpa jendela, buka ?sos=1&ack=1 (app mengonfirmasi setelah login siap).
    if (event.action === 'ACK_SOS') {
      await sosRememberAck(d.alarmId, Date.now());
      const u = new URL('./', self.registration.scope); u.searchParams.set('sos', '1'); u.searchParams.set('ack', '1'); if (d.alarmId) u.searchParams.set('alarm_id', d.alarmId);
      // Jendela yang sedang tampil boleh dikirimi pesan; jendela yang masih memuat (pesan bisa hilang) dibawa ke tautan ack langsung agar konfirmasi tidak tercecer.
      if (app && app.visibilityState === 'visible') { app.postMessage({ type: 'sos-ack', payload: { alarmId: d.alarmId } }); return; }
      if (app && app.navigate) { try { await app.focus(); return await app.navigate(u.href); } catch (e) { /* jatuh ke openWindow */ } }
      return self.clients.openWindow(u.href);
    }
    // Geofence (keluar/tiba lingkaran): buka tab Lokasi + arahkan peta ke titik kejadian (BUKAN layar SOS).
    if (d.kind === 'geofence') {
      const gu = new URL('./', self.registration.scope); gu.searchParams.set('geo', '1');
      if (isFinite(d.lat) && d.lat !== null) gu.searchParams.set('lat', d.lat); if (isFinite(d.lon) && d.lon !== null) gu.searchParams.set('lon', d.lon);
      if (d.sub) gu.searchParams.set('sub', d.sub); if (d.source) gu.searchParams.set('src', d.source); if (d.ts) gu.searchParams.set('ts', d.ts);
      if (app) { await app.focus(); app.postMessage({ type: 'geo-open', payload: { lat: d.lat, lon: d.lon, sub: d.sub, source: d.source, ts: d.ts, body: d.body } }); return; }
      return self.clients.openWindow(gu.href);
    }
    // Kunci Parkir Pintar: buka kendaraan (PLOCK_CUTOFF / badan notifikasi) atau peta (PLOCK_MAP). Pemutusan mesin TETAP lewat sidik jari/TOTP di aplikasi.
    if (d.kind === 'parking_lock') {
      const pu = new URL('./', self.registration.scope); pu.searchParams.set('parking', '1');
      if (event.action === 'PLOCK_MAP') pu.searchParams.set('map', '1'); else pu.searchParams.set('engine', 'cutoff');
      if (isFinite(d.lat) && d.lat !== null) pu.searchParams.set('lat', d.lat); if (isFinite(d.lon) && d.lon !== null) pu.searchParams.set('lon', d.lon);
      if (app) { await app.focus(); app.postMessage({ type: 'parking-open', payload: { engine: event.action !== 'PLOCK_MAP', map: event.action === 'PLOCK_MAP', lat: d.lat, lon: d.lon } }); return; }
      return self.clients.openWindow(pu.href);
    }
    // OPEN_SOS / ketuk badan notifikasi: buka jendela darurat /?sos=1 (index.html menampilkan layar merah + sirene)
    const u = new URL('./', self.registration.scope); u.searchParams.set('sos', '1');
    if (d.kind === 'sos') { u.searchParams.set('sos_alert', '1'); if (d.alarmId) u.searchParams.set('alarm_id', d.alarmId); if (d.source) u.searchParams.set('source', d.source); if (d.test) u.searchParams.set('test', '1'); if (isFinite(d.lat) && d.lat !== null) u.searchParams.set('lat', d.lat); if (isFinite(d.lon) && d.lon !== null) u.searchParams.set('lon', d.lon); }
    // v4.4.9194: JANGAN hanya postMessage ke jendela yang mungkin masih memuat (pesan hilang => layar putih "Memuat..." tanpa overlay SOS).
    // Selalu bawa jendela ke tautan darurat: skrip boot awal di index.html menampilkan layar merah seketika tanpa menunggu Firebase/Leaflet.
    if (app) {
      try { await app.focus(); } catch (e) { /* abaikan */ }
      if (d.kind === 'sos' && app.navigate) { try { return await app.navigate(u.href); } catch (e) { /* jatuh ke postMessage */ } }
      app.postMessage({ type: 'sos-open', payload: { alarmId: d.alarmId, lat: d.lat, lon: d.lon, test: !!d.test, kind: d.kind } });
      return;
    }
    return self.clients.openWindow(u.href);
  })());
});

// Langganan diganti browser: SW tidak punya token login, jadi minta jendela aplikasi (bila ada) mendaftar ulang;
// bila tidak ada jendela, index.html mendaftar ulang otomatis saat dibuka berikutnya (iopPushSync).
self.addEventListener('pushsubscriptionchange', (event) => event.waitUntil((async () => {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  wins.forEach((c) => c.postMessage({ type: 'push-resubscribe' }));
})()));
