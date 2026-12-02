// =====================================================================================
// sos.js — jalur SOS terpadu (unified SOS pipeline) untuk DUA sumber yang diperlakukan identik:
//   "HP_KELUARGA" : tombol SOS di HP anggota keluarga  (POST /api/family/sos, lihat family.js)
//   "GPS_GS10G"   : tombol SOS fisik / cabut aki / getar parkir di tracker GS10G (Cron iopgps.js -> notifyAlarm)
// Satu fungsi fanout(): Telegram (HTML + tombol) || Web Push || FCM prioritas tinggi || push APK || dokumen Firestore active_sos,
// semuanya PARALEL dengan Promise.allSettled; satu kanal gagal tidak menahan yang lain. Hasil ringkas dicatat ke sos_dispatch_log.
// =====================================================================================
import { telegram, telegramConfig } from "./geo.js";
import { pushAll, pushEmail, pushExcept, pushNativeSos } from "./index.js";
import { fcmReady, broadcast, setActiveSos } from "./fcm.js";

export const SOURCE_LABEL = { HP_KELUARGA: "HP Anggota Keluarga", GPS_GS10G: "Motor GS10G" };
// Teks sumber: HP anggota -> "HP <Nama>"; GPS tracker -> nama unit. SOS HP tidak pernah memakai label kendaraan.
export const sourceText = (ev) => ev.source === "HP_KELUARGA" ? "HP " + (ev.name || "Anggota") : (SOURCE_LABEL[ev.source] || ev.source) + (ev.name ? " — " + ev.name : "");
// v4.2.6: dua jalur SOS TERPISAH. family_hp = tombol SOS di HP anggota (pengirim TIDAK pernah dialarm); vehicle_gps = alarm SOS hardware tracker GS10G (seluruh keluarga).
export const SOURCE_TYPE = { HP_KELUARGA: "family_hp", GPS_GS10G: "vehicle_gps" };
export const sourceTypeOf = (ev) => SOURCE_TYPE[ev.source] || (ev.source === "family_hp" || ev.source === "vehicle_gps" ? ev.source : "vehicle_gps");
const sosOrigin = (ev) => ev.source === "HP_KELUARGA" ? "family_sos" : "vehicle_sos";
const esc = (v) => String(v === undefined || v === null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const hasPos = (a) => Number.isFinite(a.lat) && Number.isFinite(a.lng) && (a.lat || a.lng);
const wib = (env, ms) => new Date(ms + (Number(env.TIMEZONE) || 7) * 3600000).toISOString().slice(0, 19).replace("T", " ");
const appOrigin = (env) => String(env.ALLOW_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "");

// ev: { id, source, kind, title, name, alarmMs, lat, lng, addr, speed, acc, test }
export function sosTelegramMessage(env, ev) {
  const pos = hasPos(ev), link = pos ? `https://maps.google.com/?q=${ev.lat.toFixed(6)},${ev.lng.toFixed(6)}` : "";
  const lines = [
    `${ev.test ? "🧪 <b>UJI SIMULASI</b> — " : ""}🆘🚨 <b>${esc(ev.title || "DARURAT SOS")}</b>`,
    `📡 Sumber: <b>${esc(sourceText(ev))}</b>`,
    `⚠️ Jenis Alarm: <b>${esc(ev.kindLabel || ev.title || "SOS")}</b>`,
    `🕒 ${esc(wib(env, ev.alarmMs))} WIB`,
  ];
  if (Number.isFinite(ev.speed) || typeof ev.acc === "boolean") lines.push(`🏍️ ${Number.isFinite(ev.speed) ? "Kecepatan " + Math.round(ev.speed) + " km/jam" : ""}${typeof ev.acc === "boolean" ? (Number.isFinite(ev.speed) ? " • " : "") + "ACC " + (ev.acc ? "ON" : "OFF") : ""}`);
  if (Number.isFinite(ev.voltage)) lines.push(`🔋 Voltase Aki: ${ev.voltage.toFixed(1)} V`);
  if (ev.addr) lines.push(`📍 ${esc(ev.addr)}`);
  lines.push(pos ? `🧭 ${ev.lat.toFixed(6)}, ${ev.lng.toFixed(6)}\n🗺️ <a href="${link}">${link}</a>` : "🧭 Koordinat belum tersedia");
  const buttons = [], o = appOrigin(env);
  // callback_data (maks 64 byte): dilayani webhook /api/telegram/webhook -> mematikan alarm di semua HP keluarga tanpa membuka aplikasi.
  const row = [{ text: "✅ Konfirmasi Aman", callback_data: ("ack:" + String(ev.id)).slice(0, 62) }];
  if (pos) row.push({ text: "🗺️ Buka Peta", url: link });
  buttons.push(row);
  if (o) buttons.push([{ text: "📱 Buka Aplikasi", url: `${o}/?sos=1&ack=0&alarm_id=${encodeURIComponent(ev.id)}&source=${encodeURIComponent(ev.source || "")}` }]);
  return { text: lines.join("\n"), buttons };
}

// opt: { fids: [familyId...], email (uji: hanya satu pemilik), skipFcm }
export async function fanout(env, ev, opt) {
  opt = opt || {};
  const pos = hasPos(ev), res = { id: ev.id, source: ev.source, at: Date.now() };
  const msg = sosTelegramMessage(env, ev);
  const title = (ev.test ? "🧪 UJI — " : "") + (ev.title || "🆘 SOS DARURAT"), body = `Sumber: ${ev.source === "HP_KELUARGA" ? sourceText(ev) : (SOURCE_LABEL[ev.source] || ev.source)} • ${wib(env, ev.alarmMs).slice(11, 16)}${ev.addr ? "\n" + ev.addr : ""}`;
  const stype = sourceTypeOf(ev), isHp = stype === "family_hp", senderUid = isHp && ev.senderId ? String(ev.senderId) : "", senderDeviceId = isHp && ev.senderDeviceId ? String(ev.senderDeviceId).slice(0, 80) : "";
  const tag = (ev.test ? "sos-test-" : "sos-") + ev.id;
  const url = `./?sos=1&sos_alert=1&alarm_id=${encodeURIComponent(ev.id)}&source=${encodeURIComponent(ev.source || "")}${ev.test ? "&test=1" : ""}${pos ? `&lat=${ev.lat}&lon=${ev.lng}` : ""}`;
  const jobs = {
    telegram: telegram(env, msg.text, { html: true, buttons: msg.buttons, detail: true }),
    web: (() => { const pl = { kind: "sos", sosKind: sosOrigin(ev), sourceType: stype, senderUid, senderDeviceId, title, body, lat: pos ? ev.lat : null, lon: pos ? ev.lng : null, ts: ev.alarmMs, tag, url, alarmId: ev.id, test: !!ev.test, source: ev.source }, o = { urgency: "high", ttl: 6 * 3600 }; if (opt.email) return pushEmail(env, opt.email, pl, o); return isHp && (opt.excludeEmail || opt.excludeEndpoint) ? pushExcept(env, { email: opt.excludeEmail, endpoint: opt.excludeEndpoint }, pl, o) : pushAll(env, pl, o); })(),
  };
  if (!ev.test) {
    const fids = (opt.fids || []).slice(0, 20);
    jobs.fcm = fcmReady(env) ? Promise.all(fids.map((fid) => broadcast(env, fid, { type: "SOS_EMERGENCY", fullScreen: "true", source: ev.source, kind: ev.kind || "sos", name: ev.name || "", sosKind: sosOrigin(ev), sourceType: stype, senderUid, senderDeviceId, senderId: senderUid || "iopgps", title, body, lat: pos ? ev.lat : "", lng: pos ? ev.lng : "", at: ev.alarmMs, tag, alarmId: ev.id }, { ttl: 0, exclude: isHp ? (opt.excludeUids || []).map(String) : [], excludeTokens: isHp ? (opt.excludeTokens || []).map(String) : [] }).catch(() => ({ targets: 0, sent: 0 }))))
      .then((rs) => ({ families: fids.length, targets: rs.reduce((n, r) => n + r.targets, 0), sent: rs.reduce((n, r) => n + r.sent, 0) })) : Promise.resolve({ skipped: "FCM belum dikonfigurasi (FIREBASE_SERVICE_ACCOUNT_JSON; lihat fcmError di /api/health)" });
    jobs.native = pushNativeSos(env, { isSos: true, senderId: ev.source === "HP_KELUARGA" && ev.senderId ? String(ev.senderId) : "", name: ev.source === "HP_KELUARGA" ? sourceText(ev) : (ev.name || SOURCE_LABEL[ev.source]), lat: pos ? ev.lat : NaN, lon: pos ? ev.lng : NaN }, null);
    jobs.firestore = Promise.all(fids.map((fid) => setActiveSos(env, fid, { alarmId: ev.id, source: ev.source, kind: ev.kind, title: ev.title, body, address: ev.addr, lat: pos ? ev.lat : "", lng: pos ? ev.lng : "", name: ev.name, alarmMs: ev.alarmMs, senderId: senderUid, senderUid, senderDeviceId, sourceType: stype, sosKind: sosOrigin(ev) }).catch(() => false))).then((r) => ({ docs: r.filter(Boolean).length }));
  }
  const keys = Object.keys(jobs), out = await Promise.allSettled(keys.map((k) => jobs[k]));
  keys.forEach((k, i) => { res[k] = out[i].status === "fulfilled" ? out[i].value : { error: String(out[i].reason && out[i].reason.message || out[i].reason).slice(0, 100) }; });
  // SOS sungguhan: bila Telegram gagal sementara (timeout / 5xx / 429), ulangi sampai 2x (1,2 dtk dan 3 dtk). Alarm di D1 hanya diproses sekali,
  // jadi tanpa ini satu kegagalan jaringan membuat grup tidak pernah menerima tombol "Konfirmasi Aman". Konfigurasi kosong tidak diulang.
  if (!ev.test && !(res.telegram && res.telegram.ok) && telegramConfig(env).missing.length === 0) {
    for (const wait of [1200, 3000]) {
      await new Promise((r) => setTimeout(r, wait));
      const again = await telegram(env, msg.text, { html: true, buttons: msg.buttons, detail: true }).catch((e) => ({ ok: false, error: String(e && e.message || e).slice(0, 100) }));
      res.telegram = again; res.telegramRetried = (res.telegramRetried || 0) + 1;
      if (again && again.ok) break;
    }
  }
  if (res.telegram && res.telegram.error) res.telegramError = res.telegram.error;
  res.telegramOk = !!(res.telegram && res.telegram.ok);
  const cfg = telegramConfig(env); if (cfg.missing.length) res.telegramError = "Telegram belum bisa mengirim: " + cfg.missing.join(" dan ") + " belum diisi";
  if (!ev.test && env.DB) {
    await env.DB.prepare("INSERT OR REPLACE INTO sos_dispatch_log(alarm_id,source,at,telegram_ok,web_sent,fcm_sent,detail) VALUES(?,?,?,?,?,?,?)")
      .bind(ev.id, ev.source, res.at, res.telegramOk ? 1 : 0, Number(res.web && res.web.sent) || 0, Number(res.fcm && res.fcm.sent) || 0, JSON.stringify({ tg: res.telegramError || null, native: res.native && res.native.error || null }).slice(0, 300)).run().catch(() => {});
  }
  console.log("sos fanout", JSON.stringify({ id: ev.id, source: ev.source, tg: res.telegramOk, web: res.web && res.web.sent, fcm: res.fcm && res.fcm.sent }));
  return res;
}
