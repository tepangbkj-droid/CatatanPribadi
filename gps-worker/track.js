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
const MAX_KMH = 220;               // lompatan lebih cepat dari ini = titik teleportasi, dibuang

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
    const prev = out[out.length - 1];
    if (prev) {
      const dt = (p.t - prev.t) / 1000;
      if (dt <= 0) continue;
      if (dt < 3600 && distM(prev, p) / dt * 3.6 > MAX_KMH) continue;        // teleportasi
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
  let meters = 0, run = null;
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
    if (dt > GAP_SEC) { s.gapSec += Math.round(dt); closeRun(); if (idle) { run = { first: p, last: p, n: 1, sLat: p.lat, sLng: p.lng }; } continue; }
    const d = distM(q, p), slow = Math.max(sp, Number(q.speedKmh) || 0) < MOVE_KMH;
    if (slow) { s.parkedSec += Math.round(dt); if (d >= JITTER_M * 4) meters += d; }   // pelan tetapi benar-benar pindah (data jarang)
    else { s.movingSec += Math.round(dt); meters += d; }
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
  const a = await env.DB.prepare("SELECT t,lat,lng,speed FROM device_track_logs WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 20000").bind(from, to).all().catch(() => ({ results: [] }));
  const b = await env.DB.prepare("SELECT t,lat,lon AS lng,speed FROM positions WHERE t BETWEEN ? AND ? ORDER BY t LIMIT 20000").bind(from, to).all().catch(() => ({ results: [] }));
  const fix = (r) => ({ t: r.t, lat: r.lat, lng: r.lng, speedKmh: Math.round(r.speed || 0) });
  return mergePoints((a.results || []).map(fix), (b.results || []).map(fix));
}
export async function kmFromDb(env, from, to) { return summarize(await dbPoints(env, from, to)).summary.distanceKm; }
export async function pruneTrack(env, days) {
  if (!env.DB) return;
  await ensureTrackTables(env).catch(() => {});
  await env.DB.prepare("DELETE FROM device_track_logs WHERE t < ?").bind(Date.now() - (days || 180) * DAY).run().catch(() => {});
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
