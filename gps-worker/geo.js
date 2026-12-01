// =====================================================================================
// geo.js — Tempat/geofence untuk GPS tracker (cron), push keluarga (/api/notify, /api/ping),
//          sinkron daftar Tempat (/api/places/sync), dan waktu diam persisten motor (stationarySince).
// Semua endpoint: Firebase ID token + anggota keluarga + rate limit + audit (lihat security.js).
// =====================================================================================
import { guarded, reply, HttpError, FID_RE, UID_RE, cleanText, validLat, validLng, isNum, haversineM, audit, securityAudit } from "./security.js";
import { fcmReady, broadcast, sendToMember } from "./fcm.js";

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
export function handlePlacesSync(req, env, ctx) {
  return guarded(env, req, ctx, { name: "places", uidLimit: 10 }, async (who) => {
    if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
    const raw = await req.text(); if (raw.length > 20000) throw new HttpError(413, "too_big", "terlalu besar");
    let b; try { b = JSON.parse(raw); } catch (e) { throw new HttpError(400, "bad_json", "JSON rusak"); }
    if (!Array.isArray(b.places) || b.places.length > 60) throw new HttpError(400, "bad_places", "maksimal 60 tempat");
    const rows = [];
    for (const p of b.places) {
      const id = String(p.id || ""); if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
      const lat = +p.lat, lng = +p.lng, radius = Math.round(+p.radius);
      if (!validLat(lat) || !validLng(lng) || !isNum(radius) || radius < 30 || radius > 2000) continue;
      rows.push({ id, name: cleanText(p.name, 24) || "Tempat", icon: cleanText(p.icon, 4), lat, lng, radius });
    }
    const st = [env.DB.prepare("DELETE FROM places WHERE fid=?").bind(who.fid)];
    for (const r of rows) st.push(env.DB.prepare("INSERT INTO places(fid,id,name,icon,lat,lng,radius) VALUES(?,?,?,?,?,?,?)").bind(who.fid, r.id, r.name, r.icon, r.lat, r.lng, r.radius));
    st.push(env.DB.prepare("DELETE FROM geo_state WHERE fid=? AND place_id NOT IN (SELECT id FROM places WHERE fid=?)").bind(who.fid, who.fid));
    await env.DB.batch(st);
    await audit(env, req, who, "places_sync", who.fid, { count: rows.length, names: rows.map((r) => r.name).slice(0, 20) });
    return reply(env, req, { ok: true, count: rows.length });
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

// ---------- Cron: waktu diam persisten + geofence untuk GPS tracker (motor) ----------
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

  // 2) geofence
  const fids = ((await env.DB.prepare("SELECT DISTINCT fid FROM places").all().catch(() => ({ results: [] }))).results || []).map((r) => r.fid).filter((f) => FID_RE.test(f));
  const name = cleanText(env.TRACKER_NAME, 20) || "Motor";
  for (const fid of fids) {
    const places = (await env.DB.prepare("SELECT id,name,icon,lat,lng,radius FROM places WHERE fid=?").bind(fid).all()).results || [];
    for (const pl of places) {
      const s = await env.DB.prepare("SELECT inside,cand,cand_n,cand_since FROM geo_state WHERE fid=? AND unit=? AND place_id=?").bind(fid, TRACKER_ID, pl.id).first();
      const d = haversineM(cur, pl), was = s ? !!s.inside : null;
      const nowIn = was ? d <= pl.radius * 1.15 : d <= pl.radius;
      if (was === null) { await env.DB.prepare("INSERT INTO geo_state(fid,unit,place_id,inside,cand,cand_n,cand_since) VALUES(?,?,?,?,NULL,0,0)").bind(fid, TRACKER_ID, pl.id, nowIn ? 1 : 0).run(); continue; }
      if (nowIn === was) { if (s.cand_n) await env.DB.prepare("UPDATE geo_state SET cand=NULL,cand_n=0,cand_since=0 WHERE fid=? AND unit=? AND place_id=?").bind(fid, TRACKER_ID, pl.id).run(); continue; }
      const n = (s.cand === (nowIn ? 1 : 0) ? s.cand_n : 0) + 1, since = n === 1 ? now : s.cand_since;
      if (n >= CONFIRM_N && now - since >= CONFIRM_MS) {
        await env.DB.prepare("UPDATE geo_state SET inside=?,cand=NULL,cand_n=0,cand_since=0 WHERE fid=? AND unit=? AND place_id=?").bind(nowIn ? 1 : 0, fid, TRACKER_ID, pl.id).run();
        const t = hhmm(env, now);
        const body = nowIn ? `📍 ${name} telah TIBA di ${pl.name} pada pukul ${t}` : `🚨 ${name} baru saja KELUAR dari area ${pl.name} pada pukul ${t}`;
        const type = nowIn ? "geo_arrive" : "geo_leave";
        if (fcmReady(env)) await broadcast(env, fid, { type, name, senderId: TRACKER_ID, title: nowIn ? "📍 Tiba" : "🚨 Keluar area", body, lat: cur.lat, lng: cur.lng, at: now, tag: type + "-" + TRACKER_ID + "-" + pl.id },
          { ttl: 600, notification: { title: nowIn ? "📍 Tiba" : "🚨 Keluar area", body }, channel: "family_alerts", tag: type + "-" + TRACKER_ID }).catch((e) => console.error("fcm", e && e.message));
        await telegram(env, body);
      } else {
        await env.DB.prepare("UPDATE geo_state SET cand=?,cand_n=?,cand_since=? WHERE fid=? AND unit=? AND place_id=?").bind(nowIn ? 1 : 0, n, since, fid, TRACKER_ID, pl.id).run();
      }
    }
  }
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
