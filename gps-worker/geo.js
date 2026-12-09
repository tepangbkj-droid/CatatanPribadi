// =====================================================================================
// geo.js — Tempat/geofence untuk GPS tracker (cron), push keluarga (/api/notify, /api/ping),
//          sinkron daftar Tempat (/api/places/sync), dan waktu diam persisten motor (stationarySince).
// Semua endpoint: Firebase ID token + anggota keluarga + rate limit + audit (lihat security.js).
// v4.2.5: evaluateGeofences() = mesin geofence REAL-TIME di server (anggota keluarga via /api/family/location, motor via Cron IOPGPS).
//         State inside/outside + waktu alert terakhir per (fid, entity_id, geofence_id) disimpan di D1 (tabel geofence_state) -> anti-spam.
// =====================================================================================
import { smoothFix, HARD_REJECT } from "./gpsfix.js";
import { guarded, reply, HttpError, FID_RE, UID_RE, cleanText, validLat, validLng, isNum, haversineM, audit, securityAudit } from "./security.js";
import { fcmReady, broadcast, sendToMember } from "./fcm.js";
import { trustedNear } from "./engine.js";
import { pushAll, pushExceptEmail } from "./index.js";   // Web Push VAPID (impor sirkular aman: hanya dipakai saat fungsi dipanggil)

const STILL_RADIUS_M = 40;       // radius diam
const MOVE_SPEED_KMH = 5;        // >= ini = bergerak
const CONFIRM_MS = 60000;        // anti-jitter geofence: bertahan >= 60 dtk
const CONFIRM_N = 2;             // ... dan >= 2 sampel berturut-turut
const TRACKER_ID = "gps-tracker";

const tzOff = (env) => (Number(env.TIMEZONE) || 7) * 3600000;
const hhmm = (env, ms) => new Date(ms + tzOff(env)).toISOString().slice(11, 16);

// ---------- KV kecil di tabel kv yang sudah ada ----------
async function kvGet(env, k) { const r = await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(k).first(); try { return r ? JSON.parse(r.v) : null; } catch (e) { return null; } }
async function kvSet(env, k, v) { await env.DB.prepare("INSERT INTO kv(k,v,updated_at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at").bind(k, JSON.stringify(v), Date.now()).run(); }

// ---------- Telegram (token hanya di Cloudflare Secret) ----------
// Variabel dibaca dengan fallback: TELEGRAM_BOT_TOKEN || BOT_TOKEN dan TELEGRAM_CHAT_ID || CHAT_ID (multi chat id dipisah koma/spasi).
export function telegramConfig(env) {
  const token = String(env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  const raw = String(env.TELEGRAM_CHAT_ID || env.CHAT_ID || "").trim();
  const ids = raw.split(/[,\s;]+/).filter((x) => /^-?\d{5,20}$|^@[A-Za-z0-9_]{5,}$/.test(x)).slice(0, 10);
  const missing = [];
  if (!token) missing.push("TELEGRAM_BOT_TOKEN (atau BOT_TOKEN)");
  if (!ids.length) missing.push(raw ? "TELEGRAM_CHAT_ID (atau CHAT_ID) berisi format tidak valid" : "TELEGRAM_CHAT_ID (atau CHAT_ID)");
  return { token, ids, missing };
}
// opt.html = true -> parse_mode HTML (pemanggil wajib meng-escape teks dinamis); opt.buttons = [[{text,url}]] -> tombol inline berupa tautan;
// opt.detail = true -> kembalikan { ok, sent, total, error } (berisi nama variabel yang belum diisi); bawaan: boolean seperti sebelumnya.
// Catatan kegagalan Telegram: D1 security_audit_logs (action telegram_*) + kv "telegram_last" (dibaca GET /api/health/telegram). Dibatasi 1 catatan / 5 menit per jenis error.
const tgLogged = new Map();
async function tgRecord(env, ok, error, extra) {
  if (!env.DB) return;
  const now = Date.now(), key = ok ? "ok" : String(error).slice(0, 60);
  try {
    await kvSet(env, "telegram_last", { at: now, ok: !!ok, error: ok ? null : String(error).slice(0, 200), ...(extra || {}) });
    if (!ok && now - (tgLogged.get(key) || 0) > 300000) {
      tgLogged.set(key, now); if (tgLogged.size > 20) tgLogged.delete(tgLogged.keys().next().value);
      await securityAudit(env, null, { uid: "system" }, /belum diisi/.test(error) ? "telegram_missing_config" : "telegram_send_failed", false, { error: String(error).slice(0, 240) });
    }
  } catch (e) { /* pencatatan tidak boleh menggagalkan pengiriman */ }
}
export async function telegramHealth(env, opt) {
  opt = opt || {};
  const c = telegramConfig(env);
  const last = env.DB ? await kvGet(env, "telegram_last").catch(() => null) : null;
  const out = { ok: !c.missing.length, tokenSet: !!c.token, chatIdCount: c.ids.length, missing: c.missing, last: last ? { at: last.at, ok: !!last.ok, error: last.error || null, sent: last.sent === undefined ? null : last.sent } : null,
    advice: c.missing.length ? "Isi secret " + c.missing.join(" dan ") + " di Cloudflare (Workers > gps-worker > Settings > Variables and Secrets) lalu deploy ulang." : "Konfigurasi terisi. Uji kirim: POST /api/device/test-telegram." };
  if (opt.live && c.token) {                       // cek token ke Telegram (getMe) tanpa mengirim pesan; token tidak pernah ditampilkan
    try { const r = await fetch(`https://api.telegram.org/bot${c.token}/getMe`, { signal: AbortSignal.timeout(6000) }), j = await r.json().catch(() => ({})); out.bot = { ok: !!(j && j.ok), username: j && j.result && j.result.username || null, error: j && j.ok ? null : String((j && j.description) || r.status).slice(0, 100) }; if (!out.bot.ok) out.ok = false; }
    catch (e) { out.bot = { ok: false, error: "jaringan/timeout" }; out.ok = false; }
  }
  return out;
}
export async function telegram(env, text, opt) {
  opt = opt || {};
  const c = telegramConfig(env);
  if (c.missing.length) {
    const error = "Telegram belum bisa mengirim: " + c.missing.join(" dan ") + " belum diisi di Cloudflare Secrets";
    console.error("telegram:", error);
    await tgRecord(env, false, error, { sent: 0 });
    return opt.detail ? { ok: false, sent: 0, total: 0, error } : false;
  }
  const send = async (id, html) => {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 8000);
    try {
      const body = { chat_id: id, text, disable_web_page_preview: true };
      if (html) body.parse_mode = "HTML";
      if (opt.buttons && opt.buttons.length) body.reply_markup = { inline_keyboard: opt.buttons };
      const r = await fetch(`https://api.telegram.org/bot${c.token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, signal: ctl.signal, body: JSON.stringify(body) });
      if (r.ok) return { ok: true };
      const j = await r.json().catch(() => ({}));
      return { ok: false, status: r.status, desc: String((j && j.description) || "").slice(0, 120) };
    } catch (e) { return { ok: false, desc: "jaringan/timeout" }; } finally { clearTimeout(to); }
  };
  const rs = await Promise.all(c.ids.map(async (id) => {
    let r = await send(id, !!opt.html);
    if (!r.ok && opt.html && r.status === 400 && /parse|entit/i.test(r.desc || "")) r = await send(id, false);   // HTML ditolak: kirim ulang polos
    return r;
  }));
  const sent = rs.filter((r) => r.ok).length, bad = rs.find((r) => !r.ok);
  const error = sent ? "" : "Telegram menolak: " + ((bad && (bad.desc || bad.status)) || "gagal") + (bad && bad.status === 401 ? " (periksa nilai TELEGRAM_BOT_TOKEN)" : bad && bad.status === 400 ? " (periksa TELEGRAM_CHAT_ID dan pastikan bot sudah di-/start atau dimasukkan ke grup)" : "");
  if (error) console.error("telegram:", error);
  await tgRecord(env, sent > 0, error, { sent });
  return opt.detail ? { ok: sent > 0, sent, total: c.ids.length, error } : sent > 0;
}

// ---------- POST /api/places/sync ----------
// Daftar lingkaran geofence dari aplikasi (Firestore) -> D1. Tiap tempat membawa `active` (bawaan true). Bila koordinat/radius berubah atau
// lingkaran dinonaktifkan/dihapus, state geofence_state-nya dibuang supaya evaluasi berikutnya mulai bersih (tanpa alert palsu "keluar").
export function handlePlacesSync(req, env, ctx) {
  return guarded(env, req, ctx, { name: "places", uidLimit: 10 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    await ensureGeoSchema(env);
    const raw = await req.text(); if (raw.length > 30000) throw new HttpError(413, "too_big", "terlalu besar");
    let b; try { b = JSON.parse(raw); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    if (!Array.isArray(b.places) || b.places.length > 60) throw new HttpError(400, "bad_places", "maksimal 60 tempat");
    const rows = [];
    for (const p of b.places) {
      const id = String(p.id || ""); if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
      const lat = +p.lat, lng = +p.lng, radius = Math.round(+p.radius);
      if (!validLat(lat) || !validLng(lng) || !isNum(radius) || radius < 30 || radius > 2000) continue;
      rows.push({ id, name: cleanText(p.name, 24) || "Tempat", icon: cleanText(p.icon, 4), lat, lng, radius, active: p.active === false || p.active === 0 || p.active === "0" ? 0 : 1 });
    }
    const old = new Map((((await env.DB.prepare("SELECT id,lat,lng,radius,COALESCE(active,1) AS active FROM places WHERE fid=?").bind(who.fid).all()).results) || []).map((r) => [r.id, r]));
    const reset = [];
    for (const r of rows) {
      const o = old.get(r.id);
      if (o && (Math.abs(o.lat - r.lat) > 1e-7 || Math.abs(o.lng - r.lng) > 1e-7 || Number(o.radius) !== r.radius || Number(o.active) !== r.active)) reset.push(r.id);
    }
    const st = [env.DB.prepare("DELETE FROM places WHERE fid=?").bind(who.fid)];
    for (const r of rows) st.push(env.DB.prepare("INSERT INTO places(fid,id,name,icon,lat,lng,radius,active) VALUES(?,?,?,?,?,?,?,?)").bind(who.fid, r.id, r.name, r.icon, r.lat, r.lng, r.radius, r.active));
    st.push(env.DB.prepare("DELETE FROM geo_state WHERE fid=? AND place_id NOT IN (SELECT id FROM places WHERE fid=?)").bind(who.fid, who.fid));
    st.push(env.DB.prepare("DELETE FROM geofence_state WHERE fid=? AND geofence_id NOT IN (SELECT id FROM places WHERE fid=? AND active=1)").bind(who.fid, who.fid));
    for (const id of reset) st.push(env.DB.prepare("DELETE FROM geofence_state WHERE fid=? AND geofence_id=?").bind(who.fid, id));
    await env.DB.batch(st);
    flushGeoCache(who.fid);
    await audit(env, req, who, "places_sync", who.fid, { count: rows.length, active: rows.filter((r) => r.active).length, reset: reset.length, names: rows.map((r) => r.name).slice(0, 20) });
    return reply(env, req, { ok: true, count: rows.length, active: rows.filter((r) => r.active).length, reset: reset.length, syncedAt: Date.now() });
  });
}

// ---------- GET /api/geofence/status : lingkaran aktif di D1 + posisi (inside/outside) tiap entitas, untuk verifikasi di UI ----------
export function handleGeofenceStatus(req, env, ctx) {
  return guarded(env, req, ctx, { name: "gfstatus", uidLimit: 20, method: "GET", methods: "GET, OPTIONS" }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    await ensureGeoSchema(env);
    const places = (((await env.DB.prepare("SELECT id,name,icon,lat,lng,radius,COALESCE(active,1) AS active FROM places WHERE fid=? ORDER BY name").bind(who.fid).all()).results) || []).map((p) => ({ ...p, active: !!p.active }));
    const states = (((await env.DB.prepare("SELECT entity_id,entity_name,geofence_id,inside,last_change_at,last_exit_alert_at,last_enter_alert_at FROM geofence_state WHERE fid=?").bind(who.fid).all()).results) || []).map((s) => ({ entity: s.entity_id, name: s.entity_name, place: s.geofence_id, inside: !!s.inside, changedAt: s.last_change_at, lastExitAlertAt: s.last_exit_alert_at || null, lastEnterAlertAt: s.last_enter_alert_at || null }));
    return reply(env, req, { ok: true, serverTime: Date.now(), places, states });
  });
}

// ---------- POST /api/notify (geo_leave | geo_arrive | lowbat | sos) ----------
export function handleNotify(req, env, ctx) {
  return guarded(env, req, ctx, { name: "notify", uidLimit: 12 }, async (who) => {
    let b; try { b = JSON.parse(await req.text()); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const type = String(b.type || "");
    if (!["geo_leave", "geo_arrive", "lowbat", "sos"].includes(type)) throw new HttpError(400, "bad_type", "type tidak dikenal");
    if (type === "sos") await (await import("./security.js")).rateLimit(env, "uid:sos:" + who.uid, 6, 60);
    const nm = cleanText(b.who, 30) || "Anggota", place = cleanText(b.placeName, 30) || "suatu tempat";
    const atMs = isNum(+b.atMs) && Math.abs(Date.now() - +b.atMs) < 86400000 ? +b.atMs : Date.now();
    const lat = b.lat == null ? null : +b.lat, lng = b.lng == null ? null : +b.lng;
    if ((lat !== null && !validLat(lat)) || (lng !== null && !validLng(lng))) throw new HttpError(400, "bad_coord", "koordinat di luar batas");
    const bat = Math.max(0, Math.min(100, Math.round(+b.battery || 0)));
    const map = lat !== null && lng !== null ? ` https://maps.google.com/?q=${lat.toFixed(5)},${lng.toFixed(5)}` : "";
    const t = hhmm(env, atMs);
    // v4.2.5: geofence keluar/tiba kini dikirim OTOMATIS oleh server (evaluateGeofences). Klien lama (cache) yang masih memanggil jalur ini
    // untuk kejadian yang sama dalam 5 menit dijawab "deduped" (telegram:true agar klien tidak mengirim Telegram sendiri) -> tidak ada pesan ganda.
    if (type === "geo_leave" || type === "geo_arrive") {
      try {
        await ensureGeoSchema(env);
        const col = type === "geo_leave" ? "last_exit_alert_at" : "last_enter_alert_at";
        const dupQ = () => env.DB.prepare(`SELECT 1 AS x FROM geofence_state g JOIN places p ON p.fid=g.fid AND p.id=g.geofence_id WHERE g.fid=? AND p.name=? AND lower(COALESCE(g.entity_name,''))=lower(?) AND g.${col} > ? LIMIT 1`)
          .bind(who.fid, place.slice(0, 24), nm, Date.now() - 300000).first();
        let dup = await dupQ();
        if (!dup) { await new Promise((r) => setTimeout(r, 1200)); dup = await dupQ(); }   // APK/klien lama mengirim laporan lokasi lalu /api/notify hampir bersamaan: beri waktu evaluator server mengklaim transisi
        if (dup) return reply(env, req, { ok: true, deduped: true, push: { targets: 0, sent: 0 }, telegram: true, fcm: fcmReady(env) });
      } catch (e) { /* tabel belum ada: lanjut jalur lama */ }
    }
    let title, body;
    if (type === "geo_leave") { title = "🚨 Keluar area"; body = `🚨 ${nm} baru saja KELUAR dari area ${place} pada pukul ${t}`; }
    else if (type === "geo_arrive") { title = "📍 Tiba"; body = `📍 ${nm} telah TIBA di ${place} pada pukul ${t}`; }
    else if (type === "lowbat") { title = "🪫 Baterai lemah"; body = `🪫 Baterai ${nm} tinggal ${bat}%.${lat !== null ? " Lokasi terakhir:" + map : ""}`; }
    else { title = `🆘 SOS dari ${nm}!`; body = "Ketuk untuk melihat lokasi dan membantu."; }

    let push = { targets: 0, sent: 0 };
    if (fcmReady(env)) {
      const data = { type, name: nm, senderId: who.uid, title, body, lat: lat ?? "", lng: lng ?? "", at: atMs, tag: type + "-" + who.uid };
      push = await broadcast(env, who.fid, data, type === "sos"
        ? { exclude: [who.uid], ttl: 120 }                                             // SOS: data-only -> alarm layar-penuh dirakit di AppMessagingService
        : { exclude: [who.uid], ttl: 600, notification: { title, body }, channel: "family_alerts", tag: type + "-" + who.uid });
    }
    const tg = (b.noTelegram === true && type !== "sos") ? false : await telegram(env, (type === "sos" ? "🆘 " + body + " (" + nm + ")" : body) + (type === "sos" ? map : ""));
    if (type === "sos") await audit(env, req, who, "sos", who.fid, { name: nm, lat, lng, push });
    return reply(env, req, { ok: true, push, telegram: tg, fcm: fcmReady(env) });
  });
}

// ---------- POST /api/ping : tombol "Minta update" (silent push) ----------
export function handlePing(req, env, ctx) {
  return guarded(env, req, ctx, { name: "ping", uidLimit: 8 }, async (who) => {
    let b; try { b = JSON.parse(await req.text()); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    const target = String(b.targetId || ""); if (!UID_RE.test(target)) throw new HttpError(400, "bad_target", "targetId tidak valid");
    if (!fcmReady(env)) return reply(env, req, { ok: true, push: false, reason: "fcm_off" });
    const r = await sendToMember(env, who.fid, target, { type: "ping", by: cleanText(b.by, 30) || "Anggota", at: Date.now() }, { ttl: 60 });
    return reply(env, req, { ok: true, push: r.sent > 0, ...r });
  });
}

// =====================================================================================
// v4.2.5 — MESIN GEOFENCE REAL-TIME (server/latar belakang)
//   Dipanggil: (a) handleFamilyLocation (family.js) tiap titik GPS anggota masuk, termasuk dari FamilyLocationService.java;
//              (b) iopTick (iopgps.js) tiap Cron menarik posisi motor dari IOPGPS (vehicleGeofenceTick).
//   State per (fid, entity_id, geofence_id) di D1 tabel geofence_state: inside, kandidat konfirmasi, waktu alert terakhir.
//   Alert HANYA saat transisi inside -> outside (KELUAR) atau outside -> inside (TIBA); selama masih di luar tidak ada alert berulang.
//   Transisi "diklaim" lewat UPDATE ... WHERE inside=<lama> (atomik): dua permintaan paralel tidak mengirim ganda.
//   Kirim langsung dari Worker: Telegram Bot API + Web Push VAPID (+ FCM native), tanpa menunggu PWA dibuka.
// =====================================================================================
const EXIT_CONFIRM_MS = 90000;                               // keluar harus bertahan >= 90 dtk ATAU 2 polling beruntun
const GEO_MAX_ACC_M = 100;                                   // fix lebih buruk dari ini diabaikan (bukan bukti keluar)
const geoNum = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : d; };
const exitCooldownMs = (env) => Math.max(600, geoNum(env.GEO_REALERT_SEC, 600)) * 1000;        // jeda minimum >= 10 menit per area (KELUAR dan TIBA berbagi jeda) agar tidak spam
const enterCooldownMs = (env) => Math.max(600, geoNum(env.GEO_ENTER_REALERT_SEC, 600)) * 1000;  // jeda minimum >= 10 menit per area
const confirmN = (env) => Math.max(1, Math.min(5, Math.round(geoNum(env.GEO_CONFIRM_N, 1))));   // 1 = langsung (real-time); naikkan bila GPS sering meloncat

let geoReady = false;
export async function ensureGeoSchema(env) {
  if (geoReady || !env.DB) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS geofence_state (fid TEXT NOT NULL, entity_id TEXT NOT NULL, geofence_id TEXT NOT NULL, entity_kind TEXT, entity_name TEXT, inside INTEGER NOT NULL, cand INTEGER, cand_n INTEGER NOT NULL DEFAULT 0, cand_since INTEGER NOT NULL DEFAULT 0, last_change_at INTEGER NOT NULL DEFAULT 0, last_exit_alert_at INTEGER NOT NULL DEFAULT 0, last_enter_alert_at INTEGER NOT NULL DEFAULT 0, last_alert_at INTEGER NOT NULL DEFAULT 0, last_lat REAL, last_lng REAL, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (fid, entity_id, geofence_id))").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_gfs_entity ON geofence_state(fid, entity_id)").run();
  try {                                                       // tabel places lama belum punya kolom active (migrasi 0011 menambahkannya; ini cadangan otomatis)
    const cols = ((await env.DB.prepare("PRAGMA table_info(places)").all()).results) || [];
    if (cols.length && !cols.some((c) => c.name === "active")) await env.DB.prepare("ALTER TABLE places ADD COLUMN active INTEGER NOT NULL DEFAULT 1").run();
  } catch (e) { console.error("geo schema active", e && e.message); }
  geoReady = true;
}

const gfMem = new Map();                                      // fid -> { at, list } (lingkaran aktif, cache 15 dtk: perubahan dari UI berlaku < 15 dtk)
export function flushGeoCache(fid) { if (fid) gfMem.delete(fid); else gfMem.clear(); }
async function activePlaces(env, fid) {
  const hit = gfMem.get(fid);
  if (hit && Date.now() - hit.at < 15000) return hit.list;
  const list = (((await env.DB.prepare("SELECT id,name,icon,lat,lng,radius FROM places WHERE fid=? AND COALESCE(active,1)=1").bind(fid).all()).results) || []).filter((p) => validLat(p.lat) && validLng(p.lng));
  if (gfMem.size > 100) gfMem.clear();
  gfMem.set(fid, { at: Date.now(), list });
  return list;
}

// Teks + kirim: Telegram || Web Push || FCM, paralel; satu kanal gagal tidak menahan yang lain.
async function dispatchGeo(env, ent, pl, nowIn, dist, at) {
  const t = hhmm(env, at), name = ent.name || "Anggota", type = nowIn ? "geo_arrive" : "geo_leave";
  const title = nowIn ? "📍 Tiba" : "🚨 Keluar area";
  const body = nowIn ? `📍 ${name} telah TIBA di ${pl.name} pada pukul ${t}` : `🚨 ${name} baru saja KELUAR dari area ${pl.name} pada pukul ${t}`;
  const map = `https://maps.google.com/?q=${ent.lat.toFixed(6)},${ent.lng.toFixed(6)}`;
  const tag = ("geo-" + ent.entityId + "-" + pl.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  const tgText = body + (nowIn ? "" : `\nJarak ±${Math.round(dist)} m dari pusat area (radius ${pl.radius} m)`) + "\n" + map;
  const payload = { kind: "geofence", sub: nowIn ? "enter" : "leave", title, body, lat: ent.lat, lon: ent.lng, ts: at, tag, url: `./?geo=1&lat=${ent.lat}&lon=${ent.lng}`, source: ent.kind };
  const wopt = { urgency: "high", ttl: 3600 };
  const jobs = {
    tg: telegram(env, tgText, { detail: true, buttons: [[{ text: "🗺️ Buka Peta", url: map }]] }),
    web: ent.email ? pushExceptEmail(env, ent.email, payload, wopt) : pushAll(env, payload, wopt),         // anggota yang berpindah tidak dialarm oleh perpindahannya sendiri
    fcm: fcmReady(env) ? broadcast(env, ent.fid, { type, name, senderId: ent.uid || ent.entityId, title, body, lat: ent.lat, lng: ent.lng, at, tag },
      { ttl: 600, notification: { title, body }, channel: "family_alerts", tag, exclude: ent.uid ? [ent.uid] : [] }) : Promise.resolve(null),
  };
  const keys = Object.keys(jobs), rs = await Promise.allSettled(keys.map((k) => jobs[k])), out = {};
  keys.forEach((k, i) => { out[k] = rs[i].status === "fulfilled" ? rs[i].value : { error: String(rs[i].reason && rs[i].reason.message || rs[i].reason).slice(0, 80) }; });
  console.log("geofence", JSON.stringify({ type, entity: ent.entityId, place: pl.id, tg: !!(out.tg && out.tg.ok), web: out.web && out.web.sent, fcm: out.fcm && out.fcm.sent }));
  return out;
}

/**
 * ent = { fid, entityId, kind: "family" | "vehicle", name, uid?, email?, lat, lng, acc?, at? }
 * Mengembalikan { checked, events: [{ place, type, alerted }] }. Tidak pernah melempar ke pemanggil cron (galat dicatat).
 */
export async function evaluateGeofences(env, ent) {
  const res = { checked: 0, events: [] };
  try {
    if (!env.DB || !FID_RE.test(String(ent.fid || "")) || !validLat(ent.lat) || !validLng(ent.lng) || (!ent.lat && !ent.lng)) return res;
    const acc = Math.max(0, Math.min(5000, Number(ent.acc) || 0)), now = Date.now(), at = Number(ent.at) > 0 ? Number(ent.at) : now;
    if (acc > GEO_MAX_ACC_M) return res;
    {                                                         // saring lompatan / fix buruk; titik parkir dikunci (gpsfix.js) supaya tidak ada alarm keluar palsu
      const sm = smoothFix(String(ent.entityId), { lat: ent.lat, lng: ent.lng, acc, ts: at, speedKmh: ent.speedKmh });
      if (sm && HARD_REJECT.includes(sm.rejected)) return res;
      if (sm) ent = { ...ent, lat: sm.lat, lng: sm.lng };
    }
    await ensureGeoSchema(env);
    const places = await activePlaces(env, ent.fid);
    if (!places.length) return res;
    const states = new Map((((await env.DB.prepare("SELECT geofence_id,inside,cand,cand_n,cand_since,last_exit_alert_at,last_enter_alert_at,last_alert_at FROM geofence_state WHERE fid=? AND entity_id=?").bind(ent.fid, ent.entityId).all()).results) || []).map((r) => [r.geofence_id, r]));
    const writes = [], pending = [], need = confirmN(env);
    for (const pl of places) {
      res.checked++;
      const s = states.get(pl.id), d = haversineM({ lat: ent.lat, lng: ent.lng }, pl), was = s ? !!s.inside : null;
      // Histeresis: sudah di dalam -> baru dianggap keluar bila melewati radius + max(80 m, akurasi); di luar -> masuk saat <= radius.
      const exitAt = pl.radius + Math.max(80, Math.min(acc, 150));
      const nowIn = was ? d <= exitAt : d <= pl.radius;
      if (was === null) {                                      // pertama kali: catat posisi awal SAJA (tanpa notifikasi)
        writes.push(env.DB.prepare("INSERT OR IGNORE INTO geofence_state(fid,entity_id,geofence_id,entity_kind,entity_name,inside,last_change_at,last_lat,last_lng,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .bind(ent.fid, ent.entityId, pl.id, ent.kind, cleanText(ent.name, 30), nowIn ? 1 : 0, at, ent.lat, ent.lng, now));
        continue;
      }
      if (nowIn === was) {
        if (s.cand_n) writes.push(env.DB.prepare("UPDATE geofence_state SET cand=NULL,cand_n=0,cand_since=0 WHERE fid=? AND entity_id=? AND geofence_id=?").bind(ent.fid, ent.entityId, pl.id));
        continue;
      }
      const n = (s.cand === (nowIn ? 1 : 0) ? s.cand_n : 0) + 1;
      const candSince = n === 1 ? now : (Number(s.cand_since) || now);
      const exitHold = !nowIn && !(n >= 2 || now - candSince >= EXIT_CONFIRM_MS);      // KELUAR: 2 polling beruntun atau bertahan >= 90 dtk
      if (n < need || exitHold) {                              // belum terkonfirmasi
        writes.push(env.DB.prepare("UPDATE geofence_state SET cand=?,cand_n=?,cand_since=? WHERE fid=? AND entity_id=? AND geofence_id=?").bind(nowIn ? 1 : 0, n, n === 1 ? now : s.cand_since, ent.fid, ent.entityId, pl.id));
        continue;
      }
      pending.push({ pl, nowIn, was, d, s });
    }
    if (writes.length) await env.DB.batch(writes);
    const jobs = [];
    for (const { pl, nowIn, was, d, s } of pending) {
      const lastAlert = Math.max(Number(s.last_exit_alert_at) || 0, Number(s.last_enter_alert_at) || 0, Number(s.last_alert_at) || 0), cool = nowIn ? enterCooldownMs(env) : exitCooldownMs(env);
      let send = now - lastAlert >= cool;                      // anti-spam per AREA: dalam masa jeda state tetap berubah, tetapi alert ditahan
      let quiet = null;
      if (send && !nowIn && ent.kind === "vehicle") {          // motor keluar area bareng HP keluarga tepercaya = aman: log tenang, bukan alarm
        const tc = await trustedNear(env, ent.lat, ent.lng, now);
        if (tc.ok) { send = false; quiet = "accompanied:" + tc.who; console.log("geofence quiet", JSON.stringify({ entity: ent.entityId, place: pl.id, who: tc.who, distM: tc.distM })); }
      }
      const col = nowIn ? "last_enter_alert_at" : "last_exit_alert_at";
      const claim = await env.DB.prepare(`UPDATE geofence_state SET inside=?,cand=NULL,cand_n=0,cand_since=0,last_change_at=?,last_lat=?,last_lng=?,entity_name=?,updated_at=?${send ? `,${col}=?,last_alert_at=?` : ""} WHERE fid=? AND entity_id=? AND geofence_id=? AND inside=?`)
        .bind(...[nowIn ? 1 : 0, at, ent.lat, ent.lng, cleanText(ent.name, 30), now, ...(send ? [now, now] : []), ent.fid, ent.entityId, pl.id, was ? 1 : 0]).run();
      if (!(claim && claim.meta && claim.meta.changes > 0)) continue;   // permintaan lain sudah mengklaim transisi ini
      res.events.push({ place: pl.name, type: nowIn ? "arrive" : "leave", alerted: send, quiet });
      if (send) jobs.push(dispatchGeo(env, ent, pl, nowIn, d, at).catch((e) => console.error("geofence dispatch", e && e.message)));
    }
    if (jobs.length) await Promise.all(jobs);
  } catch (e) { console.error("evaluateGeofences", e && e.message); }
  return res;
}

// Motor GS10G: dipanggil iopTick setiap Cron menarik posisi segar dari IOPGPS. Semua keluarga yang punya lingkaran aktif dievaluasi.
export async function vehicleGeofenceTick(env, st) {
  if (!env.DB || !st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return null;
  await ensureGeoSchema(env);
  const fids = ((await env.DB.prepare("SELECT DISTINCT fid FROM places WHERE COALESCE(active,1)=1").all().catch(() => ({ results: [] }))).results || []).map((r) => r.fid).filter((f) => FID_RE.test(f));
  const name = cleanText(env.TRACKER_NAME, 20) || "Motor", at = st.gpsMs || st.serverMs || Date.now(), out = [];
  for (const fid of fids) out.push(await evaluateGeofences(env, { fid, entityId: TRACKER_ID, kind: "vehicle", name, lat: st.lat, lng: st.lng, acc: 0, at: Math.min(at, Date.now()) }));
  return out;
}

// ---------- Cron: waktu diam persisten (geofence motor kini di vehicleGeofenceTick, dipanggil iopTick) ----------
export async function trackerTick(env) {
  if (!env.DB) return;
  const now = Date.now();
  const row = await env.DB.prepare("SELECT t,lat,lon,speed FROM positions ORDER BY t DESC LIMIT 1").first().catch(() => null);
  if (!row || now - row.t > 10 * 60000) return;
  const cur = { lat: row.lat, lng: row.lon }, kmh = Number(row.speed) || 0;

  // 1) stationarySince: TIDAK direset oleh ping/heartbeat selama masih <= 40 m dari titik diam
  let st = (await kvGet(env, "trk_stationary")) || null;
  if (!st) st = { lat: cur.lat, lng: cur.lng, since: row.t, moveN: 0 };
  else {
    const d = haversineM(st, cur);
    if (d > STILL_RADIUS_M) st = { lat: cur.lat, lng: cur.lng, since: row.t, moveN: 0 };
    else if (kmh >= MOVE_SPEED_KMH) { st.moveN = (st.moveN || 0) + 1; if (st.moveN >= 2) st = { lat: cur.lat, lng: cur.lng, since: row.t, moveN: 0 }; }
    else st.moveN = 0;
  }
  st.lastT = row.t; st.moving = kmh >= MOVE_SPEED_KMH;
  await kvSet(env, "trk_stationary", st);

  // 2) geofence motor: dipindah ke vehicleGeofenceTick() yang dipanggil iopTick tepat setelah posisi segar ditarik dari IOPGPS (real-time, state di geofence_state).
}

export async function pruneOld(env) {
  if (!env.DB) return;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM audit_log WHERE at < ?").bind(now - 90 * 86400000),
    env.DB.prepare("DELETE FROM rate_limit WHERE w < ?").bind(Math.floor(now / 1000) - 86400),
  ]).catch(() => {});
  // tabel hardening v3 (boleh belum ada: galat diabaikan)
  await env.DB.batch([
    env.DB.prepare("DELETE FROM security_audit_logs WHERE created_at < ?").bind(now - 180 * 86400000),
    env.DB.prepare("DELETE FROM used_totp_codes WHERE used_at < ?").bind(now - 86400000),
    env.DB.prepare("DELETE FROM rate_limits WHERE blocked_until < ? AND window_start < ?").bind(now, Math.floor(now / 60000) - 1440),
    env.DB.prepare("DELETE FROM family_locations WHERE last_seen_at < ?").bind(now - 30 * 86400000),
  ]).catch(() => {});
}

// ---------- Tambahkan stationarySince ke /pos dan /api/sync tanpa mengubah index.js ----------
export async function decoratePos(env, res, path) {
  try {
    if (!res.ok || !env.DB || !/json/i.test(res.headers.get("content-type") || "")) return res;
    const st = await kvGet(env, "trk_stationary"); if (!st) return res;
    const j = await res.clone().json();
    const target = path === "/pos" ? j : j && j.pos;
    if (!target || typeof target !== "object") return res;
    target.stationarySince = st.since; target.stationaryLat = st.lat; target.stationaryLng = st.lng; target.stationaryMoving = !!st.moving;
    const h = new Headers(res.headers); h.delete("content-length");
    return new Response(JSON.stringify(j), { status: res.status, headers: h });
  } catch (e) { return res; }
}

// =====================================================================================
// Smart Watchdog KRL/LRT — data spasial & verifikasi jalur (dipakai smart.js watchdogTick)
//   Filter 1: titik awal akselerasi <= 150 m dari stasiun (nearestStation)
//   Filter 2: posisi <= 75 m dari segmen rel antar-stasiun (railSnap, jarak tegak lurus ke segmen, dihitung dengan Haversine)
// CATATAN: koordinat di bawah adalah titik tengah stasiun (akurasi praktis puluhan meter). Verifikasi/rapikan di lapangan atau OSM bila ada stasiun
//   yang sering gagal terdeteksi; urutan elemen = urutan stasiun sepanjang jalur (garis rel dianggap lurus antar-stasiun berurutan).
// =====================================================================================
export const RAIL_LINES = [
  { key: "krl", name: "KRL Commuter Line Bogor–Jakarta Kota", stations: [
    { name: "Bogor", lat: -6.5948, lng: 106.7905 }, { name: "Cilebut", lat: -6.5308, lng: 106.8002 }, { name: "Bojonggede", lat: -6.4930, lng: 106.7952 },
    { name: "Citayam", lat: -6.4488, lng: 106.8024 }, { name: "Depok", lat: -6.4049, lng: 106.8184 }, { name: "Depok Baru", lat: -6.3919, lng: 106.8213 },
    { name: "Pondok Cina", lat: -6.3692, lng: 106.8323 }, { name: "Universitas Indonesia", lat: -6.3607, lng: 106.8317 }, { name: "Universitas Pancasila", lat: -6.3412, lng: 106.8344 },
    { name: "Lenteng Agung", lat: -6.3305, lng: 106.8353 }, { name: "Tanjung Barat", lat: -6.3086, lng: 106.8388 }, { name: "Pasar Minggu", lat: -6.2845, lng: 106.8445 },
    { name: "Pasar Minggu Baru", lat: -6.2618, lng: 106.8517 }, { name: "Duren Kalibata", lat: -6.2552, lng: 106.8550 }, { name: "Cawang", lat: -6.2428, lng: 106.8586 },
    { name: "Tebet", lat: -6.2263, lng: 106.8587 }, { name: "Manggarai", lat: -6.2099, lng: 106.8502 }, { name: "Cikini", lat: -6.1983, lng: 106.8417 },
    { name: "Gondangdia", lat: -6.1859, lng: 106.8396 }, { name: "Juanda", lat: -6.1667, lng: 106.8303 }, { name: "Sawah Besar", lat: -6.1604, lng: 106.8275 },
    { name: "Mangga Besar", lat: -6.1503, lng: 106.8267 }, { name: "Jayakarta", lat: -6.1414, lng: 106.8232 }, { name: "Jakarta Kota", lat: -6.1376, lng: 106.8147 },
  ] },
  { key: "lrt", name: "LRT Jabodebek", stations: [
    { name: "LRT Cawang", lat: -6.2458, lng: 106.8712 }, { name: "LRT Pancoran", lat: -6.2436, lng: 106.8452 }, { name: "LRT Kuningan", lat: -6.2339, lng: 106.8330 },
    { name: "LRT Rasuna Said", lat: -6.2247, lng: 106.8310 }, { name: "LRT Setiabudi", lat: -6.2150, lng: 106.8240 }, { name: "LRT Dukuh Atas", lat: -6.2010, lng: 106.8225 },
  ] },
];
const RAIL_STATIONS = RAIL_LINES.flatMap((l) => l.stations.map((s) => ({ ...s, line: l.key })));

/** Stasiun terdekat dalam radius maxM (meter) atau null. Mengembalikan { name, line, dM }. */
export function nearestStation(lat, lng, maxM) {
  if (!validLat(lat) || !validLng(lng)) return null;
  let best = null;
  for (const s of RAIL_STATIONS) { const d = haversineM({ lat, lng }, s); if (d <= maxM && (!best || d < best.dM)) best = { name: s.name, line: s.line, dM: d }; }
  return best;
}
/** Jarak tegak lurus titik p ke SEGMEN a–b (meter). Proyeksi planar lokal (akurat untuk segmen < ~10 km), jaraknya diukur dengan Haversine; t dijepit 0..1 (ujung segmen = jarak ke stasiun). */
export function crossTrackM(p, a, b) {
  const k = Math.cos((a.lat * Math.PI) / 180), ax = a.lng * k, bx = b.lng * k, px = p.lng * k;
  const dx = bx - ax, dy = b.lat - a.lat, L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (p.lat - a.lat) * dy) / L2)) : 0;
  return haversineM(p, { lat: a.lat + t * dy, lng: a.lng + t * (b.lng - a.lng) });
}
/** Jarak minimum titik ke seluruh jalur rel (semua segmen KRL & LRT). Mengembalikan { dM, line, seg: "A–B" } atau null. */
export function railSnap(lat, lng) {
  if (!validLat(lat) || !validLng(lng)) return null;
  let best = null;
  for (const l of RAIL_LINES) for (let i = 0; i + 1 < l.stations.length; i++) {
    const d = crossTrackM({ lat, lng }, l.stations[i], l.stations[i + 1]);
    if (!best || d < best.dM) best = { dM: d, line: l.key, seg: l.stations[i].name + "–" + l.stations[i + 1].name };
  }
  return best;
}
