// =====================================================================================
// engine.js — SATU sumber kebenaran "mesin hidup" (engineRunning) + pendamping HP tepercaya.
//
// Latar belakang: kabel ACC GS10G tidak selalu terbaca (kartu GS10G: "Aki 14.1 V" tetapi "Mesin (ACC) Mati"). Sebelumnya semua modul memakai
// `st.acc` mentah (smart.js guardTick/maintenanceTick/watchdogTick, parkinglock.js, iopgps.js autoParkTick) sehingga: odometer/BBM tidak naik,
// Mode Parkir/Kunci Parkir menyala saat motor dipakai, dan titik parkir lama tak pernah dibuang.
//
// Aturan (engineEval, murni & mudah diuji):
//   ON  : acc === true  ATAU  (tegangan >= 13.2 V pada telemetri segar, umur <= 90 dtk)
//   OFF : tetap ON sampai (acc !== true DAN tegangan < 12.8 V / tak terbaca) bertahan >= 60 dtk (histeresis; tahan idle & Stop&Start System).
//         Tegangan 12.8-13.2 V = pita tahan (tidak menyalakan, tidak mematikan).
//   Telemetri basi (> 180 dtk) / offline: TIDAK menebak. Status ON terakhir ditahan; bila tak ada telemetri valid > 15 menit, sesi ditutup
//         (alasan stale_timeout) agar tidak menggantung selamanya. Posisi HP tidak pernah dipakai untuk menebak mesin.
//   Nilai ACC asli tidak dipalsukan: `acc` tetap apa adanya; UI memakai engineLabel (mis. "ACC Mati · Charging 14.1 V").
// State persisten (D1 kv "iop_engine"): { running, engineSince, engineOffCandidateSince, lastValidTelemetryTs, reason }.
// engineSince = cap waktu TELEMETRI saat ON (bukan jam server) => sessionId deterministik, idempoten walau dua isolate mendeteksi bersamaan.
// =====================================================================================
import { validLat, validLng, haversineM } from "./security.js";
import { kvGet, kvSet } from "./index.js";

export const ENGINE_ON_V = 13.2, ENGINE_OFF_V = 12.8, ON_MAX_AGE_S = 90, VALID_MAX_AGE_S = 180, OFF_HOLD_MS = 60000, STALE_CLOSE_MS = 15 * 60000;
const KEY = "iop_engine";

/** Murni. prev = state tersimpan; st = status GS10G (online, acc, voltageV, ageSec, lastSeenMs). */
export function engineEval(prev, st, now) {
  const p = prev || {};
  let running = p.running === true, since = Number(p.engineSince) || 0, offC = Number(p.engineOffCandidateSince) || 0, lastValid = Number(p.lastValidTelemetryTs) || 0;
  const age = st && Number.isFinite(st.ageSec) ? st.ageSec : Infinity;
  const valid = !!(st && st.online === true && age <= VALID_MAX_AGE_S);
  const volt = st && Number.isFinite(st.voltageV) ? st.voltageV : null;
  let transition = null, endedAt = 0, reason;
  if (st && st.relayCut === true) {                 // relay BBM terputus: mesin pasti mati, tutup sesi (juga saat offline)
    if (valid) lastValid = Number(st.lastSeenMs) || now;
    if (running) { running = false; endedAt = lastValid || now; transition = "off"; }
    offC = 0; reason = "relay_cut";
  } else if (valid) {
    lastValid = Number(st.lastSeenMs) || now;
    const accOn = st.acc === true, charging = volt !== null && volt >= ENGINE_ON_V && age <= ON_MAX_AGE_S;
    if (accOn || charging) {
      if (!running) { running = true; since = lastValid; transition = "on"; }
      offC = 0; reason = accOn ? "acc" : "charging";
    } else if (running) {
      if (volt === null || volt < ENGINE_OFF_V) {
        if (!offC) offC = now;
        if (now - offC >= OFF_HOLD_MS) { running = false; endedAt = offC; transition = "off"; offC = 0; reason = "off"; }
        else reason = "off_pending";
      } else { offC = 0; reason = "hold"; }
    } else { reason = "off"; offC = 0; }
  } else if (running && lastValid && now - lastValid > STALE_CLOSE_MS) {
    running = false; endedAt = lastValid; transition = "off"; offC = 0; reason = "stale_timeout";
  } else reason = running ? "stale_hold" : "stale";      // tidak menebak: status terakhir ditahan
  return { next: { running, engineSince: running ? since : (p.engineSince || 0), engineOffCandidateSince: offC, lastValidTelemetryTs: lastValid, reason, at: now }, transition, endedAt, valid };
}

/** Teks jujur untuk UI: ACC asli + dugaan mesin dari tegangan. Tidak memalsukan acc. */
export function engineLabel(st, eng) {
  const v = st && Number.isFinite(st.voltageV) ? st.voltageV.toFixed(1) + " V" : null;
  if (!st || st.online !== true) return "Data tracker lama";
  if (st.acc === true) return "ACC Hidup" + (v ? " · " + v : "");
  if (eng && eng.running) return "ACC Mati · " + (Number(st.voltageV) >= ENGINE_ON_V ? "Charging " + v : "Mesin hidup" + (v ? " · " + v : ""));
  return "ACC Mati" + (v ? " · Aki " + v : "");
}
export function engineFields(st, next) {
  return { engineRunning: next.running === true, engineReason: next.reason, engineSince: next.engineSince || 0, engineOffCandidateSince: next.engineOffCandidateSince || 0,
    lastValidTelemetryTs: next.lastValidTelemetryTs || 0, engineLabel: engineLabel(st, { running: next.running }) };
}

/** Dipanggil tiap status segar masuk (refreshState) dan tiap cron. Menulis kv HANYA saat ada perubahan berarti. Mengembalikan { fields, transition, endedAt, next }. */
export async function engineTick(env, st, now) {
  now = now || Date.now();
  const prev = env.DB ? await kvGet(env, KEY).catch(() => null) : null;
  const r = engineEval(prev, st, now), n = r.next;
  const changed = !prev || prev.running !== n.running || prev.engineOffCandidateSince !== n.engineOffCandidateSince || prev.reason !== n.reason || n.lastValidTelemetryTs - (Number(prev.lastValidTelemetryTs) || 0) > 30000;
  if (env.DB && changed) await kvSet(env, KEY, n).catch((e) => console.error("engineTick kvSet", e && e.message));
  return { ...r, fields: engineFields(st, n) };
}
/** Baca saja (tanpa tulis): dipakai tampilan/API agar data yang menua ikut terlihat basi. */
export async function engineView(env, st, now) {
  now = now || Date.now();
  const prev = env.DB ? await kvGet(env, KEY).catch(() => null) : null;
  return engineFields(st, engineEval(prev, st, now).next);
}
/** Pastikan st membawa field engine (cache lama sebelum deploy tidak punya). */
export async function withEngine(env, st) {
  if (!st || typeof st.engineRunning === "boolean") return st;
  return { ...st, ...(await engineView(env, st)) };
}

// ---------- pendamping HP tepercaya ----------
// accompaniedByTrustedPhone = true hanya bila HP anggota allowlist (TRUSTED_PHONE_NAMES, bawaan Tebby Iliansyah, Shintya Choerunisa)
// melapor <= 120 dtk lalu, akurasi <= 60 m, dan jaraknya ke GS10G <= 120 m. Membaca D1 family_locations (sharing=1).
const DEFAULT_TRUSTED = "Tebby Iliansyah,Shintya Choerunisa";
export const trustedNames = (env) => String((env && env.TRUSTED_PHONE_NAMES) || DEFAULT_TRUSTED).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
export function isTrustedName(name, list) {
  const n = String(name || "").trim().toLowerCase(); if (!n) return false;
  return list.some((a) => n === a || n.includes(a) || (n.length >= 4 && a.includes(n)));
}
/** Murni: rows = baris family_locations. Mengembalikan { ok, who, distM } atau { ok:false, why }. */
export function trustedFromRows(rows, lat, lng, now, list) {
  let best = null;
  for (const r of rows || []) {
    if (!isTrustedName(r.name, list)) continue;
    if (!(now - (Number(r.last_seen_at) || 0) <= 120000)) continue;
    if (!(Number(r.accuracy) > 0 && Number(r.accuracy) <= 60)) continue;               // akurasi tak diketahui = tidak dipercaya
    if (!validLat(Number(r.lat)) || !validLng(Number(r.lng))) continue;
    const d = haversineM({ lat: Number(r.lat), lng: Number(r.lng) }, { lat, lng });
    if (d <= 120 && (!best || d < best.distM)) best = { ok: true, who: String(r.name || "").slice(0, 30), distM: Math.round(d) };
  }
  return best || { ok: false, why: "no_trusted_phone_near" };
}
const tcMem = { at: 0, rows: null };
export async function trustedNear(env, lat, lng, now) {
  now = now || Date.now();
  if (!env.DB || !validLat(lat) || !validLng(lng)) return { ok: false, why: "no_position" };
  if (!tcMem.rows || now - tcMem.at > 15000) {
    try { tcMem.rows = ((await env.DB.prepare("SELECT name,lat,lng,accuracy,last_seen_at FROM family_locations WHERE sharing=1 AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at > ?").bind(now - 120000).all()).results) || []; }
    catch (e) { tcMem.rows = []; }
    tcMem.at = now;
  }
  return trustedFromRows(tcMem.rows, lat, lng, now, trustedNames(env));
}
