// =====================================================================================
// telegram.js — Bot Telegram 2 ARAH untuk motor GS10G + SOS keluarga.
//   POST /api/telegram/webhook   (didaftarkan ke Telegram lewat setWebhook; lihat .github/workflows/deploy-gps-worker.yml)
//
// Perintah chat : /posisi  /aki  /cctv  /status  /geofence  (/start, /help menampilkan daftar)
//   /geofence = lingkaran geofence aktif di D1 + status di dalam/di luar tiap anggota & motor. Notifikasi KELUAR/TIBA-nya sendiri dikirim
//               otomatis oleh geo.js (evaluateGeofences) langsung dari Worker, bukan dari bot ini.
// Tombol inline : "✅ Konfirmasi Aman" (callback_data "ack:<alarmId>") -> tutup alarm di D1 + matikan active_sos Firestore semua keluarga
//                 sehingga sirine di seluruh HP keluarga berhenti serentak.
//
// Keamanan:
//   - Token & chat id dibaca (env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN).trim() dan (env.TELEGRAM_CHAT_ID || env.CHAT_ID).trim() (multi id dipisah koma).
//     Bila kosong, balasan error menyebut NAMA variabel yang kosong.
//   - Header X-Telegram-Bot-Api-Secret-Token dicocokkan dengan env.TELEGRAM_WEBHOOK_SECRET (A-Z a-z 0-9 _ -). Bila secret diisi dan tidak cocok => 403
//     (maks 5 percobaan gagal / menit / IP, lalu 429).
//   - Hanya chat yang ada di TELEGRAM_CHAT_ID yang dilayani (message.chat.id ATAU callback_query.message.chat.id); chat lain diabaikan (tombolnya hanya dijawab agar tidak berputar).
//   - Webhook TIDAK memakai Authorization: Bearer (request datang dari server Telegram); pengamanannya = secret header + allowlist chat id di atas.
//   - Callback "ack:<id>" / "ack_sos" / "confirm_safe" / "sos_ack": answerCallbackQuery SEGERA, lalu tutup alarm (D1 + Firestore active_sos = RESOLVED + FCM SOS_CLEARED),
//     lalu editMessageReplyMarkup -> "✅ Dikonfirmasi Aman oleh <nama>".
//   - GET /api/telegram/setup-webhook (Bearer/Session, pemilik): setWebhook otomatis (+secret_token), ?info=1 = getWebhookInfo.
//   - Tidak ada IMEI / nomor SIM / token di balasan. Update yang sama (update_id) tidak diproses dua kali.
// =====================================================================================
import { telegramConfig, ensureGeoSchema } from "./geo.js";
import { refreshState, dismissEmergency, voltageLevel } from "./iopgps.js";
import { authenticate } from "./index.js";
import { rateLimitMem, HttpError, securityAudit, validLat, validLng, haversineM, corsFor, SEC_HEADERS } from "./security.js";

const esc = (v) => String(v === undefined || v === null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const appOrigin = (env) => String(env.ALLOW_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "");
const unit = (env) => String(env.IOPGPS_NAME || "Motor GS10G").slice(0, 30);
const wib = (env, ms) => new Date(ms + (Number(env.TIMEZONE) || 7) * 3600000).toISOString().slice(0, 16).replace("T", " ");

function safeEq(a, b) {                                  // perbandingan waktu-konstan
  a = String(a || ""); b = String(b || "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

// ---------- panggilan Bot API (selalu ke SATU chat yang bertanya) ----------
async function tg(env, method, payload) {
  const c = telegramConfig(env);
  if (!c.token) return { ok: false, description: "TELEGRAM_BOT_TOKEN (atau BOT_TOKEN) belum diisi" };
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${c.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, signal: ctl.signal, body: JSON.stringify(payload) });
    return await r.json().catch(() => ({ ok: r.ok }));
  } catch (e) { return { ok: false, description: "jaringan/timeout" }; } finally { clearTimeout(to); }
}
const send = (env, chatId, text, extra) => tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...(extra || {}) });

// ---------- tabel deduplikasi update ----------
let tblReady = false;
async function seenUpdate(env, id) {
  if (!env.DB || !Number.isFinite(id)) return false;
  if (!tblReady) { await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_updates (update_id INTEGER PRIMARY KEY, at INTEGER NOT NULL)").run(); tblReady = true; }
  const r = await env.DB.prepare("INSERT OR IGNORE INTO telegram_updates(update_id, at) VALUES(?,?)").bind(id, Date.now()).run();
  if (Math.random() < 0.02) await env.DB.prepare("DELETE FROM telegram_updates WHERE at < ?").bind(Date.now() - 3 * 86400000).run().catch(() => {});
  return !(r && r.meta && r.meta.changes > 0);
}

// ---------- CCTV terdekat (dataset statis ±23 ribu titik di GitHub Pages; diparse sekali per isolate) ----------
let cctvMem = null;
async function loadCctv(env) {
  if (cctvMem && Date.now() - cctvMem.at < 6 * 3600000) return cctvMem.d;
  const o = appOrigin(env);
  if (!o) throw new Error("ALLOW_ORIGIN belum diisi");
  const r = await fetch(o + "/cctv-data.json", { cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const d = await r.json();
  cctvMem = { at: Date.now(), d: { la: d.la, ln: d.ln, t: d.t, k: d.k, s: d.s, u: d.u, n: d.count } };
  return cctvMem.d;
}
export async function nearestCctv(env, lat, lng, radiusM, limit) {
  const d = await loadCctv(env), out = [], dLat = radiusM / 111000, dLng = radiusM / (111000 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));
  for (let i = 0; i < d.n; i++) {
    if (Math.abs(d.la[i] - lat) > dLat || Math.abs(d.ln[i] - lng) > dLng || d.s.charAt(i) === "1") continue;   // "1" = offline
    const m = haversineM({ lat, lng }, { lat: d.la[i], lng: d.ln[i] });
    if (m <= radiusM) out.push({ title: d.t[i], lat: d.la[i], lng: d.ln[i], dist: Math.round(m) });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out.slice(0, limit || 2);
}

// ---------- perintah ----------
const HELP = "🤖 <b>Bot Buku Kas — Motor GS10G</b>\n\n/posisi — lokasi motor terakhir\n/geofence — lingkaran geofence aktif dan posisi anggota/motor\n/aki — tegangan aki motor\n/cctv — 2 CCTV ATCS terdekat (radius 1 km)\n/status — ringkasan lengkap motor\n\nTombol <b>✅ Konfirmasi Aman</b> pada pesan SOS mematikan alarm di semua HP keluarga.";

async function cmdStatus(env, chatId) {
  const st = await refreshState(env, false);
  const lines = [
    `🏍️ <b>${esc(unit(env))}</b> — ${st.online ? "🟢 ONLINE" : "⚪ OFFLINE"}`,
    `🔑 Mesin: ${st.online ? (st.acc ? "Hidup" : "Mati") : "—"}   ⚡ Relay: ${st.relayCut === true ? "⛔ TERPUTUS (Cut-Off)" : st.relayCut === false ? "✅ Normal" : "❔"}`,
    `🔋 Aki: ${st.voltageV !== null && st.voltageV !== undefined ? st.voltageV.toFixed(1) + " V " + voltageLevel(env, st) : "—"}`,
    `🚦 Kecepatan: ${Math.round(st.speed || 0)} km/jam${st.stateDuration ? " • " + (st.motionState ? "jalan " : "parkir ") + esc(st.stateDuration) : ""}`,
    `🛰️ Satelit: ${st.satellites ?? "-"}   📶 4G: ${st.gsmSignal ?? "-"}/4`,
    `🕒 Data: ${st.lastSeenMs ? esc(wib(env, st.lastSeenMs)) + " WIB" : "—"}${st.ageSec !== null && st.ageSec !== undefined ? " (" + st.ageSec + " dtk lalu)" : ""}`,
  ];
  if (env.DB) {
    const e = await env.DB.prepare("SELECT COUNT(*) AS n FROM processed_alarms WHERE emergency=1 AND dismissed_at IS NULL AND alarm_ms > ?").bind(Date.now() - 7 * 86400000).first().catch(() => null);
    lines.push(e && e.n ? `🚨 SOS/alarm aktif: <b>${e.n}</b>` : "✅ Tidak ada alarm darurat aktif");
  }
  return send(env, chatId, lines.join("\n"));
}
async function cmdPosisi(env, chatId) {
  const st = await refreshState(env, false);
  if (!validLat(st.lat) || !validLng(st.lng)) return send(env, chatId, "📍 Posisi motor belum tersedia.");
  const link = `https://maps.google.com/?q=${st.lat.toFixed(6)},${st.lng.toFixed(6)}`;
  await send(env, chatId, `📍 <b>${esc(unit(env))}</b> ${st.online ? "🟢" : "⚪ OFFLINE — posisi terakhir"}\n🧭 ${st.lat.toFixed(6)}, ${st.lng.toFixed(6)}\n🕒 ${st.lastSeenMs ? esc(wib(env, st.lastSeenMs)) + " WIB" : "—"}\n🗺️ <a href="${link}">${link}</a>`);
  return tg(env, "sendLocation", { chat_id: chatId, latitude: st.lat, longitude: st.lng });
}
async function cmdAki(env, chatId) {
  const st = await refreshState(env, false);
  if (st.voltageV === null || st.voltageV === undefined) return send(env, chatId, "🔋 Data tegangan aki belum tersedia dari tracker.");
  const note = !st.online ? "\n⚪ Tracker OFFLINE — nilai terakhir yang diketahui." : st.voltageV === 0 ? "\n🚨 0 V: kabel aki kemungkinan dicabut!" : "";
  return send(env, chatId, `🔋 <b>Aki ${esc(unit(env))}</b>: ${st.voltageV.toFixed(1)} V ${voltageLevel(env, st)}${note}`);
}
async function cmdCctv(env, chatId) {
  const st = await refreshState(env, false);
  if (!validLat(st.lat) || !validLng(st.lng)) return send(env, chatId, "📹 Posisi motor belum tersedia, CCTV terdekat belum bisa dicari.");
  const o = appOrigin(env), open = o ? [[{ text: "📹 Buka CCTV di Aplikasi", url: `${o}/?sos=1&cctv=1&lat=${st.lat}&lon=${st.lng}` }]] : [];
  try {
    const list = await nearestCctv(env, st.lat, st.lng, 1000, 2);
    if (!list.length) return send(env, chatId, "📹 Tidak ada CCTV ATCS aktif dalam radius 1 km dari motor.", open.length ? { reply_markup: { inline_keyboard: open } } : {});
    const rows = list.map((c, i) => `${i + 1}. <b>${esc(c.title)}</b> — ${c.dist} m\n   🗺️ https://maps.google.com/?q=${c.lat},${c.lng}`);
    return send(env, chatId, `📹 <b>CCTV terdekat dari motor</b> (radius 1 km)\n${rows.join("\n")}`, open.length ? { reply_markup: { inline_keyboard: open } } : {});
  } catch (e) {
    return send(env, chatId, "📹 Data CCTV belum bisa dimuat dari server (" + esc(String(e && e.message || e).slice(0, 60)) + "). Buka aplikasi untuk melihat CCTV terdekat.", open.length ? { reply_markup: { inline_keyboard: open } } : {});
  }
}

async function cmdGeofence(env, chatId) {
  if (!env.DB) return send(env, chatId, "⚠️ D1 belum terpasang.");
  await ensureGeoSchema(env);
  const rows = ((await env.DB.prepare("SELECT p.id,p.name,p.radius,COALESCE(p.active,1) AS active,g.entity_name,g.entity_id,g.inside,g.last_change_at FROM places p LEFT JOIN geofence_state g ON g.fid=p.fid AND g.geofence_id=p.id ORDER BY p.fid,p.name,g.entity_name LIMIT 80").all()).results) || [];
  if (!rows.length) return send(env, chatId, "📍 Belum ada lingkaran geofence di server. Tambahkan lewat tab Lokasi di aplikasi (otomatis tersinkron).");
  const out = [], seen = new Set();
  for (const r of rows) {
    if (!seen.has(r.id)) { seen.add(r.id); out.push((r.active ? "🟢 " : "⚪ ") + "<b>" + esc(r.name) + "</b> — radius " + r.radius + " m" + (r.active ? "" : " (nonaktif)")); }
    if (r.entity_id && r.active) out.push("   • " + esc(r.entity_name || r.entity_id) + ": " + (r.inside ? "di dalam" : "di luar") + (r.last_change_at ? " sejak " + wib(env, r.last_change_at).slice(11) : ""));
  }
  return send(env, chatId, "📍 <b>Geofence real-time</b>\n" + out.join("\n"));
}
async function onMessage(env, req, msg) {
  const chatId = String(msg.chat.id), raw = String(msg.text || "").trim();
  const m = raw.match(/^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i);
  if (!m) return;
  const cmd = m[1].toLowerCase();
  try {
    if (cmd === "start" || cmd === "help") return await send(env, chatId, HELP);
    if (cmd === "status") return await cmdStatus(env, chatId);
    if (cmd === "posisi" || cmd === "lokasi") return await cmdPosisi(env, chatId);
    if (cmd === "aki" || cmd === "baterai") return await cmdAki(env, chatId);
    if (cmd === "cctv") return await cmdCctv(env, chatId);
    if (cmd === "geofence" || cmd === "geo") return await cmdGeofence(env, chatId);
    return await send(env, chatId, "Perintah tidak dikenal.\n\n" + HELP);
  } catch (e) {
    console.error("telegram cmd", cmd, e && (e.error || e.message));
    return send(env, chatId, "⚠️ Gagal mengambil data motor: " + esc(String((e && (e.error || e.message)) || "layanan GPS sementara tidak tersedia").slice(0, 120)));
  }
}

// callback_data tombol "Konfirmasi Aman": "ack:<id>" (bawaan sos.js) atau varian "ack_sos…", "confirm_safe…", "sos_ack…" (+ pemisah ":" / "_" / "-" / "|").
const ACK_RE = /^(ack_sos|confirm_safe|sos_ack|ack)(?:[:_|\-\s]+(.*))?$/i;
const ACK_DONE_TEXT = "✅ Status SOS telah dikonfirmasi aman!";
const pressName = (cb) => {
  const f = cb && cb.from || {};
  const n = [f.first_name, f.last_name].filter(Boolean).join(" ") || (f.username ? "@" + f.username : "") || "Telegram";
  return n.replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 28);
};

async function onCallback(env, req, cb) {
  const data = String(cb.data || ""), chatId = String(cb.message && cb.message.chat && cb.message.chat.id || "");
  const m = data.match(ACK_RE);
  if (!m) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id });          // tombol lain / "noop": cukup hentikan animasi berputar
  const id = String(m[2] || "").replace(/[^A-Za-z0-9_:.-]/g, "").slice(0, 60);
  const who = pressName(cb), whoId = String(cb.from && cb.from.id || "");
  // 1) JAWAB DULU (dalam milidetik) supaya tombol berhenti berputar; pekerjaan berat (D1, Firestore, FCM) berjalan setelahnya.
  const answered = tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: ACK_DONE_TEXT });
  // 2) D1 processed_alarms.dismissed_at + Firestore bukukas_shared/{fid}/active_sos/current => status "RESOLVED" + FCM SOS_CLEARED ke semua HP keluarga
  let res = null, failed = false;
  try { res = await dismissEmergency(env, id, "telegram:" + whoId + ":" + who); }
  catch (e) { failed = true; console.error("telegram ack", e && (e.error || e.message)); }
  await answered;
  if (failed) {
    await send(env, chatId, "⚠️ Gagal mematikan alarm di server. Coba tekan lagi atau buka aplikasi Buku Kas lalu pilih Konfirmasi Aman.", cb.message ? { reply_to_message_id: cb.message.message_id } : {});
    return;
  }
  await securityAudit(env, req, { email: "telegram:" + (whoId || "?").slice(0, 20) }, "alarm_ack", true, { id: id.slice(0, 30), via: "telegram", changed: res.changed }).catch(() => {});
  if (cb.message) {
    // 3) ganti tombol menjadi penanda permanen (tombol "Buka Peta"/"Buka Aplikasi" berbentuk tautan tetap dipertahankan)
    const keep = [];
    try { for (const row of (cb.message.reply_markup && cb.message.reply_markup.inline_keyboard) || []) { const r = row.filter((b) => b && b.url); if (r.length) keep.push(r); } } catch (e) { /* abaikan */ }
    await tg(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [[{ text: "✅ Dikonfirmasi Aman oleh " + who, callback_data: "noop:done" }], ...keep] } });
    await send(env, chatId, `✅ <b>Dikonfirmasi aman</b> oleh ${esc(who)}. Sirine dihentikan di ${res.families || 0} keluarga.`, { reply_to_message_id: cb.message.message_id });
  }
}

// ---------- GET|POST /api/telegram/setup-webhook (Bearer/Session; hanya pemilik) ----------
// Mendaftarkan webhook ke Telegram: <origin Worker>/api/telegram/webhook, lengkap dengan secret_token bila TELEGRAM_WEBHOOK_SECRET diisi
// (tanpa itu Telegram tidak mengirim header rahasia dan webhook() menjawab 403 => tombol berputar terus). ?info=1 hanya membaca getWebhookInfo.
export async function handleTelegramSetup(req, env, ctx) {
  const cors = { ...SEC_HEADERS, ...corsFor(env, req, "GET, POST, OPTIONS") };      // mengizinkan header Authorization dari aplikasi Buku Kas
  const out = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { ...cors, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "GET" && req.method !== "POST") return out({ ok: false, error: "gunakan GET atau POST" }, 405);
  const u = new URL(req.url);
  let who;
  try { who = await authenticate(req, env, u, u.pathname); }
  catch (e) { return out({ ok: false, code: (e && e.code) || "no_auth", error: (e && e.error) || "perlu masuk (Authorization: Bearer / Session)" }, (e && e.httpStatus) || 401); }
  if (who.role !== "owner") return out({ ok: false, code: "owner_only", error: "hanya pemilik yang boleh mengatur webhook" }, 403);
  const cfg = telegramConfig(env);
  if (!cfg.token) return out({ ok: false, error: "TELEGRAM_BOT_TOKEN (atau BOT_TOKEN) belum diisi di Cloudflare" }, 503);
  const url = "https://gps-worker.tepangbkj8.workers.dev/api/telegram/webhook";
  const secret = String(env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (secret && !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) return out({ ok: false, error: "TELEGRAM_WEBHOOK_SECRET hanya boleh A-Z a-z 0-9 _ -" }, 400);
  const info = async () => { const i = await tg(env, "getWebhookInfo", {}); const r = (i && i.result) || {}; return { url: r.url || "", pending: r.pending_update_count || 0, lastError: r.last_error_message || "", lastErrorAt: r.last_error_date ? r.last_error_date * 1000 : null, allowed: r.allowed_updates || null }; };
  if (u.searchParams.get("info") === "1") return out({ ok: true, expected: url, secretSet: !!secret, webhook: await info() });
  const body = { url, allowed_updates: ["message", "edited_message", "callback_query"], max_connections: 20 };
  if (secret) body.secret_token = secret;
  const r = await tg(env, "setWebhook", body);
  let wh = null; try { wh = await info(); } catch (e) { /* abaikan */ }
  await securityAudit(env, req, { email: who.email }, "telegram_setwebhook", !!(r && r.ok), { secret: !!secret }).catch(() => {});
  return out({ ok: !!(r && r.ok), url, secretSet: !!secret, telegram: { ok: !!(r && r.ok), description: String((r && r.description) || "").slice(0, 160) }, webhook: wh, chatIds: cfg.ids.length }, r && r.ok ? 200 : 502);
}

export async function handleTelegramWebhook(req, env, ctx) {
  if (req.method !== "POST") return json({ ok: false, error: "gunakan POST" }, 405);
  const cfg = telegramConfig(env);
  if (cfg.missing.length) return json({ ok: false, error: "Telegram belum bisa dipakai: " + cfg.missing.join(" dan ") + " belum diisi di Cloudflare Secrets" }, 503);
  const ip = req.headers.get("cf-connecting-ip") || "0.0.0.0", secret = String(env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (secret && !safeEq(req.headers.get("x-telegram-bot-api-secret-token"), secret)) {
    try { rateLimitMem("tgfail:" + ip, 5, 60); } catch (e) { if (e instanceof HttpError) return json({ ok: false, error: "terlalu banyak percobaan" }, 429); }
    return json({ ok: false, error: "secret webhook tidak cocok" }, 403);
  }
  let u;
  try { const t = await req.text(); if (t.length > 20000) return json({ ok: false, error: "terlalu besar" }, 413); u = JSON.parse(t || "{}"); } catch (e) { return json({ ok: false, error: "JSON rusak" }, 400); }
  const cb = u.callback_query, msg = u.message || u.edited_message;
  const chat = String((cb ? cb.message && cb.message.chat && cb.message.chat.id : msg && msg.chat && msg.chat.id) ?? "");
  if (!chat || !cfg.ids.includes(chat)) {
    console.log("telegram webhook: chat tidak terdaftar diabaikan");
    // tombol dari chat asing tidak melakukan apa pun, tetapi tetap dijawab agar tidak berputar terus (tanpa membocorkan data)
    if (cb && cb.id) { const j = tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Chat ini tidak terdaftar di Buku Kas." }); if (ctx && ctx.waitUntil) ctx.waitUntil(j); else await j; }
    return json({ ok: true, ignored: true });
  }
  const job = (async () => {
    if (await seenUpdate(env, Number(u.update_id)).catch(() => false)) return;
    if (cb) await onCallback(env, req, cb); else if (msg) await onMessage(env, req, msg);
  })().catch((e) => console.error("telegram webhook", e && e.message));
  if (ctx && ctx.waitUntil) { ctx.waitUntil(job); return json({ ok: true, queued: true }); }   // balas Telegram secepatnya
  await job;
  return json({ ok: true });
}
