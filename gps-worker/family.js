// =====================================================================================
// family.js — lokasi anggota keluarga real-time ala Life360, dihitung di SERVER (D1).
//   POST /api/family/location       Anggota mengirim posisi. Dikirim langsung oleh Foreground Service native Android
//                                   (HttpURLConnection, bergerak tiap 15 dtk / diam tiap 3 menit) atau oleh JS saat di web/PWA.
//   GET  /api/family/locations      Daftar anggota + status yang DIHITUNG SERVER: "Diam di X • sudah N menit",
//                                   "Bergerak • N km/jam", atau "Terakhir terlihat N menit lalu" bila tak ada heartbeat > 6 menit.
//   GET  /api/family/state          Seperti /locations + blok `vehicle` (alarm SOS / cabut aki / anti-maling GS10G yang aktif) untuk SEMUA anggota
//                                   keluarga; ?only=vehicle = hanya blok kendaraan (ringan, dipakai polling 6-15 dtk saat layar terbuka).
//   POST /api/family/sos/ack        "Konfirmasi Aman": anggota mana pun menutup alarm kendaraan untuk seluruh keluarga (audit security_audit_logs).
//   POST /api/family/ping-location  Tombol "Minta Update": push FCM prioritas tinggi (data-only) membangunkan HP target.
//   familyTick(env)                 Cron: bangunkan (ping) anggota yang senyap > 6 menit (maks 1x / 15 menit / orang).
// v4.2.5: tiap titik GPS baru di POST /api/family/location LANGSUNG dicek terhadap seluruh lingkaran geofence aktif keluarga itu di D1
//         (geo.js evaluateGeofences, lewat ctx.waitUntil agar respons cepat). Keluar/tiba -> Telegram + Web Push + FCM dari Worker, tanpa PWA terbuka.
// Autentikasi: Authorization: Bearer <Firebase ID token> + X-Family: <familyId> (requireMember: tanda tangan RS256, iss/aud, keanggotaan
// dibaca dengan token pengguna sendiri). Batas laju HANYA di memori (tanpa tulis D1) supaya kuota Free Plan hemat.
// Biaya D1 per laporan: 1 baca (tempat, di-cache 5 menit/keluarga) + 1 baca baris + 1 tulis. Per GET: 1 baca (di-cache 5 dtk/keluarga).
// =====================================================================================
import { reply, corsFor, SEC_HEADERS, originOk, rateLimitMem, clientIp, requireMember, HttpError, UID_RE, cleanText, validLat, validLng, isNum, haversineM, securityAudit } from "./security.js";
import { fcmReady, sendToMember, clearActiveSos, saveToken, broadcast } from "./fcm.js";
import { fanout } from "./sos.js";
import { getVehicleAck, recordVehicleAck, sosActiveTtlMs } from "./sosstate.js";
import { evaluateGeofences } from "./geo.js";
import { cctvProximityTick } from "./cctv-near.js";

const STAY_R = 35;                 // m: titik diam direset HANYA bila berpindah > 35 m
const POOR_ACC = 100;              // m: akurasi lebih buruk = hanya heartbeat (posisi lama dipertahankan)
const QUEUE_MAX_AGE_MS = 7 * 3600 * 1000;   // titik antrean offline Android (TTL 6 jam + selisih jam)
const MOVE_KMH = 2;                // km/jam: di atas ini (akurasi baik) = bergerak
const DEFAULT_STALE_SEC = 360;     // > 6 menit tanpa heartbeat = "Terakhir terlihat"

let ready = false;
async function ensureTables(env) {
  if (ready || !env.DB) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS family_locations (fid TEXT NOT NULL, uid TEXT NOT NULL, name TEXT, color TEXT, lat REAL, lng REAL, accuracy REAL, speed_kmh REAL, mode TEXT, battery INTEGER, charging INTEGER, still_lat REAL, still_lng REAL, stay_started_at INTEGER, away_n INTEGER NOT NULL DEFAULT 0, place_id TEXT, place_name TEXT, moved_at INTEGER, fix_at INTEGER, last_seen_at INTEGER NOT NULL, wake_at INTEGER NOT NULL DEFAULT 0, sharing INTEGER NOT NULL DEFAULT 1, src TEXT, PRIMARY KEY (fid, uid))").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_fl_hb ON family_locations(last_seen_at)").run();
  ready = true;
}

// ---------- pembungkus rute ----------
async function guard(req, env, method, name, lim, fn) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...corsFor(env, req, method + ", OPTIONS") } });
  if (req.method !== method) return reply(env, req, { ok: false, error: "method tidak didukung" }, 405);
  try {
    if (!originOk(env, req)) throw new HttpError(403, "bad_origin", "asal permintaan tidak diizinkan");
    rateLimitMem("ip:" + name + ":" + clientIp(req), lim.ip, 60);
    const who = await requireMember(env, req);
    rateLimitMem("uid:" + name + ":" + who.uid, lim.uid, 60);
    return await fn(who);
  } catch (e) {
    if (e instanceof HttpError) return reply(env, req, { ok: false, code: e.code, error: e.message }, e.status);
    console.error(name, e && e.message);
    return reply(env, req, { ok: false, error: "gagal memproses" }, 500);
  }
}

// ---------- Tempat (geofence) per keluarga, di-cache 5 menit di memori ----------
const placeMem = new Map();      // fid -> { at, list }
async function placesFor(env, fid) {
  const hit = placeMem.get(fid);
  if (hit && Date.now() - hit.at < 300000) return hit.list;
  let list = [];
  try { list = ((await env.DB.prepare("SELECT id,name,icon,lat,lng,radius FROM places WHERE fid=?").bind(fid).all()).results) || []; } catch (e) { /* tabel belum ada */ }
  if (placeMem.size > 100) placeMem.clear();
  placeMem.set(fid, { at: Date.now(), list });
  return list;
}

// ---------- Inti: hitung diam/gerak & lama diam DI SERVER ----------
// stay_started_at = waktu laporan PERTAMA di dalam radius titik diam (bukan timer di browser). Titik diam dipindah dan waktu diam
// diulang HANYA bila posisi berpindah > 35 m dari titik diam. Laporan berakurasi buruk (> 100 m) tidak memindahkan titik.
export function advance(row, p, now, places) {
  let place = null;
  for (const pl of places) {
    const d = haversineM(p, pl), was = row && row.place_id === pl.id;
    if (was ? d <= pl.radius * 1.15 : d <= pl.radius) { if (!place || d < place.d) place = { id: pl.id, name: pl.name, d }; }
  }
  let still = row && isNum(row.still_lat) && isNum(row.still_lng) ? { lat: row.still_lat, lng: row.still_lng } : null;
  let stayAt = row && row.stay_started_at ? row.stay_started_at : 0, awayN = row ? row.away_n || 0 : 0, movedAt = row ? row.moved_at || 0 : 0;
  let moving = false;
  if (!still || !stayAt) { still = { lat: p.lat, lng: p.lng }; stayAt = now; awayN = 0; }
  else if (haversineM(still, p) > STAY_R) { still = { lat: p.lat, lng: p.lng }; stayAt = now; awayN = 0; moving = true; movedAt = now; }
  else {
    awayN = 0;
    if (p.speed > MOVE_KMH && p.acc <= 30) { moving = true; movedAt = now; }
  }
  return { still, stayAt, awayN, movedAt, moving, place: place ? { id: place.id, name: place.name } : null };
}

const fmtDur = (ms) => {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? m + " menit" : Math.floor(m / 60) + " jam" + (m % 60 ? " " + (m % 60) + " menit" : "");
};

// Status jujur untuk tampilan. now = waktu server saat dibaca.
export function describe(row, now, staleSec) {
  const hbAge = Math.max(0, Math.floor((now - (row.last_seen_at || 0)) / 1000));
  const stale = hbAge > staleSec;
  const sharing = row.sharing !== 0;
  let text, kind;
  if (!sharing) { text = "Tidak berbagi lokasi"; kind = "paused"; }
  else if (stale) { text = "Terakhir terlihat " + fmtDur(now - row.last_seen_at) + " lalu"; kind = "stale"; }
  else if (row.mode === "bergerak") { text = "Bergerak • " + Math.round(row.speed_kmh || 0) + " km/jam"; kind = "moving"; }
  else { text = "Diam" + (row.place_name ? " di " + row.place_name : "") + " • sudah " + fmtDur(now - (row.stay_started_at || row.last_seen_at)); kind = "still"; }
  return { text, kind, stale, hbAgeSec: hbAge };
}

// ---------- POST /api/family/location ----------
export function handleFamilyLocation(req, env, ctx) {
  return guard(req, env, "POST", "floc", { ip: 120, uid: 12 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    await ensureTables(env);
    const raw = await req.text();
    if (raw.length > 2000) throw new HttpError(413, "too_big", "terlalu besar");
    let b; try { b = JSON.parse(raw || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const now = Date.now();
    const name = cleanText(b.name, 30) || "Anggota", color = /^#[0-9a-fA-F]{6}$/.test(String(b.color || "")) ? String(b.color) : null;

    // Berbagi dijeda: tandai supaya tidak dibangunkan cron & tampil "Tidak berbagi lokasi".
    if (b.sharing === false) {
      await env.DB.prepare("INSERT INTO family_locations(fid,uid,name,color,last_seen_at,sharing,src) VALUES(?,?,?,?,?,0,?) ON CONFLICT(fid,uid) DO UPDATE SET sharing=0, last_seen_at=excluded.last_seen_at, name=excluded.name")
        .bind(who.fid, who.uid, name, color, now, cleanText(b.src, 8) || "app").run();
      return reply(env, req, { ok: true, sharing: false, t: now });
    }

    const lat = +b.lat, lng = +b.lng;
    if (!validLat(lat) || !validLng(lng) || (!lat && !lng)) throw new HttpError(400, "bad_coord", "koordinat tidak valid");
    const acc = Math.max(0, Math.min(5000, +b.accuracy || 0)), speed = Math.max(0, Math.min(400, +b.speedKmh || 0));
    const battery = isNum(+b.battery) && b.battery !== null && b.battery !== "" ? Math.max(0, Math.min(100, Math.round(+b.battery))) : null;
    const charging = b.charging === true ? 1 : b.charging === false ? 0 : null;

    const row = await env.DB.prepare("SELECT * FROM family_locations WHERE fid=? AND uid=?").bind(who.fid, who.uid).first();
    // Titik antrean offline Android (queued:true): waktu fix = clientAt (waktu dicatat), bukan waktu server. Titik yang tidak lebih baru dari
    // fix terakhir diabaikan agar posisi tidak mundur; titik > 7 jam / waktu tak masuk akal ditolak (klien membuang titik 400).
    let at = now, replay = false;
    if (b.queued === true) {
      const c = Math.round(+b.clientAt);
      if (!isNum(c) || c <= 0 || c > now + 60000) throw new HttpError(400, "bad_clientAt", "clientAt tidak valid");
      if (now - c > QUEUE_MAX_AGE_MS) return reply(env, req, { ok: true, t: now, ignored: "too_old" });
      if (row && row.fix_at && c <= row.fix_at) return reply(env, req, { ok: true, t: now, ignored: "stale" });
      at = Math.min(c, now); replay = true;
    }
    const places = await placesFor(env, who.fid);
    // akurasi buruk: hanya heartbeat, posisi lama dipertahankan. Tambahan: sinyal kasar (> 45 m) tepat setelah fix bagus (<= 25 m, < 5 menit),
    // dan GPS spike (> 140 km/jam, atau > 400 m dalam < 5 dtk dari fix terakhir) ditahan; fix terakhir yang sudah > 5 menit / 2 menit tidak lagi menahan.
    let poor = acc > POOR_ACC && row && isNum(row.lat);
    if (!poor && row && isNum(row.lat) && row.fix_at && !replay) {
      const age = at - row.fix_at;
      if (age > 0 && age < 300000 && acc > 45 && row.accuracy > 0 && row.accuracy <= 25) poor = true;
      else if (age > 0 && age < 120000) { const dd = haversineM({ lat: row.lat, lng: row.lng }, { lat, lng }); if (dd > 50 && (dd / (age / 1000) * 3.6 > 140 || (age < 5000 && dd > 400))) poor = true; }
    }
    const p = poor ? { lat: row.lat, lng: row.lng, acc: row.accuracy || 0, speed: 0 } : { lat, lng, acc, speed };
    const a = poor ? { still: isNum(row.still_lat) ? { lat: row.still_lat, lng: row.still_lng } : { lat: row.lat, lng: row.lng }, stayAt: row.stay_started_at || now, awayN: row.away_n || 0, movedAt: row.moved_at || 0, moving: false, place: row.place_id ? { id: row.place_id, name: row.place_name } : null }
      : advance(row, p, at, places);
    const mode = a.moving ? "bergerak" : "diam";
    await env.DB.prepare(`INSERT INTO family_locations(fid,uid,name,color,lat,lng,accuracy,speed_kmh,mode,battery,charging,still_lat,still_lng,stay_started_at,away_n,place_id,place_name,moved_at,fix_at,last_seen_at,sharing,src)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(fid,uid) DO UPDATE SET name=excluded.name, color=COALESCE(excluded.color,color), lat=excluded.lat, lng=excluded.lng, accuracy=excluded.accuracy, speed_kmh=excluded.speed_kmh, mode=excluded.mode,
        battery=COALESCE(excluded.battery,battery), charging=COALESCE(excluded.charging,charging), still_lat=excluded.still_lat, still_lng=excluded.still_lng, stay_started_at=excluded.stay_started_at, away_n=excluded.away_n,
        place_id=excluded.place_id, place_name=excluded.place_name, moved_at=excluded.moved_at, fix_at=excluded.fix_at, last_seen_at=excluded.last_seen_at, sharing=1, src=excluded.src`)
      .bind(who.fid, who.uid, name, color, p.lat, p.lng, p.acc, poor ? 0 : speed, mode, battery, charging, a.still.lat, a.still.lng, a.stayAt, a.awayN, a.place ? a.place.id : null, a.place ? a.place.name : null,
        a.movedAt || null, poor ? (row.fix_at || at) : at, now, cleanText(b.src, 8) || "app").run();
    flushCache(who.fid);
    // Geofence real-time di server: hanya fix segar & akurat (bukan heartbeat berakurasi buruk, bukan titik antrean offline yang sudah basi > 3 menit).
    let geofence = null;
    if (!poor && acc <= 100 && now - at <= 180000) {
      const gj = evaluateGeofences(env, { fid: who.fid, entityId: "u:" + who.uid, kind: "family", uid: who.uid, email: who.email || "", name, lat, lng, acc, at })
        .catch((e) => console.error("family geofence", e && e.message));
      // dekat CCTV -> Telegram (cctv-near.js): fix yang sama, terpisah dari geofence supaya satu gagal tidak menahan yang lain
      const cj = cctvProximityTick(env, { entityId: "u:" + who.uid, kind: "family", name, lat, lng, acc, at }).catch((e) => console.error("family cctv-near", e && e.message));
      if (ctx && ctx.waitUntil) { ctx.waitUntil(gj); ctx.waitUntil(cj); geofence = "queued"; } else { const r = await gj; await cj; geofence = r ? { checked: r.checked, events: r.events.length } : null; }
    }
    return reply(env, req, { ok: true, t: now, replay, geofence, mode, stayStartedAt: a.stayAt, place: a.place ? a.place.name : null, heartbeat: !!poor || b.heartbeat === true });
  });
}

// ---------- GET /api/family/locations ----------
const listMem = new Map();       // fid -> { at, rows }
const flushCache = (fid) => listMem.delete(fid);
async function buildMembers(env, fid, now) {
  const staleSec = Math.max(60, Number(env.FAMILY_STALE_SEC) || DEFAULT_STALE_SEC);
  let hit = listMem.get(fid);
  if (!hit || now - hit.at > 5000) {
    const rows = ((await env.DB.prepare("SELECT * FROM family_locations WHERE fid=? ORDER BY name LIMIT 30").bind(fid).all()).results) || [];
    if (listMem.size > 100) listMem.clear();
    hit = { at: now, rows }; listMem.set(fid, hit);
  }
  const members = hit.rows.map((r) => {
    const d = describe(r, now, staleSec);
    return {
      uid: r.uid, name: r.name, color: r.color, sharing: r.sharing !== 0, lat: r.lat, lng: r.lng, accuracy: r.accuracy, speedKmh: Math.round(r.speed_kmh || 0),
      mode: d.kind === "moving" ? "bergerak" : "diam", battery: r.battery, charging: r.charging === null ? null : !!r.charging,
      placeId: r.place_id, placeName: r.place_name, stayStartedAt: r.stay_started_at, stayMs: r.stay_started_at ? Math.max(0, now - r.stay_started_at) : null,
      fixAt: r.fix_at, hbAt: r.last_seen_at, hbAgeSec: d.hbAgeSec, stale: d.stale, status: d.kind, statusText: d.text,
    };
  });
  return { members, staleSec };
}
export function handleFamilyLocations(req, env, ctx) {
  return guard(req, env, "GET", "flocs", { ip: 120, uid: 20 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    await ensureTables(env);
    const now = Date.now(), { members, staleSec } = await buildMembers(env, who.fid, now);
    return reply(env, req, { ok: true, serverTime: now, staleSec, members });
  });
}

// ---------- Alarm kendaraan (GS10G) untuk seluruh keluarga ----------
// Sumber: tabel processed_alarms (diisi Cron iopgps.js). Cache memori 5 dtk saat ada alarm / 20 dtk saat aman => hemat baca D1.
// Tidak ada IMEI / nomor SIM / token: hanya alias "vehicle_primary", nama unit, jenis alarm, alamat, koordinat, waktu.
let vehMem = { at: 0, list: [] };
const kindOfAlarm = (type) => (String(type) === "1" || String(type) === "99" ? "vehicle_sos" : String(type) === "HP_SOS" ? "family_sos" : String(type) === "11" ? "battery" : String(type) === "GEO" ? "theft" : "alarm");
async function vehicleEmergencies(env, now, fresh) {
  if (!fresh && now - vehMem.at < (vehMem.list.length ? 5000 : 20000)) return vehMem.list;
  let rows = [];
  try { rows = ((await env.DB.prepare("SELECT alarm_id,imei,type,name,alarm_ms,lat,lng,address FROM processed_alarms WHERE emergency=1 AND dismissed_at IS NULL AND alarm_ms > ? ORDER BY alarm_ms DESC LIMIT 8").bind(now - sosActiveTtlMs(env)).all()).results) || []; } catch (e) { /* tabel belum ada */ }
  vehMem = { at: now, list: rows.map((a) => { const hp = String(a.type) === "HP_SOS"; return { id: a.alarm_id, fid: hp ? String(a.imei || "").replace(/^HP:/, "") : null, source: hp ? "HP_KELUARGA" : "GPS_GS10G", sourceType: hp ? "family_hp" : "vehicle_gps", kind: kindOfAlarm(a.type), origin: hp ? "family_sos" : "vehicle", title: cleanText(a.name, 80), alarmMs: a.alarm_ms, lat: a.lat, lng: a.lng, address: cleanText(a.address || "", 160) }; }) };
  return vehMem.list;
}
// Jalur terpisah: `vehicle.emergencies` HANYA alarm hardware GPS tracker; SOS dari HP anggota ada di `familySos` (own=true untuk pengirimnya: klien tidak menampilkan layar darurat untuk SOS miliknya sendiri).
export function handleFamilyState(req, env, ctx) {
  return guard(req, env, "fstate", { ip: 120, uid: 30 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    const now = Date.now(), only = new URL(req.url).searchParams.get("only") === "vehicle";
    const all = await vehicleEmergencies(env, now, false), age = (a) => Math.max(0, Math.floor((now - a.alarmMs) / 1000)), mine = "HP-" + String(who.uid).slice(0, 12) + "-";
    const emergencies = all.filter((a) => a.source === "GPS_GS10G").map(({ fid, ...a }) => ({ ...a, ageSec: age(a) }));
    const familySos = all.filter((a) => a.source === "HP_KELUARGA" && a.fid === who.fid).map(({ fid, ...a }) => ({ ...a, own: a.id.startsWith(mine), ageSec: age(a) }));
    const vehicle = { id: "vehicle_primary", name: cleanText(env.IOPGPS_NAME, 30) || "Motor GS10G", emergencies, sos: emergencies.length > 0 };
    const ack = await getVehicleAck(env), vehicleAckedAt = ack.lastAckAt || 0;      // v4.2.6: klien tidak membunyikan ulang alarm kendaraan yang sudah di-ack HP mana pun
    if (only) return reply(env, req, { ok: true, serverTime: now, vehicle, familySos, vehicleAckedAt });
    await ensureTables(env);
    const { members, staleSec } = await buildMembers(env, who.fid, now);
    return reply(env, req, { ok: true, serverTime: now, staleSec, members, vehicle, familySos, vehicleAckedAt });
  });
}
// "Konfirmasi Aman / Matikan Alarm Keluarga": anggota mana pun menutup alarm (SOS kendaraan ATAU SOS HP) untuk seluruh keluarga.
// v4.2.6: ack kendaraan disimpan di D1 (sos_ack_state: last_ack_at + acked_alarm_ids) sehingga polling/cron berikutnya tidak memicu ulang alarm yang sama,
// lalu SOS_CLEARED dikirim ke semua HP keluarga (sirine native + overlay berhenti serentak) dan dokumen active_sos Firestore ditutup.
async function ackAndBroadcast(env, ctx, who, id, kind) {
  const now = Date.now(), hpId = !!(id && id.startsWith("HP-"));
  if (!hpId) await recordVehicleAck(env, { ids: id ? [id] : [], at: now, by: "uid:" + who.uid });
  const r = id ? await env.DB.prepare("UPDATE processed_alarms SET dismissed_at=? WHERE alarm_id=? AND emergency=1 AND dismissed_at IS NULL").bind(now, id).run()
    : await env.DB.prepare("UPDATE processed_alarms SET dismissed_at=? WHERE emergency=1 AND dismissed_at IS NULL").bind(now).run();
  vehMem = { at: 0, list: [] };
  const job = (async () => {
    await clearActiveSos(env, who.fid, who.email || who.uid).catch(() => {});
    if (fcmReady(env)) await broadcast(env, who.fid, { type: "SOS_CLEARED", alarmId: id || "", ackedAt: now, at: now, by: String(who.uid), kind: kind || "ack" }, { ttl: 60 }).catch(() => {});
  })();
  if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
  return { ackedAt: now, changed: (r.meta && r.meta.changes) || 0 };
}
export function handleFamilySosAck(req, env, ctx) {
  return guard(req, env, "POST", "fsosack", { ip: 30, uid: 6 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    let b; try { b = JSON.parse((await req.text()) || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const id = b.id ? String(b.id).slice(0, 80) : null;
    const r = await ackAndBroadcast(env, ctx, who, id, "ack");
    await securityAudit(env, req, { uid: who.uid, email: who.email }, "family_sos_ack", true, { id: id || "all", fid: who.fid });
    return reply(env, req, { ok: true, changed: r.changed, ackedAt: r.ackedAt });
  });
}
// "Salah pencet? Batalkan SOS": hanya pengirim yang boleh membatalkan SOS HP miliknya (id berawalan HP-<uid>-). Menutup alarm + SOS_CLEARED ke seluruh keluarga.
export function handleFamilySosCancel(req, env, ctx) {
  return guard(req, env, "POST", "fsoscancel", { ip: 30, uid: 6 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    let b; try { b = JSON.parse((await req.text()) || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const id = String(b.id || "").slice(0, 80), mine = "HP-" + String(who.uid).slice(0, 12) + "-";
    if (!id.startsWith(mine)) throw new HttpError(403, "not_owner", "hanya pengirim SOS yang bisa membatalkan");
    const r = await ackAndBroadcast(env, ctx, who, id, "cancel");
    await securityAudit(env, req, { uid: who.uid, email: who.email }, "family_sos_cancel", true, { id, fid: who.fid });
    return reply(env, req, { ok: true, changed: r.changed, ackedAt: r.ackedAt, canceled: true });
  });
}

// ---------- POST /api/family/ping-location ("Minta Update") ----------
export function handlePingLocation(req, env, ctx) {
  return guard(req, env, "POST", "pingloc", { ip: 60, uid: 8 }, async (who) => {
    let b; try { b = JSON.parse((await req.text()) || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const target = String(b.targetId || "");
    if (!UID_RE.test(target)) throw new HttpError(400, "bad_target", "targetId tidak valid");
    if (target === who.uid) throw new HttpError(400, "bad_target", "tidak bisa meminta update dari diri sendiri");
    if (!fcmReady(env)) return reply(env, req, { ok: true, push: false, reason: "fcm_off" });
    // data-only + prioritas HIGH + ttl 60 dtk: AppMessagingService membangunkan FamilyLocationService yang langsung mengirim koordinat segar.
    const r = await sendToMember(env, who.fid, target, { type: "ping", by: cleanText(b.by, 30) || "Anggota", at: Date.now() }, { ttl: 60 });
    if (env.DB) { try { await ensureTables(env); await env.DB.prepare("UPDATE family_locations SET wake_at=? WHERE fid=? AND uid=?").bind(Date.now(), who.fid, target).run(); } catch (e) { /* abaikan */ } }
    return reply(env, req, { ok: true, push: r.sent > 0, targets: r.targets, sent: r.sent });
  });
}

// ---------- POST /api/push/register-fcm ----------
// APK Android (WebView) tidak punya Web Push. Tombol "Aktifkan Notifikasi SOS" mengambil token FCM lewat jembatan native
// (FirebaseMessaging.getInstance().token) lalu mengirimnya ke sini. Token disimpan di Firestore bukukas_shared/{fid}/fcm/{uid},
// tempat fcm.js (broadcast SOS_EMERGENCY) membacanya. Auth: Firebase ID token + X-Family (anggota keluarga).
const FCM_TOKEN_RE = /^[A-Za-z0-9_:.\-]{50,400}$/;
export function handleRegisterFcm(req, env, ctx) {
  return guard(req, env, "POST", "regfcm", { ip: 30, uid: 10 }, async (who) => {
    let b; try { b = JSON.parse((await req.text()) || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const token = String(b.token || "");
    if (!FCM_TOKEN_RE.test(token)) throw new HttpError(400, "bad_token", "token FCM tidak valid");
    if (!fcmReady(env)) return reply(env, req, { ok: true, stored: false, reason: "fcm_off" });
    const okSave = await saveToken(env, who.fid, who.uid, { token, name: cleanText(b.name, 40) || "Anggota", platform: cleanText(b.platform, 30) || "android", label: cleanText(b.label, 40) });
    if (!okSave) throw new HttpError(502, "fcm_store_failed", "gagal menyimpan token ke Firestore");
    await securityAudit(env, req, { uid: who.uid, email: who.email }, "fcm_register", true, { fid: who.fid, platform: cleanText(b.platform, 30) || "android" });
    return reply(env, req, { ok: true, stored: true });
  });
}

// ---------- Cron: bangunkan anggota yang senyap ----------
// Tiap 5 menit: anggota berbagi yang heartbeat-nya > 6 menit (tapi masih < 12 jam) dan belum dibangunkan dalam 15 menit diberi ping FCM.
// Mati dengan var FAMILY_AUTO_WAKE = "0". Maks 4 orang per putaran (batas subrequest Free Plan).
export async function familyTick(env) {
  if (!env.DB || env.FAMILY_AUTO_WAKE === "0" || !fcmReady(env)) return;
  const now = Date.now();
  if (new Date(now).getUTCMinutes() % 5 !== 0) return;
  await ensureTables(env);
  const staleSec = Math.max(60, Number(env.FAMILY_STALE_SEC) || DEFAULT_STALE_SEC);
  const rows = ((await env.DB.prepare("SELECT fid,uid FROM family_locations WHERE sharing=1 AND last_seen_at < ? AND last_seen_at > ? AND wake_at < ? ORDER BY last_seen_at DESC LIMIT 4")
    .bind(now - staleSec * 1000, now - 12 * 3600000, now - 15 * 60000).all()).results) || [];
  for (const r of rows) {
    try { await sendToMember(env, r.fid, r.uid, { type: "ping", by: "Server", at: now }, { ttl: 120 }); } catch (e) { console.error("familyTick ping", e && e.message); }
    await env.DB.prepare("UPDATE family_locations SET wake_at=? WHERE fid=? AND uid=?").bind(now, r.fid, r.uid).run().catch(() => {});
  }
}

// ---------- POST /api/family/sos : SOS dari tombol HP anggota keluarga ----------
// Zero-latency: tulis status ke D1 lalu balas 200 segera; Telegram + Web Push + FCM + Firestore active_sos berjalan paralel di latar belakang.
export function handleFamilySos(req, env, ctx) {
  return guard(req, env, "POST", "fsos", { ip: 30, uid: 10 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    const raw = await req.text();
    if (raw.length > 2000) throw new HttpError(413, "too_big", "terlalu besar");
    let b; try { b = JSON.parse(raw || "{}"); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const now = Date.now(), name = cleanText(b.name, 30) || "Anggota";
    const lat = +b.lat, lng = +b.lng, pos = validLat(lat) && validLng(lng) && (lat || lng);
    const cid = String(b.clientId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || String(now);
    const id = ("HP-" + String(who.uid).slice(0, 12) + "-" + cid).slice(0, 80), title = "SOS HP " + name;
    // v4.2.6: identitas pengirim. senderUid SELALU dari token terverifikasi (who.uid); nilai kiriman klien yang berbeda diabaikan. senderDeviceId / pushEndpoint / fcmToken
    // dipakai untuk mengecualikan perangkat pengirim dari Web Push + FCM (zero self-notification).
    const senderDeviceId = String(b.senderDeviceId || "").replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 80);
    const fcmToken = /^[A-Za-z0-9_:.\-]{50,400}$/.test(String(b.fcmToken || "")) ? String(b.fcmToken) : "";
    const addr = cleanText(b.address, 160);
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO processed_alarms(alarm_id,imei,type,name,alarm_ms,gps_ms,lat,lng,address,emergency,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, "HP:" + who.fid, "HP_SOS", title, now, now, pos ? lat : null, pos ? lng : null, addr, 1, now).run();
    vehMem = { at: 0, list: [] };
    const fresh = !!(ins && ins.meta && ins.meta.changes > 0);              // pengiriman ulang (offline-queue) dengan clientId sama tidak membunyikan dua kali
    if (fresh) {
      // Pengirim dikecualikan dari Web Push (email + endpoint perangkatnya), FCM (uid) dan APK/GAS (senderId): tidak ada alarm atas aksinya sendiri.
      const job = fanout(env, { id, source: "HP_KELUARGA", kind: "family_sos", title: "🆘 SOS DARURAT — HP " + name, kindLabel: "SOS tombol HP", name, alarmMs: now, lat: pos ? lat : NaN, lng: pos ? lng : NaN, addr, senderId: who.uid, senderDeviceId },
        { fids: [who.fid], excludeEmail: who.email || "", excludeEndpoint: String(b.pushEndpoint || ""), excludeUids: [who.uid], excludeTokens: fcmToken ? [fcmToken] : [] })
        .catch((e) => console.error("family sos fanout", e && e.message));
      if (ctx && ctx.waitUntil) ctx.waitUntil(job);
      await securityAudit(env, req, { uid: who.uid, email: who.email }, "family_sos", true, { id, fid: who.fid, pos });
    }
    return reply(env, req, { ok: true, id, fresh, t: now, source: "HP_KELUARGA", sourceType: "family_hp", senderUid: who.uid });
  });
}
