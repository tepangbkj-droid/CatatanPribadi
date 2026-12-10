// =====================================================================================
// smart.js — Bagian C: Modul 1 (servis & BBM Yamaha Gear 125), Modul 2 (anti-maling / towing / aki),
// Modul 3 (briefing pagi 06:30 WIB + Smart Watchdog). Dipanggil dari entry.js scheduled() (tiap menit), TANPA mengubah iopTick.
// Semua alert: FCM ke seluruh keluarga + Telegram. IMEI/SIM tidak pernah muncul di sini.
// =====================================================================================
import { validLat, validLng, haversineM, cleanText } from "./security.js";
import { fcmReady, broadcast } from "./fcm.js";
import { telegram, telegramConfig, railSnap, nearestStation } from "./geo.js";
import { kvGet, kvSet } from "./index.js";
import { familyFids } from "./iopgps.js";
import { weatherAt, rainWarning } from "./bmkg.js";
import { withEngine, trustedNear } from "./engine.js";
import { tripTotals } from "./track.js";
import { theftGuardTick } from "./theftguard.js";

const VEH = "vehicle_primary";
const KM_PER_L = 47, FUEL_ALERT_KM = 180, SERVICE_ALERT_KM = 100;
const NIGHT_FROM = 22, NIGHT_TO = 5;                   // jam WIB: auto-arming Mode Parkir
const PARK_AFTER_MS = 3 * 60000, GUARD_RADIUS_M = 50, TOW_M = 50;
const TOW_CONFIRM_GAP_MS = 35000, TOW_CAND_MAX_MS = 10 * 60000, TOW_JUMP_M = 1000, TOW_JUMP_S = 30, TOW_CONSISTENT_M = 300, MIN_SAT = 5;
const wibHour = (ms) => new Date(ms + 7 * 3600000).getUTCHours();
const wibMinute = (ms) => new Date(ms + 7 * 3600000).getUTCMinutes();
const wibDate = (ms) => new Date(ms + 7 * 3600000).toISOString().slice(0, 10);
const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString("id-ID");

// ---------- pengirim alert bersama ----------
export async function alertAll(env, a) {
  const out = { fcm: 0, tg: false };
  if (fcmReady(env) && env.DB) {
    const fids = await familyFids(env).catch(() => []);
    const data = { type: a.sos ? "SOS_EMERGENCY" : a.type || "alert", category: a.category || (a.sos ? "SOS_SIREN" : "INFO"), source: "GPS_GS10G", title: a.title, body: a.body,
      lat: a.lat ?? "", lng: a.lng ?? "", at: Date.now(), tag: a.tag || a.type || "alert", alarmId: a.alarmId || (a.tag || "alert") + "-" + Date.now() };
    for (const fid of fids) {
      const r = await broadcast(env, fid, data, a.sos ? { ttl: 300 } : { ttl: 1800, notification: { title: a.title, body: a.body }, channel: "family_alerts", tag: a.tag || a.type }).catch(() => null);
      if (r) out.fcm += r.sent || 0;
    }
  }
  out.tg = await telegram(env, a.title + "\n" + a.body + (a.lat != null && validLat(+a.lat) ? `\nhttps://maps.google.com/?q=${(+a.lat).toFixed(6)},${(+a.lng).toFixed(6)}` : "")).catch(() => false);
  return out;
}
// Telegram Live Location (1 jam) untuk kasus towing.
export async function telegramLive(env, lat, lng) {
  const c = telegramConfig(env); if (c.missing.length || !validLat(lat) || !validLng(lng)) return false;
  await Promise.all(c.ids.map((id) => fetch(`https://api.telegram.org/bot${c.token}/sendLocation`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: id, latitude: lat, longitude: lng, live_period: 3600 }) }).catch(() => null)));
  return true;
}

// =====================================================================================
// MODUL 1 — jarak tempuh Haversine saat ACC ON, BBM (47 km/L), servis berkala
// =====================================================================================
export async function getMaintenance(env) {
  let row = await env.DB.prepare("SELECT * FROM vehicle_maintenance WHERE id=?").bind(VEH).first();
  if (!row) { await env.DB.prepare("INSERT OR IGNORE INTO vehicle_maintenance(id,last_odometer_km,updated_at) VALUES(?,0,?)").bind(VEH, Date.now()).run(); row = await env.DB.prepare("SELECT * FROM vehicle_maintenance WHERE id=?").bind(VEH).first(); }
  return row;
}
export async function maintenanceTick(env, st) {
  if (!env.DB || !st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return;
  const row = await getMaintenance(env), now = Date.now();
  if (st.engineRunning !== true) { if (row.last_lat != null) await env.DB.prepare("UPDATE vehicle_maintenance SET last_lat=NULL,last_lng=NULL WHERE id=?").bind(VEH).run(); return; }   // mesin mati (engine.js, bukan ACC mentah): putus rantai, derek tidak dihitung
  if (row.last_lat == null) { await env.DB.prepare("UPDATE vehicle_maintenance SET last_lat=?,last_lng=?,updated_at=? WHERE id=?").bind(st.lat, st.lng, now, VEH).run(); return; }
  const dKm = haversineM({ lat: row.last_lat, lng: row.last_lng }, { lat: st.lat, lng: st.lng }) / 1000;
  if (dKm > 5) { await env.DB.prepare("UPDATE vehicle_maintenance SET last_lat=?,last_lng=? WHERE id=?").bind(st.lat, st.lng, VEH).run(); return; }   // lompatan GPS / celah data: jangan dihitung
  if (dKm < 0.03) return;                                                                                                              // < 30 m = drift; titik acuan tidak digeser supaya gerak pelan tetap terakumulasi
  const left = (v) => Math.max(0, (Number(v) || 0) - dKm);
  const n = { odo: (Number(row.last_odometer_km) || 0) + dKm, fuel: (Number(row.fuel_trip_km) || 0) + dKm, oe: left(row.oil_engine_rem_km), og: left(row.oil_gear_rem_km), cb: left(row.cvt_brake_rem_km) };
  await env.DB.prepare("UPDATE vehicle_maintenance SET last_odometer_km=?,fuel_trip_km=?,oil_engine_rem_km=?,oil_gear_rem_km=?,cvt_brake_rem_km=?,last_lat=?,last_lng=?,updated_at=? WHERE id=?")
    .bind(n.odo, n.fuel, n.oe, n.og, n.cb, st.lat, st.lng, now, VEH).run();
  if (n.fuel >= FUEL_ALERT_KM && now - (row.fuel_alert_at || 0) > 3600000) {
    await env.DB.prepare("UPDATE vehicle_maintenance SET fuel_alert_at=? WHERE id=?").bind(now, VEH).run();
    await alertAll(env, { type: "fuel", tag: "fuel-low", title: "⛽ Waktunya isi bensin", body: `Sudah ${fmt1(n.fuel)} km sejak isi terakhir (~${fmt1(n.fuel / KM_PER_L)} L terpakai, estimasi ${KM_PER_L} km/L).` });
  }
  const items = [["Oli mesin", n.oe], ["Oli gearbox", n.og], ["CVT / kampas rem", n.cb]].filter((x) => x[1] < SERVICE_ALERT_KM).sort((a, b) => a[1] - b[1]);
  if (items.length && now - (row.service_alert_at || 0) > 12 * 3600000) {
    await env.DB.prepare("UPDATE vehicle_maintenance SET service_alert_at=? WHERE id=?").bind(now, VEH).run();
    await alertAll(env, { type: "service", tag: "service-due", title: "🔧 Servis Gear 125 segera", body: items.map((x) => `${x[0]}: sisa ${Math.round(x[1])} km`).join(" • ") });
  }
}
// Aksi pengguna: isi bensin / selesai servis / kalibrasi odometer (dipanggil POST /api/vehicle/maintenance).
export async function maintenanceAction(env, action, value) {
  await getMaintenance(env);
  const map = { refuel: ["fuel_trip_km=0,fuel_alert_at=0"], oil_engine: ["oil_engine_rem_km=2000,service_alert_at=0"], oil_gear: ["oil_gear_rem_km=4000,service_alert_at=0"], cvt_brake: ["cvt_brake_rem_km=8000,service_alert_at=0"] };
  if (action === "set_odometer") {
    const v = Number(value); if (!Number.isFinite(v) || v < 0 || v > 999999) return false;
    await env.DB.prepare("UPDATE vehicle_maintenance SET last_odometer_km=?,updated_at=? WHERE id=?").bind(v, Date.now(), VEH).run();
    // Kalibrasi spidometer fisik: odometer_offset_km = angka spidometer - total km hitungan server (Haversine). Total di kartu motor = hitungan server + offset, jadi persis sama dengan spidometer.
    const raw = await tripTotals(env, Date.now(), Number(env.TIMEZONE) || 7).catch(() => null);
    if (raw) await kvSet(env, "odo_offset_km", { km: Math.round((v - raw.totalKm) * 100) / 100, physicalKm: v, at: Date.now() }).catch(() => {});
    return true;
  }
  if (!map[action]) return false;
  await env.DB.prepare(`UPDATE vehicle_maintenance SET ${map[action][0]},updated_at=? WHERE id=?`).bind(Date.now(), VEH).run(); return true;
}

// =====================================================================================
// MODUL 2 — Smart Guard: auto-arming, towing, aki lemah (+ hemat polling)
// =====================================================================================
export async function guardTick(env, st) {
  if (!env.DB || !st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return;
  const now = Date.now(), g = (await kvGet(env, "smart_guard").catch(() => null)) || {};
  // Mesin hidup = engineRunning (engine.js: ACC atau tegangan charging >= 13.2 V, histeresis 60 dtk), BUKAN `acc` mentah.
  // Saat motor dipakai, titik parkir lama DIBUANG (dulu anchor tak pernah dibuang bila kabel ACC tak terbaca => alarm "bergeser ±19353 m").
  if (st.engineRunning === true) { if (g.offSince || g.armed || g.anchor || g.towCand) await kvSet(env, "smart_guard", { offSince: 0, armed: false, anchor: null, towAt: g.towAt || 0, lowAt: g.lowAt || 0 }); return; }
  const n = { ...g }; if (!n.offSince) n.offSince = now;
  // Anchor yang lebih tua dari saat mesin terakhir menyala = anchor basi (motor sudah dipakai sejak itu): buang, parkir ulang di posisi sekarang.
  if (n.anchor && Number(st.engineSince) > (Number(n.anchor.at) || 0)) { n.armed = false; n.anchor = null; n.towCand = null; n.offSince = now; }
  const night = wibHour(now) >= NIGHT_FROM || wibHour(now) < NIGHT_TO;
  // 1) auto-arming: malam 22:00-05:00 WIB, atau 3 menit setelah mesin mati; titik parkir = anchor BARU (posisi valid terbaru), geofence 50 m
  if (!n.armed && (night || now - n.offSince >= PARK_AFTER_MS)) {
    n.armed = true; n.anchor = { lat: st.lat, lng: st.lng, at: now }; n.towCand = null;
    await kvSet(env, "iop_parking", { on: true, auto: true, at: now, by: "smart_guard", lat: st.lat, lng: st.lng });                       // sinkron dengan Mode Parkir yang sudah ada
    await telegram(env, `🛡️ Smart Guard aktif (${night ? "mode malam" : "3 menit setelah mesin mati"}) • geofence ${GUARD_RADIUS_M} m`);
  }
  // 2) towing / angkut paksa: mesin mati tetapi bergeser > 50 m dari anchor.
  //    Syarat kirim: (a) sampel valid (satelit >= 5), (b) bukan lompatan tunggal (> 1000 m dalam < 30 dtk ditolak), (c) DUA titik valid berurutan
  //    berjarak >= 35 dtk yang konsisten (<= 300 m satu sama lain), (d) tidak ada HP keluarga tepercaya mendampingi (<= 120 m).
  if (n.armed && n.anchor) {
    const gpsMs = Number(st.gpsMs) || Number(st.serverMs) || now, lp = n.lastPos;
    const satOk = st.satellites === null || st.satellites === undefined || Number(st.satellites) >= MIN_SAT;
    const jump = !!(lp && haversineM(lp, st) > TOW_JUMP_M && Math.abs(gpsMs - (Number(lp.gpsMs) || 0)) < TOW_JUMP_S * 1000);
    if (satOk && !jump) {
      const d = haversineM(n.anchor, st);
      if (d > TOW_M) {
        const tc = await trustedNear(env, st.lat, st.lng, now);
        if (tc.ok) { n.anchor = { lat: st.lat, lng: st.lng, at: now, follow: tc.who }; n.towCand = null; }        // dibawa bareng HP keluarga = aman; titik parkir ikut pindah
        else {
          const c = n.towCand;
          if (!c || now - c.at > TOW_CAND_MAX_MS) n.towCand = { at: now, gpsMs, lat: st.lat, lng: st.lng };
          else if (gpsMs !== c.gpsMs && now - c.at >= TOW_CONFIRM_GAP_MS && haversineM(c, st) <= TOW_CONSISTENT_M && now - (n.towAt || 0) > 10 * 60000) {
            n.towAt = now; n.towCand = null;
            await kvSet(env, "smart_guard", { ...n, lastPos: { lat: st.lat, lng: st.lng, gpsMs } });                // simpan dulu: tick paralel tidak mengirim ganda
            await alertAll(env, { sos: true, category: "SOS_SIREN", tag: "towing", alarmId: "TOW-" + now, title: "🚨 MOTOR DIANGKUT PAKSA?", body: `Mesin mati tetapi motor bergeser ±${Math.round(d)} m dari titik parkir. Segera cek!`, lat: st.lat, lng: st.lng });
            await telegramLive(env, st.lat, st.lng);
            n.lastPos = { lat: st.lat, lng: st.lng, gpsMs };
          }
        }
      } else n.towCand = null;
      if (!n.lastPos || n.lastPos.gpsMs !== gpsMs) n.lastPos = { lat: st.lat, lng: st.lng, gpsMs };
    }
  }
  // 3) aki eksternal lemah saat mesin mati: peringatan + hemat polling (iopTick membaca kv smart_polling)
  const v = st.voltageV, low = Number(env.BATTERY_LOW_V) || 11.8;
  if (v !== null && v !== undefined && v > 0 && v < low) {
    n.powerSave = true;
    if (now - (n.lowAt || 0) > 6 * 3600000) { n.lowAt = now; await telegram(env, `🪫 Aki motor lemah ${v.toFixed(1)} V (< ${low} V) saat mesin mati. Frekuensi polling GPS dikurangi untuk menghemat aki.`); }
  } else if (v !== null && v !== undefined && v >= low + 0.4) n.powerSave = false;
  await kvSet(env, "smart_guard", n);
}
/** true = lewati tick ini (hemat aki): saat powerSave hanya jalan tiap 5 menit. Dipakai entry.js. */
export async function pollingThrottled(env) {
  const g = await kvGet(env, "smart_guard").catch(() => null);
  return !!(g && g.powerSave && new Date().getUTCMinutes() % 5 !== 0);
}

// =====================================================================================
// MODUL 3 — briefing pagi 06:30 WIB + Smart Watchdog (HP bergerak > 35 km/jam, motor ACC OFF)
// =====================================================================================
const SPOTS = [
  { key: "depok", name: "Depok/Beji", lat: -6.3730, lng: 106.8240 },
  { key: "cawang", name: "Stasiun LRT Cawang", lat: -6.2458, lng: 106.8712 },
  { key: "pramuka", name: "Green Pramuka Square", lat: -6.1912, lng: 106.8705 },
];
// Koridor transit Smart Watchdog (bounding box lat/lon). HP anggota di dalam koridor + > 35 km/jam + motor ACC OFF => mode watchdog.
const TRANSIT_CORRIDORS = [
  { key: "krl", name: "KRL Bogor–Jakarta Kota", latMin: -6.6000, latMax: -6.1300, lngMin: 106.7850, lngMax: 106.8700 },
  { key: "lrt", name: "LRT Jabodebek (Cawang–Dukuh Atas–Setiabudi)", latMin: -6.2465, latMax: -6.2000, lngMin: 106.8210, lngMax: 106.8720 },
];
const WATCHDOG_KMH = 35;
export const corridorOf = (lat, lng) => TRANSIT_CORRIDORS.find((c) => lat >= c.latMin && lat <= c.latMax && lng >= c.lngMin && lng <= c.lngMax) || null;
// Cuaca BMKG lengkap per titik (suhu, kondisi, kelembapan, angin, peringatan hujan, adm4). Gagal => { error } supaya UI bisa menampilkan alasan, bukan "n/a" kosong.
async function weatherFor(env, s) {
  try {
    const w = await weatherAt(env, null, s.lat, s.lng, s.adm4 || null), rw = rainWarning(w, Date.now()), c = w.current || {};
    return { desc: cleanText(c.desc, 40), temp: c.temp, humidity: c.humidity, windKmh: c.windKmh, windDir: cleanText(c.windDir, 6), rainMm: c.rainMm, next: (w.next || []).slice(0, 4).map((x) => x.rainMm || 0),
      rainSoon: rw.rainSoon, rainAt: rw.rainAt, adm4: w.adm4, place: cleanText(w.resolvedName || [w.place && w.place.desa, w.place && w.place.kecamatan].filter(Boolean).join(", "), 80), fallback: w.fallback || null, localTime: c.local || null };
  } catch (e) { return { error: cleanText(e && e.message || "cuaca tidak tersedia", 90), code: (e && e.code) || "upstream" }; }
}
async function trafficFor(env, s) {
  if (!env.TOMTOM_API_KEY) return null;
  try {
    const r = await fetch(`https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?key=${encodeURIComponent(env.TOMTOM_API_KEY)}&point=${s.lat.toFixed(4)},${s.lng.toFixed(4)}&unit=KMPH`, { headers: { accept: "application/json" } });
    if (!r.ok) return null; const f = (await r.json()).flowSegmentData; if (!f) return null;
    const ratio = Number(f.currentSpeed) / Math.max(1, Number(f.freeFlowSpeed));
    return { level: ratio >= 0.8 ? "lancar" : ratio >= 0.5 ? "padat" : "macet", speed: Math.round(Number(f.currentSpeed)) };
  } catch (e) { return null; }
}
// Rute briefing: titik Dari (asal), transit opsional, Ke (tujuan). Bawaan Depok/Beji -> LRT Cawang -> Green Pramuka; bisa diganti lewat POST /api/briefing (kv "briefing_route").
export const DEFAULT_ROUTE = { custom: false, from: SPOTS[0], via: [SPOTS[1]], to: SPOTS[2] };
const cleanPoint = (p, def) => {
  if (!p || typeof p !== "object") return null;
  const lat = Number(p.lat), lng = Number(p.lng !== undefined ? p.lng : p.lon);
  if (!validLat(lat) || !validLng(lng) || (!lat && !lng)) return null;
  const adm4 = /^\d{2}\.\d{2}\.\d{2}\.\d{4}$/.test(String(p.adm4 || "")) ? String(p.adm4) : "";
  return { key: cleanText(p.key, 20) || def, name: cleanText(p.name, 60) || "Titik " + def, lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6, adm4 };
};
export function normalizeRoute(b) {
  const from = cleanPoint(b && b.from, "asal"), to = cleanPoint(b && b.to, "tujuan");
  if (!from || !to) return null;
  const via = (Array.isArray(b.via) ? b.via : []).slice(0, 3).map((v, i) => cleanPoint(v, "transit" + (i + 1))).filter(Boolean);
  return { custom: true, from, via, to };
}
export const routeKey = (r) => [r.from, ...(r.via || []), r.to].map((p) => p.lat.toFixed(4) + "," + p.lng.toFixed(4) + (p.adm4 || "")).join("|");
export async function getRoute(env) { const r = await kvGet(env, "briefing_route").catch(() => null); return r && r.from && r.to ? r : DEFAULT_ROUTE; }
export async function saveRoute(env, route) {      // route null = kembali ke bawaan
  await kvSet(env, "briefing_route", route || { custom: false, reset: true, at: Date.now() });
  await kvSet(env, "briefing_pagi_live", { at: 0 }).catch(() => {});
  await kvSet(env, "briefing_pagi", { at: 0, date: "" }).catch(() => {});
}
const ROLE_LABEL = { from: "Asal", via: "Transit", to: "Tujuan" };
export async function buildBriefing(env, route) {
  const rt = route && route.from && route.to && !route.reset ? route : DEFAULT_ROUTE;
  const pts = [{ role: "from", ...rt.from }, ...(rt.via || []).map((v) => ({ role: "via", ...v })), { role: "to", ...rt.to }];
  const rows = await Promise.all(pts.map(async (s) => ({ s, w: await weatherFor(env, s), t: await trafficFor(env, s) })));
  const okW = (w) => w && !w.error;
  const lines = rows.map(({ s, w, t }) => `${ROLE_LABEL[s.role]} • ${s.name}: ${okW(w) ? `${w.desc}, ${w.temp ?? "?"}°C${w.rainSoon ? " (hujan ± 6 jam ke depan)" : ""}` : "cuaca n/a"} • lalu lintas ${t ? `${t.level} (${t.speed} km/jam)` : "n/a"}`);
  const rain = rows.some((r) => okW(r.w) && (r.w.rainSoon || r.w.rainMm > 0.5)), jam = rows.some((r) => r.t && r.t.level === "macet");
  const tip = rain && jam ? "Bawa jas hujan, berangkat lebih awal." : rain ? "Bawa jas hujan." : jam ? "Jalur padat, pertimbangkan KRL/LRT." : "Kondisi aman untuk berangkat.";
  return { at: Date.now(), date: wibDate(Date.now()), rkey: routeKey(rt), custom: !!rt.custom, route: { from: rt.from, via: rt.via || [], to: rt.to }, lines, tip,
    points: rows.map(({ s, w, t }) => ({ role: s.role, key: s.key, name: s.name, lat: s.lat, lng: s.lng, weather: okW(w) ? w : null, weatherError: okW(w) ? null : w && w.error || "n/a", traffic: t })),
    spots: rows.map(({ s, w, t }) => ({ key: s.key, name: s.name, weather: okW(w) ? w : null, traffic: t })) };
}
export async function briefingTick(env) {
  if (!env.DB) return;
  const now = Date.now();
  if (wibHour(now) !== 6 || wibMinute(now) < 30 || wibMinute(now) > 34) return;                 // jendela 06:30-06:34 WIB (cron tiap menit)
  const last = await kvGet(env, "briefing_pagi").catch(() => null);
  if (last && last.date === wibDate(now)) return;                                                // sekali per hari
  const b = await buildBriefing(env, await getRoute(env)); await kvSet(env, "briefing_pagi", b);
  await telegram(env, `☀️ Briefing pagi ${b.date}\n${b.lines.join("\n")}\n${b.tip}`);
}
// Smart Watchdog: HP anggota > 35 km/jam, motor ACC OFF & parkir => kemungkinan HP di KRL/LRT, motor ditinggal; sensitivitas dinaikkan + ingatkan.
// v-akurasi: bounding box hanyalah pra-filter kasar. Peringatan baru lolos bila ketiga filter terpenuhi:
//   F1 titik awal akselerasi (titik "berhenti" terakhir sebelum bergerak) <= 150 m dari stasiun KRL/LRT;
//   F2 posisi HP <= 75 m dari segmen rel (sekali melenceng > 75 m saat bergerak, perjalanan itu dibatalkan: ojol/mobil/tol Jagorawi/Margonda);
//   F3 cooldown >= 30 menit per anggota + sekali per sesi perjalanan (anti-spam).
// Batas hanya bisa DIPERKETAT lewat env (WATCHDOG_STATION_M, WATCHDOG_RAIL_M, WATCHDOG_COOLDOWN_MIN); tidak bisa dilonggarkan melewati spesifikasi.
const clampNum = (v, d, lo, hi) => { const n = Number(v); return Math.max(lo, Math.min(hi, Number.isFinite(n) && n > 0 ? n : d)); };
export function watchdogCfg(env) {
  env = env || {};
  return { minKmh: WATCHDOG_KMH, slowKmh: 10, stationM: clampNum(env.WATCHDOG_STATION_M, 150, 30, 150), railM: clampNum(env.WATCHDOG_RAIL_M, 75, 20, 75),
    cooldownMs: clampNum(env.WATCHDOG_COOLDOWN_MIN, 30, 30, 720) * 60000, originMaxAgeMs: 10 * 60000, accMaxM: 50 };
}
/** Murni (tanpa I/O): satu sampel lokasi anggota -> state sesi baru + apakah sampel ini memenuhi F1+F2. prev = { slow, trip, notifyAt } dari KV. */
export function watchdogEvaluate(prev, r, cfg) {
  const s = { slow: (prev && prev.slow) || null, trip: (prev && prev.trip) || null, notifyAt: (prev && prev.notifyAt) || 0, seen: Number(r.last_seen_at) || 0 };
  const out = { s, qualifies: false, why: "" }, lat = Number(r.lat), lng = Number(r.lng), kmh = Number(r.speed_kmh) || 0, acc = Number(r.accuracy);
  if (!validLat(lat) || !validLng(lng)) { out.why = "bad_coord"; return out; }
  if (Number.isFinite(acc) && acc > cfg.accMaxM) { out.why = "low_accuracy"; return out; }   // fix kasar: bukan bukti masuk maupun keluar jalur
  if (kmh < cfg.slowKmh) {                                                                  // berhenti / jalan kaki: catat titik awal calon perjalanan, akhiri sesi sebelumnya
    const st = nearestStation(lat, lng, cfg.stationM);
    s.slow = { lat, lng, at: s.seen, station: st ? st.name : null }; s.trip = null; out.why = "slow"; return out;
  }
  if (!s.trip) {                                                                            // transisi berhenti -> bergerak = awal sesi perjalanan
    const ok = !!(s.slow && s.slow.station && s.seen - s.slow.at <= cfg.originMaxAgeMs);
    s.trip = { origin: ok ? s.slow.station : null, at: s.slow ? s.slow.at : s.seen, vetoed: !ok, notified: false };
    if (!ok) out.why = "origin_not_station";
  }
  const snap = railSnap(lat, lng);
  if (!snap || snap.dM > cfg.railM) { s.trip.vetoed = true; out.why = "off_track"; return out; }   // Filter 2
  out.snap = snap;
  if (s.trip.vetoed) { out.why = out.why || "vetoed"; return out; }
  if (kmh > cfg.minKmh && corridorOf(lat, lng)) out.qualifies = true; else out.why = "below_speed";
  return out;
}
export async function watchdogTick(env, st) {
  if (!env.DB || !st || st.engineRunning === true) return;           // mesin motor hidup (engine.js) = motor dipakai; bukan ACC mentah
  const now = Date.now(), cfg = watchdogCfg(env);
  const rows = ((await env.DB.prepare("SELECT fid,uid,name,lat,lng,accuracy,speed_kmh,last_seen_at FROM family_locations WHERE sharing=1 AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at > ?").bind(now - 120000).all().catch(() => ({ results: [] }))).results) || [];
  const trk = (await kvGet(env, "smart_watch_trk").catch(() => null)) || {};
  for (const k of Object.keys(trk)) if (now - (trk[k].seen || 0) > 3600000) delete trk[k];     // buang anggota yang sudah lama tidak melapor
  let far = null, farKey = null;
  for (const r of rows) {
    const key = r.fid + ":" + r.uid, e = watchdogEvaluate(trk[key], r, cfg);
    trk[key] = e.s;
    if (!far && e.qualifies && validLat(st.lat) && haversineM({ lat: r.lat, lng: r.lng }, st) > 500) { far = r; farKey = key; }
  }
  const cor = far ? corridorOf(Number(far.lat), Number(far.lng)) : null;
  const g = (await kvGet(env, "smart_watch").catch(() => null)) || {};
  let notify = false;
  if (far) {                                                                                  // Filter 3: cooldown per anggota + sekali per sesi perjalanan
    const s = trk[farKey];
    if (!s.trip.notified && now - (s.notifyAt || 0) >= cfg.cooldownMs) { s.notifyAt = now; s.trip.notified = true; notify = true; }
  }
  await kvSet(env, "smart_watch_trk", trk).catch(() => {});                                   // dicatat SEBELUM kirim: dua tick berhimpitan tidak mengirim ganda
  if (!far) { if (g.on) await kvSet(env, "smart_watch", { on: false, at: now }); return; }
  if (!g.on) await kvSet(env, "smart_watch", { on: true, at: now });
  if (notify) {
    const s = trk[farKey], sn = railSnap(Number(far.lat), Number(far.lng));
    await telegram(env, `👁️ Smart Watchdog aktif: ${cleanText(far.name, 20) || "HP"} bergerak ${Math.round(far.speed_kmh)} km/jam di koridor ${cor ? cor.name : "KRL/LRT"} (berangkat dari Stasiun ${cleanText(s.trip.origin, 30)}, ±${Math.round(sn ? sn.dM : 0)} m dari rel), motor ACC OFF di parkiran. Geofence 50 m diawasi ketat.`);
  }
  const guard = (await kvGet(env, "smart_guard").catch(() => null)) || {};
  if (!guard.armed && validLat(st.lat)) await kvSet(env, "smart_guard", { ...guard, offSince: guard.offSince || now, armed: true, anchor: { lat: st.lat, lng: st.lng, at: now } });
}

/** Satu pintu untuk cron (entry.js). Semua dibungkus agar satu modul gagal tidak menjatuhkan yang lain. */
export async function smartTick(env, st) {
  const run = (n, p) => p.catch((e) => console.error("smart", n, e && e.message));
  st = await withEngine(env, st).catch(() => st);                 // cache lama (sebelum deploy) belum membawa engineRunning
  await Promise.all([run("theft", theftGuardTick(env, st)), run("maint", maintenanceTick(env, st)), run("guard", guardTick(env, st)), run("watch", watchdogTick(env, st)), run("brief", briefingTick(env))]);
  // Kunci Parkir Pintar (parkingLockTick) kini dijalankan iopTick (iopgps.js) tepat setelah posisi segar ditarik dari IOPGPS (v4.2.5).
}
