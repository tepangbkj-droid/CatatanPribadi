// Penjaga "motor dibawa pergi" (anti-theft proximity). Jalan dari cron (smartTick), aplikasi boleh tertutup.
//   1. Motor mesin mati (engineRunning === false) ATAU Kunci Parkir aktif, dan SALAH SATU anggota keluarga (lokasi segar < 5 menit) ada <= 80 m  => dicatat sebagai "titik dekat" (baseline).
//   2. Kemudian MOTOR berpindah >= 100 m dari titik baseline dan jaraknya > 150 m dari SEMUA anggota (yang lokasinya segar) => SOS prioritas tinggi
//      (Web Push urgency high + FCM SOS_EMERGENCY layar penuh/SosAlarmService + Telegram + SOS aktif Firestore, lewat sos.js fanout).
//   3. Bila ada anggota yang ikut bergerak bersama motor (jarak tetap <= 80 m) => dianggap dipakai keluarga: aman, tidak ada SOS.
//   4. Setelah alarm: update (Telegram + push) maks tiap 2 menit HANYA bila motor masih menjauh >= 50 m dari update terakhir (maks 12x). Reset otomatis bila ada anggota
//      kembali <= 80 m, motor kembali ke titik baseline, mesin hidup (dipakai), atau SOS di-"Konfirmasi Aman" (ack).
// State satu kunci kv D1 "theft_guard" (ditulis hanya saat berubah / tiap >= 5 menit) => hemat kuota.
import { validLat, validLng, haversineM } from "./security.js";
import { kvGet, kvSet, pushAll } from "./index.js";
import { telegram } from "./geo.js";
import { fanout } from "./sos.js";
import { getLock } from "./parkinglock.js";
import { getVehicleAck } from "./sosstate.js";
import { familyFids } from "./iopgps.js";

export const NEAR_M = 80, FAR_M = 150, MOVED_M = 100, LOC_FRESH_MS = 5 * 60000, BASE_TTL_MS = 30 * 60000, UPDATE_GAP_MS = 2 * 60000, UPDATE_MIN_STEP_M = 50, MAX_ALERTS = 12, MAX_MEMBER_ACC_M = 100, BASE_REFRESH_MS = 5 * 60000;
const KEY = "theft_guard";

/** Murni (mudah diuji). prev = state; motor = { lat, lng }; members = [{ key, name, lat, lng, accuracy, seenMs }]; ctx = { eligible, now, acked }.
 *  Mengembalikan { state, action: null | "alert" | "update" | "reset", dist, nearestM, who }. */
export function theftEvaluate(prev, motor, members, ctx) {
  const now = ctx.now, s = { near: (prev && prev.near) || null, active: (prev && prev.active) || null };
  const out = { state: s, action: null, dist: 0, nearestM: null, who: "" };
  if (!ctx.eligible) {                                                   // mesin hidup / data tidak pasti: motor sedang dipakai -> semua dilepas
    if (ctx.engineOn && (s.near || s.active)) { out.action = s.active ? "reset" : null; s.near = null; s.active = null; }
    return out;
  }
  const fresh = members.filter((m) => validLat(m.lat) && validLng(m.lng) && now - m.seenMs <= LOC_FRESH_MS && !(m.accuracy > MAX_MEMBER_ACC_M));
  const withD = fresh.map((m) => ({ ...m, d: haversineM(motor, { lat: m.lat, lng: m.lng }) })).sort((a, b) => a.d - b.d);
  out.nearestM = withD.length ? Math.round(withD[0].d) : null;
  const nearNow = withD.filter((m) => m.d <= NEAR_M);
  if (nearNow.length) {
    if (s.active) { out.action = "reset"; out.who = nearNow[0].name; s.active = null; }          // keluarga kembali dekat motor / ikut bergerak bersama: aman
    if (!s.near || now - s.near.at >= BASE_REFRESH_MS || haversineM(s.near.pos, motor) > 30) s.near = { pos: { lat: motor.lat, lng: motor.lng }, at: now, keys: nearNow.map((m) => m.key).slice(0, 5), names: nearNow.map((m) => m.name).slice(0, 3) };
    return out;
  }
  if (s.near && now - s.near.at > BASE_TTL_MS && !s.active) s.near = null;
  if (!s.near) return out;
  const dist = haversineM(s.near.pos, motor); out.dist = Math.round(dist); out.who = (s.near.names || []).join(", ");
  const nearKeyFresh = withD.some((m) => (s.near.keys || []).includes(m.key));                    // anggota yang tadi dekat harus terbukti jauh (bukan HP mati/offline)
  const violation = dist >= MOVED_M && withD.length > 0 && withD.every((m) => m.d > FAR_M) && nearKeyFresh;
  if (!s.active) {
    if (violation) { s.active = { since: now, lastAt: now, lastDist: dist, alerts: 1, id: "THEFT-" + now }; out.action = "alert"; }
    return out;
  }
  if (ctx.acked) return out;                                                                       // sudah dikonfirmasi aman: diam sampai reset
  if (!violation && dist < MOVED_M * 0.5) { s.active = null; out.action = "reset"; return out; }   // motor kembali ke titik semula
  if (violation && s.active.alerts < MAX_ALERTS && now - s.active.lastAt >= UPDATE_GAP_MS && dist >= s.active.lastDist + UPDATE_MIN_STEP_M) {
    s.active.lastAt = now; s.active.lastDist = dist; s.active.alerts++; out.action = "update";
  }
  return out;
}

async function familyRows(env, now) {
  const r = await env.DB.prepare("SELECT fid,uid,name,lat,lng,accuracy,COALESCE(fix_at,last_seen_at) AS seen FROM family_locations WHERE sharing=1 AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at > ?").bind(now - LOC_FRESH_MS - 60000).all().catch(() => ({ results: [] }));
  return (r.results || []).map((x) => ({ key: x.fid + ":" + x.uid, name: String(x.name || "Anggota").slice(0, 24), lat: Number(x.lat), lng: Number(x.lng), accuracy: Number(x.accuracy) || 0, seenMs: Number(x.seen) || 0 }));
}
const mapsLink = (lat, lng) => `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}`;

export async function theftGuardTick(env, st) {
  if (!env.DB || !st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return;
  const now = Date.now(), lock = await getLock(env).catch(() => null);
  const eligible = st.engineRunning === false || (lock && lock.on === true && st.engineRunning !== true);
  const prev = await kvGet(env, KEY).catch(() => null);
  if (!eligible && !prev) return;                                                                  // idle: nol tulis, nol baca D1 tambahan
  const members = eligible ? await familyRows(env, now) : [];
  const ack = prev && prev.active ? await getVehicleAck(env).catch(() => null) : null;
  const acked = !!(ack && prev.active && (ack.lastAckAt >= prev.active.since || (ack.ids || []).includes(prev.active.id)));
  const r = theftEvaluate(prev, { lat: st.lat, lng: st.lng }, members, { eligible, engineOn: st.engineRunning === true, now, acked });
  const changed = r.action || JSON.stringify(r.state) !== JSON.stringify({ near: prev && prev.near || null, active: prev && prev.active || null });
  if (changed) await kvSet(env, KEY, { ...r.state, at: now });                                      // simpan SEBELUM kirim: tick paralel tidak mengirim ganda
  if (r.action !== "alert" && r.action !== "update") return;
  const d = r.dist, text = `🚨 Motor menjauh ±${d} m dari ${r.who || "keluarga"} (mesin mati) dan tidak ada anggota keluarga yang ikut bergerak.`;
  const lat = st.lat, lng = st.lng, s = r.state.active;
  if (r.action === "alert") {
    const fids = await familyFids(env).catch(() => []);
    await fanout(env, { id: s.id, source: "GPS_GS10G", kind: "sos", name: "Motor dibawa pergi?", title: "🚨 MOTOR DIBAWA PERGI?", alarmMs: now, lat, lng, addr: text, speed: Math.round(st.speed || 0) }, { fids }).catch((e) => console.error("theftguard fanout", e && e.message));
    return;
  }
  const msg = `🚨 UPDATE motor dibawa pergi (#${s.alerts}): kini ±${d} m dari titik awal.\n${lat.toFixed(6)}, ${lng.toFixed(6)} · ${Math.round(st.speed || 0)} km/jam`;
  await Promise.allSettled([
    telegram(env, msg, { buttons: [[{ text: "Buka Peta (live)", url: mapsLink(lat, lng) }]], detail: true }),
    pushAll(env, { kind: "sos", title: "🚨 Motor masih menjauh", body: `±${d} m dari titik awal • ${Math.round(st.speed || 0)} km/jam`, lat, lon: lng, ts: now, tag: "theft-" + s.id, alarmId: s.id, url: `./?sos=1&lat=${lat}&lon=${lng}` }, { urgency: "high", ttl: 300 }),
  ]);
}
