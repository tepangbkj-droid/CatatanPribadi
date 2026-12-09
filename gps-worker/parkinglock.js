// =====================================================================================
// parkinglock.js — Kunci Parkir Pintar (Virtual Parking Lock) untuk motor GS10G.
//  * Saklar di panel kendaraan (GET/POST /api/device/parking-lock, rute dipasang di iopgps.js).
//  * Cron (iopTick -> parkingLockTick, tiap menit, tepat setelah posisi segar ditarik; sebelum v4.2.5 lewat smartTick): saat saklar ON dan mesin (ACC) mati, titik parkir dikunci setelah posisi stabil.
//    Bila motor bergeser > radius (default 15 m) -> peringatan prioritas tinggi: Web Push (VAPID) + FCM native + Telegram,
//    lengkap tombol cepat Engine Cut-Off. Pemutusan mesin TIDAK dijalankan dari Telegram; tombol membuka aplikasi
//    dan tetap melewati gerbang sidik jari/TOTP yang sudah ada (/api/device/command).
//  * Anti alarm palsu: titik parkir = rata-rata beberapa sampel GPS, pelanggaran harus terjadi 2 tick berturut-turut,
//    jeda antar-peringatan 3 menit, maksimum 10 peringatan per sesi parkir.
//  * IMEI/SIM tidak pernah ada di sini (alias vehicle_primary).
// =====================================================================================
import { validLat, validLng, haversineM } from "./security.js";
import { telegram } from "./geo.js";
import { kvGet, kvSet, pushAll } from "./index.js";
import { fcmReady, broadcast } from "./fcm.js";
import { trustedNear, withEngine } from "./engine.js";

const KEY = "parking_lock";
export const LOCK_MIN_RADIUS = 10, LOCK_MAX_RADIUS = 100, LOCK_DEFAULT_RADIUS = 15;
const SETTLE_MS = 60000, SAMPLES_NEEDED = 3, CONFIRM_TICKS = 2, COOLDOWN_MS = 3 * 60000, MAX_ALERTS = 10;
const appOrigin = (env) => String(env.ALLOW_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "");
const clampRadius = (r) => { r = Number(r); return Number.isFinite(r) ? Math.min(LOCK_MAX_RADIUS, Math.max(LOCK_MIN_RADIUS, Math.round(r))) : LOCK_DEFAULT_RADIUS; };

/** Bentuk status untuk frontend (tanpa data sensitif). */
export function publicLock(s) {
  s = s || {};
  return { on: s.on === true, radiusM: clampRadius(s.radiusM), armed: !!s.anchor, settling: s.on === true && !s.anchor && !!s.offSince,
    anchor: s.anchor ? { lat: s.anchor.lat, lng: s.anchor.lng, at: s.anchor.at } : null, since: s.since || null,
    alerts: s.alerts || 0, lastAlertAt: s.lastAlertAt || null, lastDistM: s.lastDistM || null };
}
export async function getLock(env) { return publicLock(await kvGet(env, KEY).catch(() => null)); }

/** action: "on" | "off" | "radius" | "reanchor". Mengembalikan status publik. */
export async function setLock(env, who, action, radius) {
  const cur = (await kvGet(env, KEY).catch(() => null)) || {}, now = Date.now();
  let n = { ...cur };
  if (action === "on") n = { on: true, radiusM: clampRadius(radius ?? cur.radiusM), since: now, by: who && who.email || null, offSince: 0, samples: [], anchor: null, breach: 0, alerts: 0, lastAlertAt: 0 };
  else if (action === "off") n = { on: false, radiusM: clampRadius(cur.radiusM), since: null, by: who && who.email || null, offSince: 0, samples: [], anchor: null, breach: 0, alerts: 0, lastAlertAt: 0 };
  else if (action === "radius") n.radiusM = clampRadius(radius);
  else if (action === "reanchor") { n.offSince = 0; n.samples = []; n.anchor = null; n.breach = 0; n.alerts = 0; n.lastAlertAt = 0; }
  else throw new Error("aksi tidak dikenal");
  await kvSet(env, KEY, n);
  return publicLock(n);
}

async function dispatch(env, st, dist, seq, fidsIn) {
  const fids = typeof fidsIn === "function" ? await Promise.resolve(fidsIn()).catch(() => []) : fidsIn;   // fungsi = dibaca malas, hanya saat benar-benar mengirim
  const lat = Number(st.lat), lng = Number(st.lng), d = Math.round(dist);
  const title = seq > 1 ? "KUNCI PARKIR: motor masih bergeser" : "KUNCI PARKIR: motor bergeser";
  const body = `Mesin mati, tetapi motor berpindah ±${d} m dari titik parkir. Segera cek.`;
  const map = `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`, o = appOrigin(env);
  const tag = "parking-lock", id = "PLOCK-" + Date.now();
  const url = `./?parking=1&engine=cutoff&lat=${lat}&lon=${lng}`;
  const buttons = [[{ text: "Buka Peta", url: map }]];
  if (o) buttons.push([{ text: "Matikan Mesin (verifikasi di aplikasi)", url: `${o}/?parking=1&engine=cutoff` }]);
  const text = `${title}\n${body}\n${lat.toFixed(6)}, ${lng.toFixed(6)}\nPeringatan ke-${seq}`;
  const jobs = {
    web: pushAll(env, { kind: "parking_lock", title, body, lat, lon: lng, ts: Date.now(), tag, url, alarmId: id, actions: ["engine_cutoff", "open_map"] }, { urgency: "high", ttl: 3600 }),
    tg: telegram(env, text, { buttons, detail: true }),
    fcm: fcmReady(env) ? Promise.all((Array.isArray(fids) ? fids : []).slice(0, 20).map((fid) => broadcast(env, fid, { type: "PARKING_LOCK", category: "PARKING_LOCK", source: "GPS_GS10G", title, body, lat: String(lat), lng: String(lng), at: Date.now(), tag, alarmId: id },
      { ttl: 1800, notification: { title, body }, channel: "family_alerts", tag }).catch(() => null))) : Promise.resolve([]),
  };
  const keys = Object.keys(jobs), rs = await Promise.allSettled(keys.map((k) => jobs[k])), out = {};
  keys.forEach((k, i) => { out[k] = rs[i].status === "fulfilled" ? rs[i].value : null; });
  const web = Number(out.web && out.web.sent) || 0, fcm = Array.isArray(out.fcm) ? out.fcm.reduce((a, r) => a + ((r && r.sent) || 0), 0) : 0, tgOk = !!(out.tg && out.tg.ok);
  await env.DB.prepare("INSERT INTO parking_lock_events(at,dist_m,lat,lng,seq,push_web,push_fcm,telegram_ok) VALUES(?,?,?,?,?,?,?,?)").bind(Date.now(), dist, lat, lng, seq, web, fcm, tgOk ? 1 : 0).run().catch(() => {});
}

/** Dipanggil dari smartTick (tiap menit). fids = daftar family id untuk FCM. */
export async function parkingLockTick(env, st, fids) {
  if (!env.DB) return;
  const s = await kvGet(env, KEY).catch(() => null);
  if (!s || s.on !== true) return;
  if (!st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return;      // data basi/offline: jangan menebak
  st = await withEngine(env, st).catch(() => st);                                // status mesin selalu terisi (tanpa ini, undefined dianggap "mesin hidup" => kunci tak pernah aktif)
  const now = Date.now(), n = { ...s, samples: Array.isArray(s.samples) ? s.samples.slice(-5) : [] };
  if (st.engineRunning !== false) {                                               // mesin hidup (engine.js, bukan ACC mentah) / status tidak pasti: lepas kunci titik parkir
    if (n.anchor || n.offSince || n.alerts || n.breach) { n.anchor = null; n.offSince = 0; n.samples = []; n.breach = 0; n.alerts = 0; n.lastAlertAt = 0; await kvSet(env, KEY, n); }
    return;
  }
  if (!n.offSince) n.offSince = now;
  if (!n.anchor) {                                                                // fase menunggu posisi stabil
    n.samples.push({ lat: st.lat, lng: st.lng });
    if (now - n.offSince >= SETTLE_MS && n.samples.length >= SAMPLES_NEEDED) {
      const m = n.samples.slice(-SAMPLES_NEEDED);
      n.anchor = { lat: m.reduce((a, p) => a + p.lat, 0) / m.length, lng: m.reduce((a, p) => a + p.lng, 0) / m.length, at: now };
      n.samples = [];
    }
    await kvSet(env, KEY, n); return;
  }
  const radius = clampRadius(n.radiusM), dist = haversineM(n.anchor, { lat: st.lat, lng: st.lng });
  n.lastDistM = Math.round(dist);
  const gpsMs = Number(st.gpsMs) || Number(st.serverMs) || now, lp = n.lastPos;
  const jump = !!(lp && haversineM(lp, st) > 1000 && Math.abs(gpsMs - (Number(lp.gpsMs) || 0)) < 30000);      // lompatan tunggal > 1000 m dalam < 30 dtk = glitch GPS, bukan bukti
  n.lastPos = { lat: st.lat, lng: st.lng, gpsMs };
  if (jump) { await kvSet(env, KEY, n); return; }
  if (dist <= radius) { n.breach = 0; await kvSet(env, KEY, n); return; }
  const tc = await trustedNear(env, st.lat, st.lng, now);                         // dibawa bareng HP keluarga tepercaya = aman; titik parkir ikut pindah
  if (tc.ok) { n.anchor = { lat: st.lat, lng: st.lng, at: now, follow: tc.who }; n.breach = 0; n.lastDistM = 0; await kvSet(env, KEY, n); return; }
  n.breach = (n.breach || 0) + 1;
  const far = dist >= Math.max(radius * 3, 60);                                  // jelas bukan jitter GPS (diderek / diangkut): tidak perlu menunggu tick ke-2
  if ((n.breach >= CONFIRM_TICKS || far) && (n.alerts || 0) < MAX_ALERTS && now - (n.lastAlertAt || 0) >= COOLDOWN_MS) {
    n.alerts = (n.alerts || 0) + 1; n.lastAlertAt = now;
    await kvSet(env, KEY, n);                                                     // simpan dulu agar tick paralel tidak mengirim ganda
    await dispatch(env, st, dist, n.alerts, fids).catch((e) => console.error("parkinglock dispatch", e && e.message));
    return;
  }
  await kvSet(env, KEY, n);
}
