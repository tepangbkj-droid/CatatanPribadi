// =====================================================================================
// track.js — riwayat tracking harian, ringkasan perjalanan, jarak tempuh nyata, dan log titik GPS (D1: device_track_logs).
//  * Tidak mengimpor iopgps.js (hindari impor melingkar): pemanggilan portal IOPGPS dilakukan di iopgps.js, di sini hanya
//    logika murni (rentang waktu WIB, normalisasi titik, ringkasan) + akses D1.
//  * Titik riwayat = gabungan portal IOPGPS (/rest/loadage/device/track/history) + tabel D1 device_track_logs + tabel lama positions.
// =====================================================================================
import { validLat, validLng, isNum } from "./security.js";

const HOUR = 3600000, DAY = 86400000;
const STOP_MIN_SEC = 180;          // berhenti > 3 menit = titik berhenti
const MOVE_KMH = 5;                // di bawah ini dianggap diam
const GAP_SEC = 900;               // jeda > 15 menit antar titik = tidak ada data (bukan parkir)
const JITTER_M = 25;               // lompatan < 25 m saat pelan = geseran sinyal, tidak dihitung jarak
const MAX_KMH = 140;               // kecepatan implikasi > 140 km/jam = titik teleportasi, dibuang (Gear 125 tidak mungkin secepat itu)
const MIN_SAT = 5;                 // titik dengan satelit < 5 tidak dipercaya (bila jumlah satelit diketahui)
const MIN_STEP_M = 15;             // langkah minimum dari titik jangkar
const CRAWL_KMH = 3;               // < 3 km/jam = praktis diam: hanya perpindahan nyata (>= STILL_JUMP_M dari titik jangkar) yang dihitung
const STALE_S = 120;               // jeda > 120 dtk: paket basi, jarak segmen tidak diakumulasi
const MOVE_STEP_M = MIN_STEP_M;    // >= 3 km/jam: perpindahan >= 15 m dari titik jangkar dihitung (merayap di kemacetan 3-15 km/jam tetap terakumulasi)
const STILL_JUMP_M = 25;           // saat diam, drift/pantulan < 25 m diabaikan
const MAX_REPORT_KMH = 140;        // kecepatan terlapor > 140 km/jam = titik rusak
const JUMP_DT_S = 5, JUMP_M = 500; // > 500 m dalam < 5 detik = GPS jump

let ready = null;
export async function ensureTrackTables(env) {
  if (!env.DB) return;
  if (!ready) ready = (async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS device_track_logs (t INTEGER PRIMARY KEY, lat REAL NOT NULL, lng REAL NOT NULL, speed REAL NOT NULL DEFAULT 0, heading REAL, acc INTEGER NOT NULL DEFAULT 0, satellites INTEGER, gsm INTEGER, created_at INTEGER NOT NULL)").run();
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// ---------- rentang waktu (zona WIB / TIMEZONE) ----------
export function dayStartMs(ms, tz) { return Math.floor((ms + tz * HOUR) / DAY) * DAY - tz * HOUR; }
const dateStr = (ms, tz) => new Date(ms + tz * HOUR).toISOString().slice(0, 10);

// params: URLSearchParams. range = today | yesterday | 1h | 6h | 24h | 3d ; date = YYYY-MM-DD ; atau from/to (ms) seperti API lama.
export function rangeFromParams(params, now, tz) {
  tz = Number.isFinite(tz) ? tz : 7;
  const date = params.get("date"), range = params.get("range");
  if (date) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) return null;
    const start = Date.UTC(+m[1], +m[2] - 1, +m[3]) - tz * HOUR;
    if (!Number.isFinite(start) || dateStr(start, tz) !== date || start > now) return null;
    return { from: start, to: Math.min(now, start + DAY), label: date, kind: "date" };
  }
  const ds = dayStartMs(now, tz);
  switch (range) {
    case "today": return { from: ds, to: now, label: "Hari ini", kind: "today" };
    case "yesterday": return { from: ds - DAY, to: ds, label: "Kemarin", kind: "yesterday" };
    case "1h": return { from: now - HOUR, to: now, label: "1 jam", kind: "rel" };
    case "6h": return { from: now - 6 * HOUR, to: now, label: "6 jam", kind: "rel" };
    case "24h": return { from: now - 24 * HOUR, to: now, label: "24 jam", kind: "rel" };
    case "3d": return { from: now - 3 * DAY, to: now, label: "3 hari", kind: "rel" };
    default: break;
  }
  const from = Number(params.get("from")), to = Number(params.get("to"));
  if (isNum(from) && isNum(to) && to > from && to - from <= 31 * DAY && to <= now + DAY) return { from, to, label: "Kustom", kind: "custom" };
  return null;
}

// ---------- normalisasi & ringkasan ----------
export function distM(a, b) {
  const R = 6371000, r = (x) => (x * Math.PI) / 180, dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; return null; };
function toMsLoose(v) {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); return n < 1e11 ? Math.round(n * 1000) : Math.round(n); }
  const s = String(v).trim();
  const t = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? Date.parse(s.replace(" ", "T")) : Date.parse(s.replace(" ", "T") + "+07:00");
  return Number.isFinite(t) ? t : 0;
}
// Respons riwayat portal: daftar baris dengan nama field bervariasi / format kunci angka (9=lat 10=lng 4=speed 7=waktu GPS).
export function parsePortalTrack(json) {
  const d = json && json.data;
  const rows = Array.isArray(d) ? d : (d && (d.list || d.records || d.rows || d.data || d.points)) || (Array.isArray(json) ? json : []);
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const lat = parseFloat(pick(r, ["lat", "latitude", "gpsLat", "9"])), lng = parseFloat(pick(r, ["lng", "lon", "longitude", "gpsLng", "10"]));
    const t = toMsLoose(pick(r, ["gpsTime", "positionTime", "locTime", "time", "date", "7"]));
    if (!validLat(lat) || !validLng(lng) || (!lat && !lng) || !t) continue;
    out.push({ t, lat, lng, speedKmh: Math.max(0, Math.min(400, Number(pick(r, ["speed", "gpsSpeed", "velocity", "4"])) || 0)) });
  }
  return out;
}
export function mergePoints(...lists) {
  const m = new Map();
  for (const l of lists) for (const p of l || []) { const k = Math.round(p.t / 1000); if (!m.has(k)) m.set(k, p); }
  return [...m.values()].sort((a, b) => a.t - b.t);
}
function clean(points) {
  const out = [];
  for (const p of points) {
    if (!p || !validLat(p.lat) || !validLng(p.lng) || (!p.lat && !p.lng)) continue;
    if (p.sat !== undefined && p.sat !== null && Number(p.sat) < MIN_SAT) continue;      // fix lemah: abaikan
    if (Number(p.speedKmh) > MAX_REPORT_KMH) continue;                                    // kecepatan mustahil untuk Gear 125
    const prev = out[out.length - 1];
    if (prev) {
      const dt = (p.t - prev.t) / 1000;
      if (dt <= 0) continue;                                                  // paket basi / tidak berurutan (t <= t sebelumnya)
      const dd = distM(prev, p);
      if (dt < JUMP_DT_S && dd > JUMP_M) continue;                            // GPS jump
      if (dt < 3600 && dd / dt * 3.6 > MAX_KMH) continue;                     // teleportasi
    }
    out.push(p);
  }
  return out;
}
export function summarize(raw) {
  const pts = clean(raw);
  const s = { count: pts.length, distanceKm: 0, maxSpeedKmh: 0, movingSec: 0, parkedSec: 0, gapSec: 0, stops: [], start: null, finish: null };
  if (!pts.length) return { summary: s, points: pts };
  s.start = { t: pts[0].t, lat: pts[0].lat, lng: pts[0].lng }; s.finish = { t: pts[pts.length - 1].t, lat: pts[pts.length - 1].lat, lng: pts[pts.length - 1].lng };
  let meters = 0, run = null, anchor = pts[0];     // anchor = titik valid terakhir yang jaraknya sudah dihitung (jarak dihitung dari jangkar, bukan antar-sampel: langkah kecil tidak hilang)
  const closeRun = () => {
    if (run && run.last.t - run.first.t >= STOP_MIN_SEC * 1000) {
      const n = run.n || 1;
      s.stops.push({ fromT: run.first.t, toT: run.last.t, durSec: Math.round((run.last.t - run.first.t) / 1000), lat: +(run.sLat / n).toFixed(6), lng: +(run.sLng / n).toFixed(6) });
    }
    run = null;
  };
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], sp = Number(p.speedKmh) || 0;
    if (sp <= 200 && sp > s.maxSpeedKmh) s.maxSpeedKmh = Math.round(sp);
    const idle = sp < MOVE_KMH;
    if (idle) { if (!run) run = { first: p, last: p, n: 0, sLat: 0, sLng: 0 }; run.last = p; run.n++; run.sLat += p.lat; run.sLng += p.lng; } else closeRun();
    if (i === 0) continue;
    const q = pts[i - 1], dt = (p.t - q.t) / 1000;
    if (dt > GAP_SEC) { s.gapSec += Math.round(dt); closeRun(); anchor = p; if (idle) { run = { first: p, last: p, n: 1, sLat: p.lat, sLng: p.lng }; } continue; }
    const spMax = Math.max(sp, Number(q.speedKmh) || 0);
    if (spMax < MOVE_KMH) s.parkedSec += Math.round(dt); else s.movingSec += Math.round(dt);
    if (dt > STALE_S) { anchor = p; continue; }
    if (spMax < CRAWL_KMH) continue;                 // diam menurut tracker: pergeseran sejauh apa pun = drift
    const dA = distM(anchor, p);
    if (dA >= MOVE_STEP_M) { meters += dA; anchor = p; }
  }
  closeRun();
  s.distanceKm = Math.round(meters / 10) / 100;
  return { summary: s, points: pts };
}
export function downsample(pts, max) {
  const step = Math.max(1, Math.ceil(pts.length / max)), out = [];
  for (let i = 0; i < pts.length; i += step) out.push(pts[i]);
  if (pts.length && out[out.length - 1] !== pts[pts.length - 1]) out.push(pts[pts.length - 1]);
  return out;
}

// ---------- D1 ----------
export async function logTrackPoint(env, st) {
  if (!env.DB || !st || !st.online || !validLat(st.lat) || !validLng(st.lng) || (!st.lat && !st.lng)) return;
  try {
    await ensureTrackTables(env);
    const t = st.gpsMs || st.serverMs || Date.now();
    await env.DB.prepare("INSERT OR IGNORE INTO device_track_logs(t,lat,lng,speed,heading,acc,satellites,gsm,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .bind(t, st.lat, st.lng, Math.round(st.speed || 0), st.heading ?? null, st.acc ? 1 : 0, st.satellites ?? null, st.gsmSignal ?? null, Date.now()).run();
  } catch (e) { console.error("logTrackPoint", e && e.message); }
}
export async function dbPoints(env, from, to) {
  if (!env.DB) return [];
  await ensureTrackTables(env).catch(() => {});
  const a = await env.DB.prepare("SELECT t,lat,lng,speed,satellites AS sat FROM device_track_logs WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 20000").bind(from, to).all().catch(() => ({ results: [] }));
  const b = await env.DB.prepare("SELECT t,lat,lon AS lng,speed FROM positions WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 20000").bind(from, to).all().catch(() => ({ results: [] }));
  const fix = (r) => ({ t: r.t, lat: r.lat, lng: r.lng, speedKmh: Math.round(r.speed || 0), sat: r.sat === undefined ? undefined : r.sat });
  return mergePoints((a.results || []).map(fix), (b.results || []).map(fix));
}
export async function kmFromDb(env, from, to) { return summarize(await dbPoints(env, from, to)).summary.distanceKm; }
export async function pruneTrack(env, days) {
  if (!env.DB) return;
  await ensureTrackTables(env).catch(() => {});
  await env.DB.prepare("DELETE FROM device_track_logs WHERE t < ?").bind(Date.now() - (days || 180) * DAY).run().catch(() => {});
  await env.DB.prepare("DELETE FROM vehicle_trip_live WHERE updated_at < ?").bind(Date.now() - (days || 180) * DAY).run().catch(() => {});
}
export async function dailyKm(env, now, tz, days) {
  const ds = dayStartMs(now, tz), from = ds - (days - 1) * DAY;
  const pts = await dbPoints(env, from, now), out = [];
  for (let i = 0; i < days; i++) {
    const a = from + i * DAY, b = a + DAY;
    out.push({ date: dateStr(a, tz), km: summarize(pts.filter((p) => p.t >= a && p.t < b)).summary.distanceKm });
  }
  return out;
}


// =====================================================================================
// SESI PERJALANAN MOTOR (server) — terikat engineRunning (engine.js), BUKAN acc mentah dan BUKAN kecepatan HP.
//   mulai: engineRunning false -> true (termasuk dipanaskan di 0 km/jam); selesai: true -> false (setelah histeresis 60 dtk) atau stale_timeout.
//   id = "r" + engineSince (cap waktu telemetri) => INSERT OR IGNORE: buka-tutup app, polling ulang, dan dua isolate tidak menggandakan sesi.
//   Jarak = titik device_track_logs di dalam sesi, difilter (koordinat valid, satelit >= 5, langkah >= 15 m, kecepatan implikasi <= 140 km/jam).
//   Tidak membuang segmen hanya karena acc = 0: kecocokan sesi ditentukan engineRunning.
// =====================================================================================
let tripReady = null;
export async function ensureTripTable(env) {
  if (!env.DB) return;
  if (!tripReady) tripReady = (async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS vehicle_trips (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, ended_at INTEGER, start_lat REAL, start_lng REAL, end_lat REAL, end_lng REAL, dist_m REAL NOT NULL DEFAULT 0, max_kmh INTEGER NOT NULL DEFAULT 0, moving_sec INTEGER NOT NULL DEFAULT 0, route TEXT, end_reason TEXT, created_at INTEGER NOT NULL)").run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_vt_start ON vehicle_trips(started_at)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS vehicle_trip_live (trip_id TEXT PRIMARY KEY, avg_kmh REAL NOT NULL DEFAULT 0, last_gps_ms INTEGER NOT NULL DEFAULT 0, last_lat REAL, last_lng REAL, updated_at INTEGER NOT NULL DEFAULT 0)").run();   // migrasi 0015
  })().catch((e) => { tripReady = null; throw e; });
  return tripReady;
}
/** Murni: ringkasan jarak sesi dari daftar titik. */
export function rideDistance(points) {
  const { summary, points: pts } = summarize(points || []);
  const route = downsample(pts, 120).map((p) => [Math.round(p.lat * 1e5) / 1e5, Math.round(p.lng * 1e5) / 1e5]);
  return { distM: Math.round(summary.distanceKm * 1000), maxKmh: summary.maxSpeedKmh, movingSec: summary.movingSec, count: summary.count, route };
}
async function sessionPoints(env, from, to) {
  const a = await env.DB.prepare("SELECT t,lat,lng,speed,satellites AS sat FROM device_track_logs WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 20000").bind(from, to).all().catch(() => ({ results: [] }));
  return (a.results || []).map((r) => ({ t: r.t, lat: r.lat, lng: r.lng, speedKmh: Math.round(r.speed || 0), sat: r.sat }));
}
const TRIP_GRACE_MS = 4 * 60000;     // berhenti sebentar (lampu merah / minimarket) <= 4 menit = lanjutan trip yang sama, bukan trip baru
export async function rideStart(env, st, startedAt) {
  if (!env.DB || !(startedAt > 0)) return null;
  await ensureTripTable(env);
  const id = "r" + startedAt, now = Date.now();
  const prevT = await env.DB.prepare("SELECT id,started_at,ended_at FROM vehicle_trips WHERE ended_at IS NOT NULL AND ended_at >= ? AND ended_at <= ? AND (end_reason IS NULL OR end_reason IN ('engine_off','superseded_grace')) ORDER BY ended_at DESC LIMIT 1").bind(startedAt - TRIP_GRACE_MS, startedAt + 1000).first().catch(() => null);
  if (prevT && prevT.id !== id) {            // buka kembali trip sebelumnya (jarak dihitung ulang dari seluruh titik sesi saat ditutup lagi)
    const open = await env.DB.prepare("SELECT id FROM vehicle_trips WHERE ended_at IS NULL AND id<>? LIMIT 1").bind(prevT.id).first().catch(() => null);
    if (!open) { await env.DB.prepare("UPDATE vehicle_trips SET ended_at=NULL,end_reason=NULL,end_lat=NULL,end_lng=NULL WHERE id=?").bind(prevT.id).run(); liveMemo = null; return prevT.id; }
  }
  const open = await env.DB.prepare("SELECT id,started_at FROM vehicle_trips WHERE ended_at IS NULL AND id<>? ORDER BY started_at DESC LIMIT 3").bind(id).all().catch(() => ({ results: [] }));
  for (const o of open.results || []) await rideEnd(env, startedAt, "superseded", null, o.id);        // sesi lama yang menggantung ditutup dulu
  const ok = st && validLat(st.lat) && validLng(st.lng);
  await env.DB.prepare("INSERT OR IGNORE INTO vehicle_trips(id,started_at,start_lat,start_lng,created_at) VALUES(?,?,?,?,?)").bind(id, startedAt, ok ? st.lat : null, ok ? st.lng : null, now).run();
  return id;
}
export async function rideEnd(env, endedAt, reason, st, onlyId) {
  if (!env.DB) return null;
  await ensureTripTable(env);
  const row = onlyId ? await env.DB.prepare("SELECT id,started_at FROM vehicle_trips WHERE id=? AND ended_at IS NULL").bind(onlyId).first()
    : await env.DB.prepare("SELECT id,started_at FROM vehicle_trips WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1").first();
  if (!row) return null;
  const end = Math.max(row.started_at, endedAt || Date.now()), d = rideDistance(await sessionPoints(env, row.started_at, end));
  const last = d.route.length ? d.route[d.route.length - 1] : (st && validLat(st.lat) ? [st.lat, st.lng] : [null, null]);
  await env.DB.prepare("UPDATE vehicle_trips SET ended_at=?,end_lat=?,end_lng=?,dist_m=?,max_kmh=?,moving_sec=?,route=?,end_reason=? WHERE id=? AND ended_at IS NULL")
    .bind(end, last[0], last[1], d.distM, d.maxKmh, d.movingSec, JSON.stringify(d.route), String(reason || "engine_off").slice(0, 20), row.id).run();
  liveMemo = null;
  return row.id;
}
/** Dipanggil engineTick pemanggil (iopgps.refreshState / iopTick) saat ada transisi. tr = hasil engineTick. */
export async function rideTransition(env, st, tr) {
  if (!tr || !tr.transition) return null;
  if (tr.transition === "on") return rideStart(env, st, tr.fields && tr.fields.engineSince || tr.next.engineSince);
  return rideEnd(env, tr.endedAt, tr.next.reason === "stale_timeout" ? "stale_timeout" : "engine_off", st);
}
let liveMemo = null;
/** Sesi yang sedang berjalan + jarak langsung dari D1 (memo 20 dtk). */
export async function rideLive(env, now) {
  now = now || Date.now();
  if (!env.DB) return null;
  if (liveMemo && now - liveMemo.at < 20000) return liveMemo.v;
  await ensureTripTable(env);
  const row = await env.DB.prepare("SELECT id,started_at,start_lat,start_lng FROM vehicle_trips WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1").first().catch(() => null);
  let v = null;
  if (row) { const d = rideDistance(await sessionPoints(env, row.started_at, now)); v = { id: row.id, startedAt: row.started_at, distKm: Math.round(d.distM / 10) / 100, maxKmh: d.maxKmh, movingSec: d.movingSec, avgKmh: d.movingSec > 0 ? Math.round((d.distM / 1000) / (d.movingSec / 3600) * 10) / 10 : 0, durationSec: Math.round((now - row.started_at) / 1000), lastPoint: d.route.length ? d.route[d.route.length - 1] : null }; }
  liveMemo = { at: now, v };
  return v;
}
/** Simpan angka sesi berjalan ke D1 (dist_m, max_kmh, moving_sec di vehicle_trips + avg/last_gps/last_lat/lng di vehicle_trip_live) supaya
 *  tahan Worker tidur dan terlihat di riwayat walau sesi belum ditutup. Maks 1 tulis per 30 dtk (hemat kuota D1). Hanya saat mesin hidup. */
let tripWriteAt = 0;
export async function tripTick(env, st, force) {
  if (!env.DB || !st || st.engineRunning !== true) return null;
  const now = Date.now();
  if (!force && now - tripWriteAt < 30000) return null;
  tripWriteAt = now;
  liveMemo = null;
  const live = await rideLive(env, now).catch(() => null);
  if (!live) return null;
  const lp = live.lastPoint || [validLat(st.lat) ? st.lat : null, validLng(st.lng) ? st.lng : null];
  await env.DB.batch([
    env.DB.prepare("UPDATE vehicle_trips SET dist_m=?,max_kmh=?,moving_sec=? WHERE id=? AND ended_at IS NULL").bind(Math.round(live.distKm * 1000), live.maxKmh, live.movingSec, live.id),
    env.DB.prepare("INSERT INTO vehicle_trip_live(trip_id,avg_kmh,last_gps_ms,last_lat,last_lng,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(trip_id) DO UPDATE SET avg_kmh=excluded.avg_kmh,last_gps_ms=excluded.last_gps_ms,last_lat=excluded.last_lat,last_lng=excluded.last_lng,updated_at=excluded.updated_at")
      .bind(live.id, live.avgKmh, Number(st.gpsMs) || 0, lp[0], lp[1], now),
  ]).catch((e) => console.error("tripTick", e && e.message));
  return live;
}
export async function listTrips(env, limit) {
  if (!env.DB) return [];
  await ensureTripTable(env);
  const r = await env.DB.prepare("SELECT id,started_at,ended_at,start_lat,start_lng,end_lat,end_lng,dist_m,max_kmh,moving_sec,route,end_reason FROM vehicle_trips ORDER BY started_at DESC LIMIT ?").bind(Math.max(1, Math.min(100, Number(limit) || 30))).all().catch(() => ({ results: [] }));
  return (r.results || []).map((t) => { let route = []; try { route = JSON.parse(t.route || "[]"); } catch (e) { route = []; }
    return { id: t.id, startedAt: t.started_at, endedAt: t.ended_at, durationSec: t.ended_at ? Math.round((t.ended_at - t.started_at) / 1000) : null, distKm: Math.round((t.dist_m || 0) / 10) / 100,
      maxKmh: t.max_kmh, movingSec: t.moving_sec, start: t.start_lat == null ? null : { lat: t.start_lat, lng: t.start_lng }, end: t.end_lat == null ? null : { lat: t.end_lat, lng: t.end_lng }, route, endReason: t.end_reason, open: !t.ended_at }; });
}
/** Total km dari data server: hari ini (WIB) dan kumulatif (semua sesi tertutup + sesi berjalan). */
export async function tripTotals(env, now, tz) {
  const out = { todayKm: 0, totalKm: 0, trips: 0 };
  if (!env.DB) return out;
  await ensureTripTable(env);
  const ds = dayStartMs(now, tz);
  const a = await env.DB.prepare("SELECT COALESCE(SUM(dist_m),0) AS m, COUNT(*) AS n FROM vehicle_trips WHERE ended_at IS NOT NULL").first().catch(() => null);
  const b = await env.DB.prepare("SELECT COALESCE(SUM(dist_m),0) AS m FROM vehicle_trips WHERE ended_at IS NOT NULL AND started_at >= ?").bind(ds).first().catch(() => null);
  const live = await rideLive(env, now).catch(() => null), lk = live ? live.distKm : 0;
  out.totalKm = Math.round(((a ? a.m : 0) / 1000 + lk) * 100) / 100; out.todayKm = Math.round(((b ? b.m : 0) / 1000 + lk) * 100) / 100; out.trips = (a ? a.n : 0) + (live ? 1 : 0);
  return out;
}
