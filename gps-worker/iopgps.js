// =====================================================================================
// iopgps.js — integrasi GPS tracker WanWayTech GS10G lewat portal IOPGPS (sesi USER_TOKEN).
//  * Cron: posisi -> tabel positions (riwayat, geofence, waktu diam memakai kode yang sudah ada), alarm -> processed_alarms,
//          Telegram + FCM untuk alarm baru, jarak tempuh.
//  * Rute:  GET  /api/device/status | /api/device/alarms | /api/device/stats
//           GET  /api/device/history | /api/device/voice-target (hanya pemilik; satu-satunya jalan nomor SIM keluar)
//           POST /api/device/command | /api/device/alarms/dismiss
//           POST /api/admin/iopgps-token | /api/admin/iopgps-reset-session   GET /api/admin/iopgps-debug   (hanya pemilik)
//  * Kompatibilitas: /pos, /api/sync, /alarms dilayani dari data GS10G bila IOPGPS_PRIMARY != "0" (UI lama tetap jalan).
//  * Login otomatis: token USER_TOKEN disimpan di D1 (tabel iopgps_session). Saat sesi kedaluwarsa, fetchIopgpsWithAutoRefresh login ulang
//    (POST /rest/login; field `username` huruf kecil; 3 variasi payload bila portal menjawab code 10001) dengan IOPGPS_LOGIN_HASH / IOPGPS_PASSWORD_MD5, simpan token baru, lalu ulangi permintaan 1x. Kunci + jeda 30 dtk di D1.
//    Prioritas token: secret IOPGPS_USER_TOKEN yang BARU diperbarui (sidik jari SHA-256 di D1 berubah) langsung menggantikan token aktif di D1 dan mereset jeda login.
//    POST /api/admin/iopgps-reset-session (pemilik) menghapus kunci anti-spam di D1 dan memicu sinkronisasi ulang seketika.
// Semua rahasia (token, hash/MD5 sandi) hanya di Cloudflare Secrets / D1, tidak pernah dikirim ke frontend atau log.
// v3: aturan kesegaran status (ONLINE hanya bila flag portal = 1 DAN data <= 180 dtk), cache tepi 10 dtk, GET /api/device/alarm-ping
//     (nol-baca-D1 saat aman), klasifikasi alarm 1 / 11 / 45, TOTP wajib + anti-replay + pemblokir gagal, audit ke security_audit_logs,
//     POST /api/device/voice-recordings, POST /api/device/parking.
// =====================================================================================
import { authenticate, totpAttempt, kvGet, kvSet, pushAll, pushEmail, pushNativeSos, audioUpload, audioList } from "./index.js";
import { reply, corsFor, SEC_HEADERS, originOk, rateLimit, rateLimitMem, clientIp, audit, securityAudit, assertNotBlocked, recordFailure, clearFailures, HttpError, cleanText, validLat, validLng, isNum, FID_RE } from "./security.js";
import { telegram, telegramConfig, telegramHealth, vehicleGeofenceTick } from "./geo.js";
import { cctvProximityTick } from "./cctv-near.js";
import { pruneNearClips } from "./cctv.js";
import { fanout, SOURCE_LABEL } from "./sos.js";
import { getVehicleAck, recordVehicleAck, vehicleSuppressReason, claimVehicleCooldown, sosWindowMs, sosActiveTtlMs } from "./sosstate.js";
import { fcmReady, broadcast, clearActiveSos } from "./fcm.js";
import { replayGuard } from "./replay.js";
import { engineTick, engineView } from "./engine.js";
import { guardFix } from "./gpsguard.js";
import { getLock, setLock, parkingLockTick } from "./parkinglock.js";
import { captureTick, pruneCaptures, getCaptureStatus, setCaptureMode, CAPTURE_MODES, setAutoSwitch, getAutoSwitches } from "./cctv.js";   // v4.2.10 Geofence-Triggered CCTV Capture
import { bioStatus, bioRegisterOptions, bioRegisterVerify, bioChallenge, bioDelete, bioVerifyAssertion } from "./biometric.js";
import { rangeFromParams, dayStartMs, distM, parsePortalTrack, mergePoints, summarize, downsample, logTrackPoint, dbPoints, kmFromDb, dailyKm, pruneTrack, rideTransition, rideLive, tripTick, listTrips, tripTotals } from "./track.js";

const ALLOWED_HOST = "www.iopgps.com";           // anti-SSRF: hanya host ini
const UA = "okhttp/4.12.0";                      // sama dengan aplikasi Android resmi IOPGPS
// Pasangan header aplikasi resmi (com.ww.iopgps): dikirim ke SEMUA permintaan server-ke-server agar tidak diperlakukan sebagai bot.
const appHeaders = (env) => ({ appName: "IOPGPS", appVersion: String((env && env.IOPGPS_APP_VERSION) || "2043"), packageName: "com.ww.iopgps", platForm: "android", appType: "73" });
const REFERER = "https://www.iopgps.com/main.html#/home/positionmonitoring";
const LOGIN_ORIGIN = "https://www.iopgps.com";
const LOGIN_REFERER = "https://www.iopgps.com/";
const LOGIN_PATH = "/rest/login";
const LOGIN_CODE_VERSION = "login-v3-2026-11";   // naikkan nilai ini agar cooldown lama di D1 direset sekali saat kode baru berjalan
const TOKEN_RE = /^[A-Za-z0-9._\-~+/=%]{16,2048}$/;
const STATE_TTL = 10000;                         // cache status GS10G 10 dtk (memori isolate + Cache API)
const STATUS_MAX_AGE_SEC = 180;                  // data lebih tua dari ini = perangkat dianggap mati/offline
const DEVICE_ALIAS = "vehicle_primary";           // satu-satunya identitas kendaraan yang dikenal frontend; IMEI asli hanya di env Worker
const unitName = (env) => cleanText(env.IOPGPS_NAME, 30) || "Motor GS10G";

// ---------- konfigurasi ----------
// IMEI HANYA dari secret Worker (IOPGPS_IMEI / GPS_IOPGPS_IMEI / GPS_IMEI). Tidak ada nilai bawaan di kode: repo ini publik.
export const imeiOf = (env) => { const v = String(env.IOPGPS_IMEI || env.GPS_IOPGPS_IMEI || env.GPS_IMEI || "").trim(); return /^\d{15}$/.test(v) ? v : ""; };
function baseUrl(env) {
  const u = new URL(String(env.IOPGPS_BASE_URL || "https://www.iopgps.com"));
  if (u.protocol !== "https:" || u.hostname !== ALLOWED_HOST) throw fail(500, "IOPGPS_BASE_URL harus https://www.iopgps.com", "config");
  return u.origin;
}
const fail = (httpStatus, error, code, extra) => ({ httpStatus, error, code, ...(extra || {}) });

// Nama secret: bentuk Cloudflare (IOPGPS_*) diutamakan; bentuk GitHub (GPS_IOPGPS_*) ikut dibaca agar salah nama tidak mematikan fitur.
const envPick = (env, ...names) => { for (const n of names) if (env[n]) return String(env[n]); return ""; };
const loginHash = (env) => { const v = envPick(env, "IOPGPS_LOGIN_HASH", "GPS_IOPGPS_LOGIN_HASH").trim(); return /^[a-f0-9]{32,128}$/i.test(v) ? v : ""; };
const MD5_RE = /^[a-f0-9]{32}$/i;
const cleanSecret = (v) => String(v || "").trim().replace(/^["'`]+|["'`]+$/g, "").replace(/^md5\s*[:=]\s*/i, "").trim();
// Ambil kandidat MD5 yang valid dari kedua nama secret (IOPGPS_* di Cloudflare, GPS_IOPGPS_* dari GitHub); bila tak ada yang valid, kembalikan yang terisi agar galat bisa didiagnosis.
const passwordMd5 = (env) => { const c = ["IOPGPS_PASSWORD_MD5", "GPS_IOPGPS_PASSWORD_MD5"].map((n) => cleanSecret(env[n]).trim().toLowerCase()).filter(Boolean); return c.find((v) => MD5_RE.test(v)) || c[0] || ""; };
const simNumber = (env) => envPick(env, "GPS_SIM_NUMBER", "GPS_SIM_NUMBER_VALUE");
const autoLoginReady = (env) => !!(imeiOf(env) && loginHash(env));

// ---------- sesi di D1 (tabel iopgps_session, satu baris id=1) ----------
const LOGIN_COOLDOWN_MS = 30000;               // jeda anti-spam tetap 30 dtk antar percobaan login (satu percobaan = sampai 3 variasi payload)
let sessionReady = false;
async function ensureSession(env) {
  if (sessionReady || !env.DB) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS iopgps_session (id INTEGER PRIMARY KEY CHECK (id = 1), user_token TEXT, last_login_attempt_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, env_token_signature TEXT)").run();
  await env.DB.prepare("ALTER TABLE iopgps_session ADD COLUMN env_token_signature TEXT").run().catch(() => {});   // tabel lama: kolom baru (galat "duplicate column" diabaikan)
  await env.DB.prepare("INSERT OR IGNORE INTO iopgps_session(id, user_token, last_login_attempt_at, updated_at, fail_count) VALUES(1, NULL, 0, 0, 0)").run();
  await syncEnvToken(env);
  sessionReady = true;
}
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
const envTokenValue = (env) => envPick(env, "IOPGPS_USER_TOKEN", "GPS_IOPGPS_USER_TOKEN").trim().replace(/^USER_TOKEN=/i, "").split(";")[0].trim();
async function resetLoginLock(env) {                // hapus penanda jeda anti-spam + hitungan gagal + galat terakhir, tandai sesi sehat
  await env.DB.prepare("UPDATE iopgps_session SET last_login_attempt_at=0, fail_count=0, last_error=NULL WHERE id=1").run();
  await kvSet(env, "iopgps_health", { ok: true, warned: false, at: Date.now() }).catch(() => {});
}
// Prioritas token: bila secret IOPGPS_USER_TOKEN berbeda dari sidik jari (SHA-256) yang tersimpan di D1 (secret baru diperbarui),
// token aktif di D1 langsung diganti dengan token secret itu dan jeda login direset. Hanya sidik jari yang disimpan, bukan token env-nya.
// Juga mereset jeda sekali saat versi kode login baru pertama berjalan. useEnv=true memaksa token secret dipakai (admin reset).
async function syncEnvToken(env, useEnv) {
  const out = { envApplied: false, codeReset: false };
  try {
    const envTok = envTokenValue(env), sig = envTok ? await sha256Hex(envTok) : "";
    const row = await env.DB.prepare("SELECT env_token_signature FROM iopgps_session WHERE id=1").first();
    const stored = (row && row.env_token_signature) || "";
    const m = (await kvGet(env, "iopgps_login_meta").catch(() => null)) || {};
    const envChanged = !!sig && sig !== stored;
    out.codeReset = m.v !== LOGIN_CODE_VERSION;
    if (envChanged || (useEnv && sig)) {
      if (TOKEN_RE.test(envTok)) {
        await env.DB.prepare("UPDATE iopgps_session SET user_token=?, env_token_signature=?, updated_at=? WHERE id=1").bind(envTok, sig, Date.now()).run();
        tokMem = { v: envTok, at: Date.now() };
        out.envApplied = true;
      } else await env.DB.prepare("UPDATE iopgps_session SET env_token_signature=? WHERE id=1").bind(sig).run();
      await resetLoginLock(env);
    } else if (out.codeReset) await resetLoginLock(env);
    if (out.codeReset) await kvSet(env, "iopgps_login_meta", { v: LOGIN_CODE_VERSION, at: Date.now() });
  } catch (e) { console.error("iop sync env token", e && e.message); }
  return out;
}
async function readSession(env) {
  try {
    await ensureSession(env);
    return (await env.DB.prepare("SELECT user_token, last_login_attempt_at, updated_at, fail_count, last_error FROM iopgps_session WHERE id=1").first()) || {};
  } catch (e) { return {}; }
}
async function saveSessionToken(env, token) {      // upsert: tidak menghapus penanda cooldown
  await ensureSession(env);
  await env.DB.prepare("INSERT INTO iopgps_session(id, user_token, updated_at, fail_count, last_error) VALUES(1, ?, ?, 0, NULL) ON CONFLICT(id) DO UPDATE SET user_token=excluded.user_token, updated_at=excluded.updated_at, fail_count=0, last_error=NULL")
    .bind(token, Date.now()).run();
  tokMem = { v: token, at: Date.now() };
}
async function recordLoginFailure(env, msg) {
  try {
    await ensureSession(env);
    await env.DB.prepare("UPDATE iopgps_session SET fail_count = fail_count + 1, last_error = ? WHERE id=1").bind(cleanText(String(msg || "gagal"), 600)).run();
  } catch (e) { /* abaikan */ }
}
const loginWaitMs = () => LOGIN_COOLDOWN_MS;
// Kunci atomik: hanya SATU permintaan yang boleh login per jendela jeda (UPDATE bersyarat; changes=0 berarti kalah/terlalu cepat).
async function claimLogin(env) {
  if (!env.DB) return false;
  try {
    const now = Date.now();
    await ensureSession(env);
    const r = await env.DB.prepare("UPDATE iopgps_session SET last_login_attempt_at=? WHERE id=1 AND last_login_attempt_at <= ?").bind(now, now - loginWaitMs()).run();
    return !!(r && r.meta && r.meta.changes > 0);
  } catch (e) { return false; }
}
async function loginBlockedNow(env) { const s = await readSession(env); return Date.now() - (Number(s.last_login_attempt_at) || 0) < loginWaitMs(); }

// Urutan token aktif: D1 (iopgps_session) -> token manual lama (kv) -> secret IOPGPS_USER_TOKEN.
let tokMem = { v: "", at: 0 };                     // token aktif diingat 60 dtk di memori isolate: polling tidak membaca D1 tiap kali
async function getToken(env) {
  if (tokMem.v && Date.now() - tokMem.at < 60000) return tokMem.v;
  const s = await readSession(env);
  if (s.user_token && TOKEN_RE.test(s.user_token)) { tokMem = { v: s.user_token, at: Date.now() }; return s.user_token; }
  const k = await kvGet(env, "iopgps_token").catch(() => null);
  const t = (k && k.t) || envPick(env, "IOPGPS_USER_TOKEN", "GPS_IOPGPS_USER_TOKEN");
  if (TOKEN_RE.test(t)) { tokMem = { v: t, at: Date.now() }; return t; }
  return "";
}
export async function iopConfigured(env) { return !!(imeiOf(env) && ((await getToken(env)) || loginHash(env))); }
export async function iopPrimary(env) { return env.IOPGPS_PRIMARY !== "0" && (await iopConfigured(env)); }

// ---------- login otomatis ----------
function tokenFromLogin(res, text) {
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : String(res.headers.get("set-cookie") || "").split(/,(?=\s*[A-Za-z0-9_]+=)/);
  for (const c of cookies) {
    const m = /(?:^|[\s;,])USER_TOKEN=([^;,\s]+)/i.exec(c);
    if (m && !/^(deleted|null|undefined)$/i.test(m[1]) && TOKEN_RE.test(m[1])) return m[1];
  }
  let j = null; try { j = JSON.parse(text); } catch (e) { /* bukan JSON */ }
  if (j && typeof j === "object") {
    const d = j.data && typeof j.data === "object" ? j.data : {};
    for (const v of [d.USER_TOKEN, d.userToken, d.user_token, d.token, d.accessToken, j.USER_TOKEN, j.userToken, j.token]) {
      if (typeof v === "string" && TOKEN_RE.test(v.trim())) return v.trim();
    }
  }
  return "";
}
// Potongan 150 karakter pertama isi respons server untuk diagnosis (nilai token/sandi disamarkan).
const snippet150 = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, 150).replace(/\b\d{15}\b/g, "***").replace(/("?(?:token|usertoken|user_token|accesstoken|password|pwd|secret)"?\s*[:=]\s*)"?[^",;}\s]+"?/gi, "$1***");
// Ringkasan alasan penolakan: JSON dengan code !== 0 / tanpa token -> "HTTP 200 - body: {...}"; bukan JSON (mis. HTML halaman login) -> "HTTP 200 - HTML response: ...".
function loginDiagnostic(res, text) {
  const head = "HTTP " + res.status;
  const t = String(text || "").trim();
  if (!t) return head + " - body kosong";
  let j = null; try { j = JSON.parse(t); } catch (e) { /* bukan JSON */ }
  if (j === null || typeof j !== "object") return head + " - " + (/^\s*<|<html|<!doctype/i.test(t) ? "HTML response: " : "bukan JSON: ") + snippet150(t);
  return head + " - body: " + snippet150(t);
}
const loginCode = (text) => { try { const j = JSON.parse(text); const c = j && ((j.resultBean && j.resultBean.code) ?? j.code); return c === undefined || c === null ? null : Number(c); } catch (e) { return null; } };
export async function loginIopgps(env) {
  const imei = imeiOf(env), hash = loginHash(env), md5 = passwordMd5(env);
  if (!imei) throw fail(500, "IOPGPS_IMEI tidak valid (harus 15 digit)", "config");
  if (!hash) throw fail(500, "IOPGPS_LOGIN_HASH (SHA-256 sandi) belum diisi dengan benar (secret)", "config");
  const base = baseUrl(env);
  // Portal mengharapkan field `username` (huruf kecil). Variasi dicoba berurutan selama jawaban masih code 10001.
  const attempts = [
    { n: 1, p: { username: imei, password: hash, loginType: "ADMIN", rememberMe: "true", domain: ALLOWED_HOST } },
    { n: 2, p: { username: imei, password: hash, rememberMe: "true" } },
  ];
  if (MD5_RE.test(md5)) attempts.push({ n: 3, p: { username: imei, password: md5, loginType: "ADMIN", rememberMe: "true", domain: ALLOWED_HOST } });
  const diag = [];
  for (const at of attempts) {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
    let res, text;
    try {
      res = await fetch(`${base}${LOGIN_PATH}?v=${Date.now()}&lang=id&source=25&zoneId=Asia/Jakarta`, {
        method: "POST", redirect: "manual", signal: ctl.signal, body: new URLSearchParams(at.p).toString(),
        headers: {
          ...appHeaders(env),
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          Origin: LOGIN_ORIGIN,
          Referer: LOGIN_REFERER,
          "User-Agent": UA,
        },
      });
      text = await res.text();
    } catch (e) { throw fail(502, e && e.name === "AbortError" ? "login IOPGPS tidak merespons (timeout)" : "login IOPGPS tidak terjangkau", "iop_network"); }
    finally { clearTimeout(to); }
    const token = tokenFromLogin(res, text);
    if (token) return token;
    diag.push(`#${at.n} ` + LOGIN_PATH + " - " + (res.status === 404 ? "HTTP 404" : loginDiagnostic(res, text)));
    if (loginCode(text) !== 10001) break;            // hanya code 10001 (field/payload ditolak) yang layak dicoba dengan variasi lain
  }
  if (!MD5_RE.test(md5)) diag.push("#3 dilewati: IOPGPS_PASSWORD_MD5 belum diisi");
  throw fail(502, "login otomatis IOPGPS gagal: " + diag.join(" | "), "iop_login_failed");
}
// Dipanggil saat token ditolak. Mengembalikan token baru, atau melempar galat (jeda anti-spam / login gagal).
async function refreshSession(env, failedToken) {
  const s = await readSession(env);
  if (s.user_token && s.user_token !== failedToken && TOKEN_RE.test(s.user_token)) return s.user_token;   // permintaan lain sudah memperbarui
  if (!(await claimLogin(env))) throw fail(502, "Sesi IOPGPS kedaluwarsa; login ulang ditunda (jeda anti-spam)" + (s.last_error ? ". Gagal terakhir: " + cleanText(String(s.last_error), 400) : ""), "iop_login_cooldown");
  try {
    const t = await loginIopgps(env);
    await saveSessionToken(env, t).catch((e) => console.error("iop simpan token", e && e.message));
    return t;
  } catch (e) {
    await recordLoginFailure(env, e && e.error);
    await markHealth(env, false, "login_failed");
    throw e;
  }
}

// ---------- HTTP ke portal ----------
// Satu permintaan ke portal dengan token tertentu. Hasil: { j, expired }.
async function iopRequest(env, fullUrl, init, token) {
  const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
  let res, text;
  try {
    res = await fetch(fullUrl, {
      method: (init && init.method) || "GET", redirect: "manual", signal: ctl.signal,
      headers: {
        ...appHeaders(env), "Content-Type": "application/json; charset=utf-8", Accept: "application/json", "User-Agent": UA, Referer: REFERER,
        Cookie: `USER_TOKEN=${token}; zoneId=Asia/Jakarta; usernameIMEI=${imeiOf(env)}`,
      },
      body: init && init.body ? JSON.stringify(init.body) : undefined,
    });
    text = await res.text();
  } catch (e) { throw fail(502, e && e.name === "AbortError" ? "portal IOPGPS tidak merespons (timeout)" : "portal IOPGPS tidak terjangkau", "iop_network"); }
  finally { clearTimeout(to); }
  let j = null; try { j = JSON.parse(text); } catch (e) { /* bukan JSON */ }
  const code = j && j.code;
  const expired = res.status === 401 || res.status === 403 || (res.status >= 300 && res.status < 400) || !j ||
    (code !== undefined && code !== null && code !== 0 && code !== "0" &&
      (Number(code) === 401 || Number(code) === 403 || /login|log in|sign in|masuk|token|session|sesi|expire|kedaluwarsa|unauthor|未登录|登录/i.test(String(j.msg || j.message || ""))));
  return { j, expired };
}

// Semua panggilan IOPGPS lewat sini. url = path ("/rest/...") atau URL penuh www.iopgps.com.
// options: { method, body, tokenOverride (uji token; tanpa login ulang), noRefresh }.
// Token kedaluwarsa -> login ulang otomatis (dengan kunci & jeda di D1) -> ulangi permintaan 1x.
export async function fetchIopgpsWithAutoRefresh(url, options, env) {
  const opt = options || {};
  if (!imeiOf(env)) throw fail(500, "IOPGPS_IMEI belum diisi (15 digit)", "config");
  const full = /^https?:\/\//i.test(String(url)) ? String(url) : baseUrl(env) + url;
  if (new URL(full).hostname !== ALLOWED_HOST) throw fail(500, "host tidak diizinkan", "ssrf");
  const canRefresh = !opt.tokenOverride && !opt.noRefresh && autoLoginReady(env);
  let token = opt.tokenOverride || (await getToken(env));
  if (!token) {
    if (!canRefresh) throw fail(503, "Token IOPGPS belum diisi. Perbarui lewat /api/admin/iopgps-token", "iop_no_token");
    token = await refreshSession(env, "");
  }
  let r = await iopRequest(env, full, opt, token);
  if (!r.expired) { await markHealth(env, true); return r.j; }
  if (tokMem.v === token) tokMem = { v: "", at: 0 };
  if (!canRefresh) { await markHealth(env, false, "token_expired"); throw fail(502, "Sesi portal IOPGPS kedaluwarsa. Perbarui token (USER_TOKEN).", "iop_token_expired"); }
  const fresh = await refreshSession(env, token);
  r = await iopRequest(env, full, opt, fresh);
  if (r.expired) {
    await recordLoginFailure(env, "token hasil login ditolak portal");
    await markHealth(env, false, "login_failed");
    throw fail(502, "Sesi portal IOPGPS tetap ditolak setelah login ulang otomatis.", "iop_token_expired");
  }
  await markHealth(env, true);
  return r.j;
}
const iopFetch = (env, path, init, tokenOverride) => fetchIopgpsWithAutoRefresh(path, { ...(init || {}), tokenOverride }, env);

let healthMem = null;                              // true = sehat (diketahui); null/false = perlu cek kv
async function markHealth(env, ok, reason) {
  if (ok && healthMem === true) return;            // jalur normal: nol baca/tulis D1
  try {
    const h = (await kvGet(env, "iopgps_health")) || { ok: true, warned: false };
    if (ok) { if (!h.ok || h.warned) await kvSet(env, "iopgps_health", { ok: true, warned: false, at: Date.now() }); healthMem = true; return; }
    healthMem = false;
    if (!h.warned) {
      await kvSet(env, "iopgps_health", { ok: false, warned: true, reason, at: Date.now() });
      await telegram(env, reason === "login_failed"
        ? "⚠️ Login otomatis IOPGPS gagal — pelacakan GS10G berhenti. Periksa IOPGPS_LOGIN_HASH atau perbarui token di aplikasi (Kendaraan > GS10G)."
        : "⚠️ Sesi portal IOPGPS kedaluwarsa — pelacakan GS10G berhenti. Perbarui token di aplikasi (Kendaraan > GS10G).");
    } else await kvSet(env, "iopgps_health", { ...h, ok: false, reason, at: h.at || Date.now() });
  } catch (e) { /* jangan menutupi galat asli */ }
}

// ---------- normalisasi respons (nama field portal dibaca toleran; contoh asli disimpan untuk verifikasi) ----------
const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k]; return null; };
export function toMs(v) {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); return n < 1e11 ? Math.round(n * 1000) : Math.round(n); }
  const s = String(v).trim();
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s)) { const t = Date.parse(s.replace(" ", "T")); return Number.isFinite(t) ? t : 0; }
  const t = Date.parse(s.replace(" ", "T") + "+07:00");               // portal memakai zona Asia/Jakarta
  return Number.isFinite(t) ? t : 0;
}
function toBool(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  const s = String(v).toLowerCase();
  if (/offline|off|false|离线|mati|^0$/.test(s)) return false;
  if (/online|on|true|在线|hidup|moving|static|stay|^[1-9]\d*$/.test(s)) return true;
  return null;
}
function findDevice(node, imei, depth) {
  if (depth > 5 || !node || typeof node !== "object") return null;
  if (!Array.isArray(node) && String(node.imei || node.deviceImei || node.deviceNo || node["1"] || "") === imei) return node;   // "1" = IMEI pada format kunci angka
  for (const v of Array.isArray(node) ? node : Object.values(node)) { const r = findDevice(v, imei, depth + 1); if (r) return r; }
  return null;
}
// Format kunci angka portal (hasil network capture GET /rest/loadage/device/list):
// 1=imei 2=nama 3=status gerak 4=kecepatan 5=waktu server 7=waktu GPS 8=waktu ganti status 9=lat 10=lng 25=arah 27/73=model
// 11=koneksi (1 = online) 12=ACC/mesin (0 mati, 1 hidup) 13=gerak (0 diam, 1 bergerak) 14=relay (1 normal, 0 CUT-OFF terputus)
// 16=satelit (bitmask bila > 32: nilai & 0x1F) 17=sinyal GSM 4G (0-4) 49=tegangan aki (V) 57=durasi status parkir/jalan ("2m10s").
// Kompatibilitas: bila kunci "12" TIDAK ada (respons format lama), ACC dibaca dari "14" seperti sebelumnya dan relay TIDAK disimpulkan dari "14".
export const satelliteCount = (raw) => { const n = Number(raw ?? 0) || 0; return n > 32 ? (n & 0x1F) : n; };
export function parseVoltage(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const v = parseFloat(String(raw).replace(",", "."));
  return Number.isFinite(v) && v >= 0 && v < 60 ? Math.round(v * 10) / 10 : null;
}
function normalizeNumeric(dev, imei) {
  const lat = parseFloat(dev["9"]), lng = parseFloat(dev["10"]), okPos = validLat(lat) && validLng(lng) && (lat || lng);
  const course = Number(dev["25"] ?? 0) || 0;
  const spec = dev["12"] !== undefined && dev["12"] !== null && dev["12"] !== "";      // skema capture resmi: "12" = ACC, "14" = relay
  const hasRelay = spec && dev["14"] !== undefined && dev["14"] !== null && dev["14"] !== "";
  return {
    name: "", lat: okPos ? lat : null, lng: okPos ? lng : null,
    speed: Math.max(0, Math.min(400, Number(dev["4"] ?? 0) || 0)), heading: course || null,
    // Kunci hilang => 0 (BUKAN Date.now()): data tanpa cap waktu harus terbaca basi, bukan segar.
    gpsMs: toMs(dev["7"]), serverMs: toMs(dev["5"]),
    stateChangeMs: toMs(dev["8"] ?? dev["7"]), motionState: Number(dev["13"] ?? dev["3"] ?? 0) || 0,
    portalOnline: Number(dev["11"]) === 1, acc: spec ? Number(dev["12"]) === 1 : Number(dev["14"]) === 1,
    satellites: satelliteCount(dev["16"]), gsmSignal: Math.max(0, Math.min(4, Number(dev["17"] ?? 0) || 0)), model: String(dev["73"] ?? dev["27"] ?? "GS10G"),
    voltageV: parseVoltage(dev["49"]), stateDuration: cleanText(dev["57"] === undefined || dev["57"] === null ? "" : String(dev["57"]), 24),
    relayCut: hasRelay ? Number(dev["14"]) === 0 : toBool(pick(dev, ["fuelCut", "oilCut", "relay", "oilStatus", "cutOil", "oilElectricity"])),
    _raw: dev,
  };
}
// ---------- Aturan kesegaran ketat (Strict Freshness Rule) ----------
// ageSec = (sekarang - max(waktu server "5", waktu GPS "7")) / 1000.
// ONLINE hanya bila flag portal ("11") === 1 DAN ageSec <= 180. Selain itu: offline, speed 0, motionState 0, acc false
// (tracker mati/kehilangan daya tidak akan pernah terbaca bergerak). Dipanggil juga saat BACA, jadi data tersimpan ikut menua.
export function enforceFreshness(st, now, limitSec) {
  const last = Math.max(Number(st.serverMs) || 0, Number(st.gpsMs) || 0);
  const ageSec = last > 0 ? Math.max(0, Math.floor((now - last) / 1000)) : Infinity;
  const online = st.portalOnline === true && ageSec <= (limitSec || STATUS_MAX_AGE_SEC);
  const out = { ...st, online, ageSec: Number.isFinite(ageSec) ? ageSec : null, lastSeenMs: last || null };
  if (!online) { out.speed = 0; out.motionState = 0; out.acc = false; out.stateDuration = ""; }
  // Anti-Drift Parkir: online tetapi mesin mati (ACC item["12"] !== 1) dan speed < 5 km/jam => geseran sinyal GPS, bukan gerak sungguhan.
  else if (st.acc !== true && (Number(st.speed) || 0) < 5) { out.speed = 0; out.motionState = 0; }
  return out;
}
const statusLimit = (env) => Math.max(30, Number(env && env.IOPGPS_STATUS_MAX_AGE_SEC) || STATUS_MAX_AGE_SEC);
export function normalizeStatus(json, imei) {
  const dev = findDevice(json && json.data !== undefined && json.data !== null ? json.data : json, imei, 0);
  if (!dev) return null;
  if (dev["1"] !== undefined && dev.imei === undefined) return normalizeNumeric(dev, imei);
  const lat = Number(pick(dev, ["lat", "latitude", "gpsLat", "lastLat"])), lng = Number(pick(dev, ["lng", "lon", "longitude", "gpsLng", "lastLng"]));
  const speed = Number(pick(dev, ["speed", "gpsSpeed", "velocity"])) || 0;
  return {
    name: "",
    lat: validLat(lat) && validLng(lng) && (lat || lng) ? lat : null, lng: validLat(lat) && validLng(lng) && (lat || lng) ? lng : null,
    speed: Math.max(0, Math.min(400, speed)), heading: Number(pick(dev, ["direction", "course", "heading", "angle"])) || null,
    gpsMs: toMs(pick(dev, ["gpsTime", "positionTime", "locTime", "lastPositionTime", "gpsDate"])),
    serverMs: toMs(pick(dev, ["serverTime", "receiveTime", "heartbeatTime", "lastTime", "updateTime", "lastOnlineTime"])), motionState: speed > 0 ? 1 : 0,
    portalOnline: toBool(pick(dev, ["online", "isOnline", "onlineStatus", "netStatus", "status", "deviceStatus"])) === true,
    acc: toBool(pick(dev, ["acc", "accStatus", "accState", "ignition"])) === true,
    relayCut: toBool(pick(dev, ["fuelCut", "oilCut", "relay", "oilStatus", "cutOil", "oilElectricity"])),
    voltageV: parseVoltage(pick(dev, ["voltage", "batteryVoltage", "extVoltage", "mainVoltage"])), stateDuration: "",
    _raw: dev,
  };
}

// ---------- data real-time ----------
// Lapisan cache: (1) memori isolate 10 dtk, (2) Cache API 10 dtk (aktif di Custom Domain/Route; di *.workers.dev tidak aktif, jadi
// hanya lapisan 1 + kv "iop_state"), (3) permintaan serentak di isolate yang sama digabung jadi satu panggilan ke IOPGPS.
let memState = null, inflightState = null, rawAt = 0;
const STATE_CACHE_URL = "https://iop-cache.invalid/state/v3";
async function edgeGet(url, ttlMs) {
  try { const r = await caches.default.match(new Request(url)); if (!r) return null; const j = await r.json(); return j && Date.now() - (j.at || 0) < ttlMs ? j : null; } catch (e) { return null; }
}
async function edgePut(url, obj, ttlSec) {
  try { await caches.default.put(new Request(url), new Response(JSON.stringify(obj), { headers: { "content-type": "application/json", "cache-control": "public, max-age=" + ttlSec } })); } catch (e) { /* cache tidak aktif */ }
}
// force=true: abaikan cache (dipakai perintah mesin & tombol Segarkan); tetap digabung bila baru < 3 dtk.
export async function refreshState(env, force) {
  const now = Date.now();
  if (memState && now - memState.at < (force ? 3000 : STATE_TTL)) return memState;
  if (inflightState) return inflightState;
  inflightState = (async () => {
    try {
      if (!force) { const hit = await edgeGet(STATE_CACHE_URL, STATE_TTL); if (hit) { memState = hit; return hit; } }
      const imei = imeiOf(env);
      const j = await iopFetch(env, `/rest/loadage/device/status/list?mapType=0&accountId=1&v=${Date.now()}&lang=id&source=25`);
      const d = normalizeStatus(j, imei);
      if (!d) throw fail(502, "perangkat dengan IMEI ini tidak ada di daftar portal", "iop_device_missing");
      const { _raw, ...safe } = d;
      const state = { ...enforceFreshness(safe, Date.now(), statusLimit(env)), at: Date.now() };
      // Guard paket tidak berurutan: waktu GPS asli lebih lama dari yang sudah kita punya => posisi/kecepatan lama dibuang (marker tidak melompat mundur).
      const prevS = memState || (await kvGet(env, "iop_state").catch(() => null));
      if (state.lat !== null && state.lat !== undefined) {
        const g = guardFix(prevS, state, prevS ? prevS.engineRunning : undefined);       // satelit<4, 0,0, waktu mundur, GPS spike, pin saat parkir, EMA saat melaju (gpsguard.js)
        if (g.action === "hold" && prevS && validLat(prevS.lat)) {
          Object.assign(state, { lat: prevS.lat, lng: prevS.lng, speed: prevS.speed, heading: prevS.heading, gpsMs: prevS.gpsMs, satellites: prevS.satellites ?? state.satellites, outOfOrder: true, fixHeld: g.reason, spikeN: g.spikeN || 0 });
        } else if (g.action === "pin" || g.action === "accept") {
          state.lat = g.lat; state.lng = g.lng; state.spikeN = g.spikeN || 0; if (g.action === "pin") state.fixPinned = true;
        }
      }
      if (Date.now() - rawAt > 600000) {              // contoh respons (diagnosis) cukup tiap 10 menit
        rawAt = Date.now();
        try { await kvSet(env, "iopgps_raw", { at: Date.now(), device: JSON.stringify(_raw).slice(0, 6000).replace(/("(?:token|password|pwd|secret)[^"]*"\s*:\s*)"[^"]*"/gi, '$1"***"') }); } catch (e) { /* abaikan */ }
      }
      try {                                            // satu sumber kebenaran mesin hidup (engine.js) + sesi perjalanan server (track.js)
        const tr = await engineTick(env, state);
        Object.assign(state, tr.fields);
        if (tr.transition) await rideTransition(env, state, tr).catch((e) => console.error("iop rideTransition", e && e.message));
      } catch (e) { console.error("iop engineTick", e && e.message); }
      memState = state;                                // data portal sudah sah: simpan di memori DULU, apa pun nasib D1 di bawah ini
      try { await kvSet(env, "iop_state", state); } catch (e) { console.error("iop kvSet state", e && e.message); }
      if (state.lat !== null && state.online) {      // titik riwayat hanya dari data segar
        const t = state.gpsMs || state.serverMs || Date.now();
        try { await env.DB.prepare("INSERT OR IGNORE INTO positions(t,lat,lon,speed,heading,up) VALUES(?,?,?,?,?,?)").bind(t, state.lat, state.lng, state.speed, state.heading, Date.now()).run(); } catch (e) { /* riwayat opsional */ }
        try { await logTrackPoint(env, state); } catch (e) { console.error("iop logTrackPoint", e && e.message); }      // device_track_logs: + ACC, satelit, GSM (riwayat harian & playback)
        if (state.engineRunning === true && !state.outOfOrder) await tripTick(env, state).catch((e) => console.error("iop tripTick", e && e.message));   // km sesi aktif ke D1 (maks 1x/30 dtk)
      }
      await edgePut(STATE_CACHE_URL, state, STATE_TTL / 1000);
      return state;
    } finally { inflightState = null; }
  })();
  return inflightState;
}
export async function readMileage(env, force) {
  const c = await kvGet(env, "iop_mileage");
  if (c && !force && Date.now() - c.at < 120000) return c;
  const j = await iopFetch(env, `/rest/device/mileage?imei=${imeiOf(env)}&mapType=0`);
  const m = { today: Number(j && j.data && j.data.todayMile) || 0, total: Number(j && j.data && j.data.totalMile) || 0, at: Date.now() };
  if (!(m.today > 0)) {                               // portal sering melapor 0 km: hitung dari titik GPS tersimpan (D1) agar bukan "0 km"
    try { const tz = Number(env.TIMEZONE) || 7, now = Date.now(), km = await kmFromDb(env, dayStartMs(now, tz), now); if (km > 0) { m.today = km; m.todaySource = "d1"; } } catch (e) { /* abaikan */ }
  }
  if (m.total < m.today) m.total = m.today;
  await kvSet(env, "iop_mileage", m);
  return m;
}
async function relayInfo(env, st) {
  if (st && st.relayCut !== null && st.relayCut !== undefined) return { cut: !!st.relayCut, source: "device" };
  const last = await kvGet(env, "iop_relay").catch(() => null);
  return last ? { cut: !!last.cut, source: "lastCommand", at: last.at } : { cut: false, source: "default" };   // belum ada perintah tercatat: anggap normal (bukan "belum diketahui")
}

// ---------- alarm ----------
// Klasifikasi resmi (alarmTypeId hasil network capture IOPGPS):
//   DARURAT PENUH (layar merah + sirine + Telegram + Push + FCM): 99 SOS tombol fisik, 11 kegagalan daya (aki dicabut), 131 pengapian tanpa izin,
//                 3 getaran & 4 perpindahan HANYA saat Mode Parkir Virtual aktif (di luar itu hanya dicatat).
//   INFO (Telegram + riwayat, tanpa sirine): 2 baterai lemah, 16/17 keluar/masuk geofence, 44/45 mesin start/mati, 141 Cut-Off berhasil, 142 Restore berhasil.
// Mode Parkir Virtual (kv "iop_parking" di D1): saklar manual (POST /api/device/parking-mode), Alarm Getar/Gerakan, atau otomatis (autoParkTick:
// ACC mati > 5 menit di luar Safe Zone => aktif radius 50 m; ACC menyala => nonaktif). Deduplikasi per deviceAlarmId di processed_alarms.
// Pemisahan ketat tingkat alarm (angka = alarmType portal; semua bisa diganti lewat [vars], string kosong = daftar kosong):
//   KRITIS  (Telegram + Web Push + FCM + sirene): IOPGPS_SOS_TYPES (=SOS_TYPE_IDS, bawaan 1) | cabut aki "11" + IOPGPS_EMERGENCY_TYPES
//           | IOPGPS_THEFT_TYPES (getaran/tamper berat; hanya kritis saat Mode Parkir aktif)
//   ALERT   (Telegram ringan saja, TANPA push/sirene): IOPGPS_ALERT_TYPES (=ALERT_TYPE_IDS, mis. baterai lemah)
//   SENYAP  (hanya dicatat): IOPGPS_SILENT_TYPES, bawaan 44 = ACC ON, 45 = ACC OFF. Tipe kritis TIDAK PERNAH bisa disenyapkan.
const idSet = (v, d) => new Set(String(v === undefined || v === null ? d : v).split(/[,\s;]+/).filter(Boolean));
// Kode resmi IOPGPS SELALU ikut (gabungan nilai variabel + bawaan), sehingga SOS_TYPE_IDS di dashboard yang kosong / masih "1" tidak pernah
// menyenyapkan 99 (SOS tombol), 11 (aki dicabut), 131 (pengapian tanpa izin). 3 & 4 (getar/pindah) kritis saat Mode Parkir aktif.
const idUnion = (v, d) => new Set([...idSet(v, ""), ...idSet(d, "")]);
const sosTypes = (env) => idUnion(env.IOPGPS_SOS_TYPES !== undefined ? env.IOPGPS_SOS_TYPES : env.SOS_TYPE_IDS, "99");
const emergencyTypes = (env) => idUnion(env.IOPGPS_EMERGENCY_TYPES, "11,131");
const theftTypes = (env) => idUnion(env.IOPGPS_THEFT_TYPES, "3,4");
const silentTypes = (env) => idSet(env.IOPGPS_SILENT_TYPES, "");
const alertTypes = (env) => idSet(env.IOPGPS_ALERT_TYPES !== undefined ? env.IOPGPS_ALERT_TYPES : env.ALERT_TYPE_IDS, "2,16,17,44,45,141,142");
export const ALARM_LABELS = { 99: "SOS untuk bantuan", 11: "Alarm kegagalan daya", 131: "Pengapian Tanpa Izin", 3: "Alarm getaran", 4: "Alarm perpindahan", 2: "Alarm baterai lemah", 16: "Keluar Geofence", 17: "Masuk Geofence", 44: "Mesin dinyalakan", 45: "Mesin dimatikan", 141: "Cut-Off berhasil", 142: "Restore berhasil" };
const maxAgeMs = (env) => (Number(env.ALERT_MAX_AGE_MIN) || 15) * 60000;
function mapsLink(lat, lng) { return validLat(lat) && validLng(lng) && (lat || lng) ? `https://maps.google.com/?q=${lat.toFixed(6)},${lng.toFixed(6)}` : ""; }
function rowsOf(j) { const d = j && j.data; return Array.isArray(d) ? d : (d && (d.list || d.records || d.rows || d.data)) || []; }
// Kode kritis BAWAAN yang tidak bergantung variabel env: 99 SOS tombol fisik, 11 aki dicabut (kegagalan daya), 131 pengapian tanpa izin.
// Variabel IOPGPS_SOS_TYPES / SOS_TYPE_IDS / IOPGPS_EMERGENCY_TYPES hanya MENAMBAH, tidak pernah mengurangi; ALERT/SILENT tidak bisa menimpa tiga kode ini.
const BUILTIN_SOS = new Set(["99"]), BUILTIN_EMERGENCY = new Set(["11", "131"]);
// "99", 99, "99.0", " 099 " -> "99"
const normType = (v) => String(v === undefined || v === null ? "" : v).trim().replace(/\.0+$/, "").replace(/^0+(?=\d)/, "");
// v4.2.6: alarm kritis hanya boleh membunyikan SOS bila waktu KEJADIAN (alarmTime) paling lama 5-10 menit lalu (bawaan 10; IOPGPS_SOS_WINDOW_MIN) dan
// hanya SEKALI (D1 INSERT OR IGNORE). Dulu 120 menit -> alarm historis di daftar portal ikut membunyikan SOS. Lihat juga sosstate.js (ack + cooldown).
const criticalMaxAgeMs = (env) => sosWindowMs(env);
export function kindOfType(env, type) {
  type = normType(type);
  if (BUILTIN_SOS.has(type)) return "sos";
  if (type === "11") return "battery";
  if (BUILTIN_EMERGENCY.has(type)) return "emergency";
  if (sosTypes(env).has(type)) return "sos";
  if (emergencyTypes(env).has(type)) return "emergency";
  if (theftTypes(env).has(type)) return "theft";
  if (silentTypes(env).has(type)) return "silent";
  if (alertTypes(env).has(type)) return "alert";
  return "info";
}
async function parkingActive(env) {
  const o = await kvGet(env, "iop_parking").catch(() => null);
  return !!(o && o.on === true);                    // manual / sensor virtual / auto-arm (autoParkTick); null = otomatis tapi belum terpasang
}
function classify(env, type, name, parking) {
  const kind = kindOfType(env, type);
  if (kind === "sos") return { kind, label: "DARURAT SOS", emergency: 1 };
  if (kind === "battery") return { kind, label: "DARURAT AKI DICABUT", emergency: 1 };
  if (kind === "emergency") return { kind, label: name, emergency: 1 };
  if (kind === "silent") return { kind, label: name, emergency: 0 };
  if (kind === "alert") return { kind, label: name, emergency: 0 };
  if (kind === "theft") return parking ? { kind, label: "PERINGATAN ANTI-MALING", emergency: 1 } : { kind: "info", label: name, emergency: 0 };
  return { kind: /\bsos\b|darurat|emergency/i.test(name) ? "sos" : "info", label: name, emergency: /\bsos\b|darurat|emergency/i.test(name) ? 1 : 0 };
}

const seenAlarm = new Map();                         // deviceAlarmId -> waktu; batas 300 entri (D1 INSERT OR IGNORE tetap penjaga akhir)
const rememberAlarm = (id) => { seenAlarm.set(id, Date.now()); if (seenAlarm.size > 300) seenAlarm.delete(seenAlarm.keys().next().value); };
// Tarik detail alarm dari portal -> D1 (INSERT OR IGNORE = deduplikasi) -> notifikasi untuk alarm baru yang masih segar.
export async function pollAlarms(env) {
  const imei = imeiOf(env), now = Date.now();
  const j = await iopFetch(env, `/rest/device/statistics/alarm/detail/v2?needCount=true&imei=${imei}&currentPage=1&pageSize=20&lang=id&source=25`);
  const fresh = []; let parking = null, ack = null;
  for (const r of rowsOf(j).slice(0, 20)) {
    if (!r || typeof r !== "object") continue;                        // payload portal tak terduga (null / string): lewati
    const type = normType(pick(r, ["alarmTypeId", "alarmType", "alarmTypeID", "typeId", "type"])), pname = cleanText(pick(r, ["alarmTypeName", "alarmName", "typeName"]) || ALARM_LABELS[type] || ("Alarm " + type), 80);
    if (kindOfType(env, type) === "theft" && parking === null) parking = await parkingActive(env);
    const c = classify(env, type, pname, parking), name = cleanText(c.label, 80);
    // v4.2.6: waktu kejadian WAJIB dari portal (alarmTime, lalu gpsTime/time). Tanpa waktu = 0 (tidak pernah dianggap "baru"; dulu jatuh ke now sehingga alarm lama terlihat segar).
    const alarmMsRaw = toMs(pick(r, ["alarmTime", "gpsTime", "time"])), alarmMs = alarmMsRaw || now, gpsMs = toMs(pick(r, ["gpsTime"])) || alarmMs;
    const id = String(pick(r, ["deviceAlarmId", "id"]) ?? `${type}:${alarmMs}`).slice(0, 80);
    const lat = Number(pick(r, ["lat", "latitude"])), lng = Number(pick(r, ["lng", "lon", "longitude"]));
    const addr = cleanText(pick(r, ["address", "addr", "location", "position"]) || "", 160);
    if (seenAlarm.has(id)) continue;                                  // sudah diproses isolate ini: nol tulis/baca D1
    rememberAlarm(id);
    // Penyaring SOS kendaraan (kritis): alarm yang sudah basi / sudah di-ack dicatat SUDAH DITUTUP (dismissed_at) agar tidak tampil "nyangkut" dan tidak membunyikan apa pun.
    let suppress = null;
    if (c.emergency) {
      if (!ack) ack = await getVehicleAck(env);
      suppress = vehicleSuppressReason(env, { id, alarmMs: alarmMsRaw }, now, ack);
    }
    let ins = null;
    try {
      ins = await env.DB.prepare("INSERT OR IGNORE INTO processed_alarms(alarm_id,imei,type,name,alarm_ms,gps_ms,lat,lng,address,emergency,dismissed_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id, imei, type, name, alarmMs, gpsMs, validLat(lat) ? lat : null, validLng(lng) ? lng : null, addr, c.emergency ? 1 : 0, suppress ? now : null, now).run();
    } catch (e) {                                                      // satu baris gagal ditulis tidak menghentikan baris lain; id dilepas agar dicoba lagi pada polling berikutnya
      console.error("iop insert alarm", id, e && e.message); seenAlarm.delete(id); continue;
    }
    if ((type === "141" || type === "142") && ins && ins.meta && ins.meta.changes > 0) await confirmCommandByAlarm(env, type === "141").catch(() => {});
    const isNew = !!(ins && ins.meta && ins.meta.changes > 0);
    if (suppress && isNew) console.log("iop alarm ditahan", JSON.stringify({ id, type, why: suppress }));
    // Alarm baru & masih segar diberitahukan; getaran/perpindahan (3/4) di luar Mode Parkir hanya dicatat, tidak membunyikan apa pun.
    const quiet = c.kind === "silent" || (kindOfType(env, type) === "theft" && !c.emergency);
    if (isNew && !quiet && !suppress && (alarmMsRaw ? now - alarmMs <= (c.emergency ? criticalMaxAgeMs(env) : maxAgeMs(env)) : false)) fresh.push({ id, type, kind: c.kind, name, alarmMs, lat, lng, addr, emergency: c.emergency });
    if (c.emergency && !suppress) console.log("iop alarm kritis", JSON.stringify({ id, type, kind: c.kind, name }));
  }
  fresh.sort((a, b) => b.emergency - a.emergency);
  // satu alarm gagal diumumkan tidak boleh menghentikan alarm kritis lain (allSettled)
  const sent = await Promise.allSettled(fresh.slice(0, 5).map((a) => notifyAlarm(env, a)));
  sent.forEach((x, i) => { if (x.status === "rejected") console.error("iop notify gagal", fresh[i].id, String((x.reason && (x.reason.message || x.reason.error)) || x.reason).slice(0, 120)); });
  return { polled: true, new: fresh.length };
}

// ---- Gerbang nol-baca-D1: simpan last_alarm_no di memori isolate / caches.default; D1 baru dibuka bila alarmNo BERUBAH
//      atau setiap 5 menit (fallback). Satu panggilan ringan ke portal dibagi bersama (5 dtk) untuk semua klien. ----
const alarmMem = { lastNo: null, pollAt: 0, hydrated: false, emg: null, emgAt: 0, noAt: 0, no: 0 };
const ALARM_STATE_URL = "https://iop-cache.invalid/alarm-state/v3", ALARM_NO_URL = "https://iop-cache.invalid/alarm-no/v3";
async function hydrateAlarm(env) {                  // sekali per isolate dingin: cache tepi dulu, baru satu baca D1
  if (alarmMem.hydrated) return;
  let st = await edgeGet(ALARM_STATE_URL, 6 * 3600000);
  if (!st) st = await kvGet(env, "iop_alarm_state").catch(() => null);
  if (st) { alarmMem.lastNo = typeof st.lastNo === "number" ? st.lastNo : null; alarmMem.pollAt = st.pollAt || 0; }
  alarmMem.hydrated = true;
}
async function readAlarmNo(env) {
  const now = Date.now();
  if (now - alarmMem.noAt < 5000) return alarmMem.no;
  const hit = await edgeGet(ALARM_NO_URL, 5000);
  if (hit) { alarmMem.no = hit.no; alarmMem.noAt = hit.at; return hit.no; }
  const j = await iopFetch(env, `/rest/timer/query?v=${now}&lang=id&source=25`);
  const no = Number(j && j.data && j.data.alarmNo) || 0;
  alarmMem.no = no; alarmMem.noAt = Date.now();
  await edgePut(ALARM_NO_URL, { no, at: alarmMem.noAt }, 5);
  return no;
}
export async function alarmCheck(env, opt) {
  opt = opt || {};
  await hydrateAlarm(env);
  const now = Date.now();
  let alarmNo = null, changed = false;
  if (!opt.force) { alarmNo = await readAlarmNo(env); changed = alarmMem.lastNo === null || alarmNo !== alarmMem.lastNo; }
  const fallback = now - alarmMem.pollAt > 2 * 60000;
  if (!(opt.force || changed || fallback)) return { alarmNo, changed: false, polled: false };
  const r = await pollAlarms(env);
  alarmMem.pollAt = now; if (alarmNo !== null) alarmMem.lastNo = alarmNo; alarmMem.emg = null;
  const o = { lastNo: alarmMem.lastNo, pollAt: now, at: now };
  await edgePut(ALARM_STATE_URL, o, 21600);
  await kvSet(env, "iop_alarm_state", o).catch(() => {});
  return { alarmNo, changed, polled: true, new: r.new };
}
// Darurat aktif: dari memori (tanpa D1) selama aman; dimuat ulang dari D1 hanya setelah polling/konfirmasi.
async function emergenciesCached(env) {
  const now = Date.now(), ttl = alarmMem.emg && alarmMem.emg.length ? 30000 : 600000;
  if (alarmMem.emg && now - alarmMem.emgAt < ttl) return alarmMem.emg;
  alarmMem.emg = await activeEmergencies(env); alarmMem.emgAt = now;
  return alarmMem.emg;
}
// Semua familyId yang dikenal Worker (pagar geo, geofence, riwayat audit) + daftar manual opsional FAMILY_FIDS (pisah koma).
export async function familyFids(env) {
  const set = new Set(String(env.FAMILY_FIDS || "").split(/[,\s;]+/).map((x) => x.trim()).filter(Boolean));
  for (const q of ["SELECT DISTINCT fid FROM places", "SELECT DISTINCT fid FROM geo_state", "SELECT DISTINCT fid FROM audit_log WHERE fid IS NOT NULL ORDER BY id DESC LIMIT 50"]) {
    try { for (const r of ((await env.DB.prepare(q).all()).results || [])) if (r.fid) set.add(String(r.fid)); } catch (e) { /* tabel belum ada: lewati */ }
  }
  return [...set].filter((f) => FID_RE.test(f)).slice(0, 20);
}
// Alarm GS10G. SOS/darurat diperlakukan sama dengan SOS biasa: Telegram + FCM layar-penuh ke seluruh keluarga + Web Push + push APK (SOS_PUSH_URL).
// Tiap kanal berdiri sendiri (satu gagal tidak menggagalkan yang lain); hasilnya disimpan di kv "iop_last_notify" untuk diagnosis (/api/admin/iopgps-debug).
async function notifyAlarm(env, a, opt) {
  opt = opt || {};
  const hasPos = validLat(a.lat) && validLng(a.lng) && (a.lat || a.lng);
  const st = memState || null, sp = st && isNum(st.speed) ? Math.round(st.speed) : NaN;
  if (!a.emergency) {                                                                   // info ringan: Telegram polos saja (tanpa push/sirene)
    const when = new Date(a.alarmMs + (Number(env.TIMEZONE) || 7) * 3600000).toISOString().slice(0, 16).replace("T", " "), link = mapsLink(a.lat, a.lng);
    const text = `${a.kind === "alert" ? "ℹ️ Info" : "⚠️"} ${unitName(env)} — ${a.name}\n🕒 ${when} WIB${a.addr ? "\n📍 " + a.addr : ""}${link ? "\n🗺️ " + link : ""}`;
    const t = await telegram(env, text, { detail: true });
    return { id: a.id, emergency: false, at: Date.now(), telegram: !!t.ok, telegramError: t.error || null };
  }
  // v4.2.6 gerbang SOS kendaraan (bukan uji): jendela waktu 5-10 menit + status Konfirmasi Aman (ack) di D1 + cooldown 3-5 menit per jenis alarm.
  // Alarm yang ditahan langsung ditutup (dismissed_at) supaya tidak tampil "nyangkut" di layar keluarga dan tidak dipicu ulang polling/cron berikutnya.
  if (!opt.test) {
    const now = Date.now();
    let why = vehicleSuppressReason(env, { id: a.id, alarmMs: a.alarmMs }, now, await getVehicleAck(env));
    if (!why && !(await claimVehicleCooldown(env, a.kind || a.type, a.id, now))) why = "cooldown";
    if (why) {
      try { await env.DB.prepare("UPDATE processed_alarms SET dismissed_at=? WHERE alarm_id=? AND dismissed_at IS NULL").bind(now, String(a.id).slice(0, 80)).run(); } catch (e) { /* abaikan */ }
      alarmMem.emg = null;
      console.log("iop sos ditahan", JSON.stringify({ id: a.id, kind: a.kind, why }));
      return { id: a.id, emergency: true, at: now, suppressed: why };
    }
  }
  // Darurat (SOS fisik 1, cabut aki 11, getar parkir/anti-maling, zona aman): jalur terpadu sos.js, sumber "vehicle_gps" (terpisah dari SOS HP "family_hp").
  const ev = { id: a.id, source: "GPS_GS10G", kind: a.kind === "sos" ? "vehicle_sos" : a.kind, name: unitName(env), alarmMs: a.alarmMs, lat: hasPos ? a.lat : NaN, lng: hasPos ? a.lng : NaN, addr: a.addr, speed: sp, acc: st && typeof st.acc === "boolean" ? st.acc : undefined, voltage: st && isNum(st.voltageV) ? st.voltageV : NaN, test: !!opt.test,
    title: a.kind === "theft" ? "🚨 PERINGATAN ANTI-MALING" : a.kind === "battery" ? "🔌🚨 DARURAT AKI DICABUT" : "🆘 DARURAT SOS GPS", kindLabel: a.name + (a.type ? " (kode " + a.type + ")" : "") };
  const fids = opt.test ? [] : await familyFids(env).catch(() => []);
  const r = await fanout(env, ev, { fids, email: opt.test ? opt.email || null : null });
  const res = { id: a.id, emergency: true, at: Date.now(), test: !!opt.test, telegram: r.telegramOk, telegramError: r.telegramError || null, web: r.web, fcm: r.fcm, native: r.native, firestore: r.firestore };
  if (!opt.test) await kvSet(env, "iop_last_notify", res).catch(() => {});
  return res;
}
// Konfirmasi aman (dipakai tombol Telegram & rute dismiss): tutup alarm di D1 + matikan active_sos Firestore semua keluarga (sirine HP berhenti serentak).
export async function dismissEmergency(env, id, by) {
  const now = Date.now(), pref = id ? String(id).slice(0, 80) : "";
  // v4.2.6: simpan ack di D1 (sos_ack_state) SEBELUM menutup baris: alarm kendaraan dengan id ini / waktu <= sekarang tidak akan dipicu ulang polling/cron (walau portal masih menampilkannya).
  // Ack SOS HP (id "HP-...") tidak menyentuh status kendaraan: kedua jalur SOS terpisah.
  let ackIds = [];
  if (!pref || !pref.startsWith("HP-")) {
    try {
      const q = pref ? await env.DB.prepare("SELECT alarm_id FROM processed_alarms WHERE emergency=1 AND type <> 'HP_SOS' AND (alarm_id=? OR alarm_id LIKE ?)").bind(pref, pref.replace(/[%_]/g, "") + "%").all()
        : await env.DB.prepare("SELECT alarm_id FROM processed_alarms WHERE emergency=1 AND type <> 'HP_SOS' AND dismissed_at IS NULL").all();
      ackIds = ((q && q.results) || []).map((x) => x.alarm_id);
    } catch (e) { /* tabel belum ada */ }
    if (pref) ackIds.push(pref);
    await recordVehicleAck(env, { ids: ackIds, at: now, by });
  }
  const r = pref ? await env.DB.prepare("UPDATE processed_alarms SET dismissed_at=? WHERE emergency=1 AND dismissed_at IS NULL AND (alarm_id=? OR alarm_id LIKE ?)").bind(now, pref, pref.replace(/[%_]/g, "") + "%").run()
    : await env.DB.prepare("UPDATE processed_alarms SET dismissed_at=? WHERE emergency=1 AND dismissed_at IS NULL").bind(now).run();
  alarmMem.emg = null;
  const fids = await familyFids(env).catch(() => []);
  const cleared = await Promise.allSettled(fids.map((f) => clearActiveSos(env, f, by)));
  if (fcmReady(env)) await Promise.allSettled(fids.map((f) => broadcast(env, f, { type: "SOS_CLEARED", alarmId: pref, ackedAt: now, at: now }, { ttl: 60 })));   // data-only: sirine native di semua HP berhenti
  return { changed: (r.meta && r.meta.changes) || 0, families: fids.length, cleared: cleared.filter((x) => x.status === "fulfilled" && x.value).length, at: now, by: by || null, ackedAt: now };
}
// HANYA alarm hardware GPS tracker: SOS tombol HP (type HP_SOS) tidak pernah ikut status/notifikasi kendaraan.
async function activeEmergencies(env) {
  try {
    const r = await env.DB.prepare("SELECT alarm_id,type,name,alarm_ms,lat,lng,address FROM processed_alarms WHERE emergency=1 AND dismissed_at IS NULL AND type <> 'HP_SOS' AND alarm_ms > ? ORDER BY alarm_ms DESC LIMIT 5").bind(Date.now() - sosActiveTtlMs(env)).all();
    return (r && r.results) || [];
  } catch (e) { console.error("iop activeEmergencies", e && e.message); return []; }      // D1 bermasalah TIDAK boleh menggagalkan posisi/status tracker
}
async function recentAlarms(env, limit) {
  try {
    const r = await env.DB.prepare("SELECT alarm_id,type,name,alarm_ms,gps_ms,lat,lng,address,emergency,dismissed_at FROM processed_alarms ORDER BY alarm_ms DESC LIMIT ?").bind(Math.max(1, Math.min(50, limit | 0 || 20))).all();
    return (r && r.results) || [];
  } catch (e) { console.error("iop recentAlarms", e && e.message); return []; }
}

// ---------- kontrol tambahan: sensor, zona aman (geofence kendaraan) ----------
// Disimpan satu kunci kv "iop_ctl": { sensors: { senalm, moving, at }, zone: { radius, lat, lng, at, by, alertedAt } }.
const CTL_KEY = "iop_ctl", ZONE_RADII = [0, 50, 100, 250, 500];
const readCtl = async (env) => (await kvGet(env, CTL_KEY).catch(() => null)) || {};
async function writeCtl(env, patch) { const n = { ...(await readCtl(env)), ...patch }; await kvSet(env, CTL_KEY, n); return n; }
// instructionId perintah online dibaca dari [vars] (tidak ditebak di kode); tanpa id, perintah yang punya padanan SMS dialihkan ke SMS.
const CTL_ACTIONS = {
  REBOOT:     { env: "IOPGPS_INSTR_REBOOT", defId: 1015, bean: "md5", sms: "RESET", text: "RESET#", strong: true, label: "Reboot perangkat" },   // 1015 = instructionId resmi (capture); sandi MD5 ikut sebagai beanList[0]
  SENALM_ON:  { env: "IOPGPS_INSTR_SENALM_ON", sms: "SENALM_ON", text: "SENALM,ON,2#", sensor: "senalm", val: true, label: "Alarm getar ON" },
  SENALM_OFF: { env: "IOPGPS_INSTR_SENALM_OFF", sms: "SENALM_OFF", text: "SENALM,OFF#", strong: true, sensor: "senalm", val: false, label: "Alarm getar OFF" },
  MOVING_ON:  { env: "IOPGPS_INSTR_MOVING_ON", sms: "MOVING_ON", text: "MOVING,ON,100,2#", sensor: "moving", val: true, label: "Alarm gerakan ON" },
  MOVING_OFF: { env: "IOPGPS_INSTR_MOVING_OFF", sms: "MOVING_OFF", text: "MOVING,OFF#", strong: true, sensor: "moving", val: false, label: "Alarm gerakan OFF" },
};
const instrId = (env, def) => { const n = Number(String(env[def.env] || "").trim()); return Number.isInteger(n) && n > 0 ? n : (def.defId || 0); };
// Zona aman: saat Mode Parkir aktif dan motor bergeser > radius (+20 m toleransi drift) dari titik parkir => alarm kritis (sekali per pemasangan zona).
async function safeZoneTick(env, st) {
  if (!st || !st.online || !validLat(st.lat) || !validLng(st.lng)) return;
  const z = (await readCtl(env)).zone;
  if (!z || !z.radius || z.alertedAt || !validLat(z.lat) || !validLng(z.lng)) return;
  if (!(await parkingActive(env))) return;
  const d = distM(z, { lat: st.lat, lng: st.lng });
  if (d <= z.radius + 20) return;
  const now = Date.now(), id = "GEO-" + z.at, name = `ZONA AMAN DILANGGAR (>${z.radius} m)`, addr = `Bergeser ±${Math.round(d)} m dari titik parkir`;
  await writeCtl(env, { zone: { ...z, alertedAt: now } });
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO processed_alarms(alarm_id,imei,type,name,alarm_ms,gps_ms,lat,lng,address,emergency,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .bind(id, imeiOf(env), "GEO", name, now, now, st.lat, st.lng, addr, 1, now).run();
  if (ins && ins.meta && ins.meta.changes > 0) { alarmMem.emg = null; await notifyAlarm(env, { id, type: "GEO", kind: "theft", name, alarmMs: now, lat: st.lat, lng: st.lng, addr, emergency: 1 }); }
}
// ---------- Smart Parking Guard: auto-arm Mode Parkir Virtual ----------
// ACC ("12") mati > 5 menit DI LUAR Safe Zone rumah/kantor (tabel places) => Mode Parkir Virtual aktif (radius 50 m dari titik parkir);
// ACC menyala => nonaktif otomatis. Pengaturan manual pemilik (on true/false tanpa flag auto) tidak pernah ditimpa.
const AUTOPARK_MS = 5 * 60000, AUTOPARK_RADIUS = 50;
async function insideSafePlace(env, st) {
  try {
    const rows = (await env.DB.prepare("SELECT lat,lng,radius FROM places LIMIT 200").all()).results || [];
    return rows.some((p) => validLat(p.lat) && validLng(p.lng) && distM({ lat: p.lat, lng: p.lng }, { lat: st.lat, lng: st.lng }) <= (Number(p.radius) || 100));
  } catch (e) { return false; }                         // tabel places belum ada: anggap di luar Safe Zone
}
export async function autoParkTick(env, st) {
  if (!st || !st.online) return null;
  const park = (await kvGet(env, "iop_parking").catch(() => null)) || {};
  if (typeof park.on === "boolean" && !park.auto) return null;                   // manual / sensor virtual: jangan ditimpa
  const mem = (await kvGet(env, "iop_autopark").catch(() => null)) || {}, now = Date.now();
  if (st.engineRunning === true) {                                                // mesin menyala (engine.js; bukan ACC mentah) => lepas Mode Parkir otomatis
    if (mem.accOffSince || park.auto) await kvSet(env, "iop_autopark", { accOffSince: 0, at: now });
    if (park.auto && park.on === true) {
      await kvSet(env, "iop_parking", { on: null, at: now, by: "auto" });
      const ctl = await readCtl(env); if (ctl.zone && ctl.zone.by === "auto") await writeCtl(env, { zone: null });
      await telegram(env, `🅿️ ${unitName(env)}: Mode Parkir Virtual nonaktif (mesin menyala).`);
      return "disarmed";
    }
    return null;
  }
  if (!mem.accOffSince) { await kvSet(env, "iop_autopark", { accOffSince: now, at: now }); return null; }
  if (park.auto && park.on === true) return null;
  if (now - mem.accOffSince < AUTOPARK_MS || !validLat(st.lat) || !validLng(st.lng)) return null;
  if (await insideSafePlace(env, st)) return null;                                // di rumah/kantor: tidak diaktifkan
  await kvSet(env, "iop_parking", { on: true, auto: true, at: now, by: "auto", lat: st.lat, lng: st.lng });
  const ctl = await readCtl(env);
  if (!ctl.zone || !ctl.zone.radius) await writeCtl(env, { zone: { radius: AUTOPARK_RADIUS, lat: st.lat, lng: st.lng, at: now, by: "auto", alertedAt: 0 } });
  await telegram(env, `🅿️ ${unitName(env)}: Mode Parkir Virtual AKTIF otomatis (mesin mati > 5 menit di luar Safe Zone, radius ${AUTOPARK_RADIUS} m).`);
  return "armed";
}

export const voltageLevel = (env, st) => { const v = st && st.voltageV; if (v === null || v === undefined) return ""; return v === 0 ? "🔴 0 V" : v < (Number(env.BATTERY_LOW_V) || 11.8) ? "🟠 lemah" : "🟢 normal"; };
// ---------- Pemantau tegangan aki (kunci "49") ----------
// < BATTERY_LOW_V (bawaan 11,8 V) saat mesin mati => peringatan (maks 1x / 6 jam); mendadak 0 V dari >= 5 V => kabel aki dicabut (maks 1x / 30 menit).
export async function voltageTick(env, st) {
  if (!st || !st.online || st.voltageV === null || st.voltageV === undefined) return null;
  const v = st.voltageV, now = Date.now(), low = Number(env.BATTERY_LOW_V) || 11.8;
  const m = (await kvGet(env, "iop_volt").catch(() => null)) || {}, prev = Number.isFinite(m.v) ? m.v : null;
  const n = { v, at: now, lowAt: m.lowAt || 0, zeroAt: m.zeroAt || 0 };
  let kind = null, title = "", body = "";
  if (v === 0 && prev !== null && prev >= 5 && now - n.zeroAt > 30 * 60000) { kind = "cut"; n.zeroAt = now; title = "🔌 Tegangan aki 0 V"; body = `${unitName(env)}: tegangan aki mendadak 0 V (sebelumnya ${prev.toFixed(1)} V). Kabel aki kemungkinan dicabut.`; }
  else if (v > 0 && v < low && st.engineRunning !== true && now - n.lowAt > 6 * 3600000) { kind = "low"; n.lowAt = now; title = "🪫 Aki motor lemah"; body = `${unitName(env)}: tegangan aki ${v.toFixed(1)} V (< ${low} V) saat mesin mati. Segera cek/charge aki.`; }
  if (v >= low + 0.4) n.lowAt = 0;
  if (v >= 5) n.zeroAt = 0;
  if (kind || prev === null || Math.abs(v - prev) >= 0.3 || now - (m.at || 0) > 10 * 60000) await kvSet(env, "iop_volt", n).catch(() => {});
  if (kind) {
    await Promise.allSettled([
      telegram(env, `${title}\n${body}`),
      pushAll(env, { kind: "alert", title, body, ts: now, tag: "volt-" + kind, url: "./?sos=0&volt=1" }, { urgency: "high", ttl: 6 * 3600 }),
    ]);
  }
  return kind;
}

async function virtualSensor(env, who, def) {
  const now = Date.now(), ctl = await readCtl(env), sensors = { ...(ctl.sensors || {}), [def.sensor]: def.val, at: now, virtual: true };
  const other = def.sensor === "senalm" ? "moving" : "senalm";
  await writeCtl(env, { sensors });
  if (def.val) {
    await kvSet(env, "iop_parking", { on: true, auto: false, virtual: true, at: now, by: who.email });
    if (!ctl.zone || !ctl.zone.radius) {
      const st = await refreshState(env, false).catch(() => null);
      if (st && st.online && validLat(st.lat) && validLng(st.lng)) await writeCtl(env, { zone: { radius: AUTOPARK_RADIUS, lat: st.lat, lng: st.lng, at: now, by: "virtual", alertedAt: 0 } });
    }
  } else if (sensors[other] !== true) {
    await kvSet(env, "iop_parking", { on: null, at: now, by: who.email });
    const c2 = await readCtl(env); if (c2.zone && c2.zone.by === "virtual") await writeCtl(env, { zone: null });
  }
  return { on: !!def.val, sensors: { senalm: sensors.senalm === true, moving: sensors.moving === true } };
}
// Riwayat dari portal (hanya rentang <= 24 jam, dipecah 6 jam => maks 4 subrequest). Gagal = lanjut dengan D1 saja.
async function portalTrack(env, from, to) {
  const path = String(env.IOPGPS_TRACK_PATH || "/rest/loadage/device/track/history");
  if (!/^\/rest\/[A-Za-z0-9/_-]+$/.test(path)) return [];
  const chunk = Math.max(6, Math.min(12, Number(env.HISTORY_CHUNK_HOURS) || 6)) * 3600000, div = env.IOPGPS_TS_UNIT === "s" ? 1000 : 1, jobs = [];
  for (let a = from; a < to && jobs.length < 4; a += chunk) jobs.push([a, Math.min(to, a + chunk)]);
  const res = await Promise.all(jobs.map(async ([a, b]) => {
    try { return parsePortalTrack(await iopFetch(env, `${path}?imei=${imeiOf(env)}&startTime=${Math.floor(a / div)}&endTime=${Math.floor(b / div)}&mapType=0&v=${Date.now()}&lang=id&source=25`)); } catch (e) { return []; }
  }));
  return res.flat();
}
const histMem = new Map();      // cache isolate: rentang berjalan 30 dtk, hari yang sudah lewat 10 menit

// ---------- v4.2.10: Geofence-Triggered CCTV Capture ----------
// Terisolasi penuh: captureTick tidak pernah melempar error & dibatasi watchdog; dijalankan paralel dengan sisa siklus iopTick (mileage, pembersihan) dan baru di-await di akhir.
// "SOS aktif" = ada darurat kendaraan yang belum ditutup (SOS tombol, aki dicabut, pengapian, anti-maling) — sumber yang sama dengan status.emergencies.
function runCctvCapture(env, st) {
  return captureTick(env, st, {
    sosActive: async () => ((await emergenciesCached(env).catch(() => [])) || []).length > 0,
    lock: () => getLock(env),
    tg: { cfg: telegramConfig(env), text: telegram },
  }).catch((e) => { console.error("iop cctv capture", e && e.message); return null; });
}

// ---------- cron ----------
export async function iopTick(env) {
  const t0 = Date.now();
  if (!env.DB || !(await iopConfigured(env))) return;
  const h = await kvGet(env, "iopgps_health");
  if (h && h.ok === false) {                                                   // sesi mati: jangan menghantam portal tiap menit
    if (autoLoginReady(env)) { if (await loginBlockedNow(env)) return; }       // login otomatis: tunggu jeda/backoff D1 selesai
    else if (Date.now() - (h.at || 0) < 10 * 60000) return;
  }
  const tickState = await refreshState(env, true).catch((e) => { console.error("iop state", e && e.error); return null; });
  if (!tickState) {                                                            // portal gagal: waktu tetap berjalan; sesi ditutup bila telemetri hilang > 15 menit (tidak menebak)
    const tr = await engineTick(env, { online: false }).catch(() => null);
    if (tr && tr.transition) await rideTransition(env, null, tr).catch(() => {});
  }
  if (tickState) {
    await autoParkTick(env, tickState).catch((e) => console.error("iop autopark", e && e.message));    // dulu: agar safeZoneTick memakai status parkir terbaru
    await safeZoneTick(env, tickState).catch((e) => console.error("iop safezone", e && e.message));
    await voltageTick(env, tickState).catch((e) => console.error("iop voltage", e && e.message));
    // v4.2.5 REAL-TIME: begitu posisi segar ditarik dari IOPGPS, langsung evaluasi (1) lingkaran geofence aktif keluarga (inside->outside = Telegram + Web Push + FCM
    // dari Worker) dan (2) radius Kunci Parkir Pintar. Berjalan paralel; satu gagal tidak menahan yang lain. Kunci Parkir dipindah dari smartTick ke sini
    // supaya memakai titik yang sama persis dengan yang baru ditarik (bukan salinan cache) dan tidak terhitung dua kali per menit.
    await Promise.all([
      vehicleGeofenceTick(env, tickState).catch((e) => console.error("iop geofence", e && e.message)),
      tickState && tickState.online ? cctvProximityTick(env, { entityId: "vehicle:gs10g", kind: "vehicle", name: unitName(env), lat: tickState.lat, lng: tickState.lng, speedKmh: tickState.speed, acc: 0, at: Math.min(tickState.gpsMs || tickState.serverMs || Date.now(), Date.now()) }).catch((e) => console.error("iop cctv-near", e && e.message)) : null,
      parkingLockTick(env, tickState, () => familyFids(env)).catch((e) => console.error("iop parkinglock", e && e.message)),
    ]);
  }
  await alarmCheck(env, {}).catch((e) => console.error("iop alarms", e && e.error));
  const capP = tickState ? runCctvCapture(env, tickState) : null;                  // setelah alarmCheck: SOS baru sudah tercatat; alarm/SOS tidak pernah menunggu klip CCTV
  if (new Date().getUTCMinutes() % 5 === 0) await readMileage(env, true).catch(() => {});
  if (new Date().getUTCMinutes() === 7) { await pruneNearClips(env).catch(() => {}); await env.DB.prepare("DELETE FROM processed_alarms WHERE created_at < ?").bind(Date.now() - 120 * 86400000).run().catch(() => {}); await pruneTrack(env, 180); await pruneCaptures(env); }   // log + klip CCTV > 7 hari
  if (capP) await capP;
  if (tickState && tickState.engineRunning === true) await rideBurst(env, t0);
}
// Cron minimum 1 menit. Saat berkendara, sisa menit diisi polling IOPGPS tiap ~15 dtk (RIDE_BURST_ROUNDS, bawaan 3 putaran; 0 = nonaktif).
// Hanya aktif saat mesin hidup, sehingga motor parkir tidak menambah pemakaian kuota. Berhenti sendiri bila mesin mati / portal gagal / mendekati 55 dtk.
async function rideBurst(env, t0) {
  const rounds = Math.max(0, Math.min(3, env.RIDE_BURST_ROUNDS === undefined ? 3 : Number(env.RIDE_BURST_ROUNDS) || 0));
  const gap = Math.max(10, Math.min(20, Number(env.RIDE_BURST_SEC) || 15)) * 1000;
  for (let i = 0; i < rounds; i++) {
    if (Date.now() - t0 + gap > 55000) break;
    await new Promise((r) => setTimeout(r, gap));
    const s = await refreshState(env, true).catch(() => null);
    if (!s || s.engineRunning !== true) break;
  }
}

// ---------- status eksekusi perintah (Cut-Off / Restore) ----------
// Tabel device_command_status (schema.sql / migrasi 0007). Eksekusi diverifikasi dari perubahan relay kunci "14" (status/list) atau
// GET /rest/instruction/history; alarm 141 (Cut-Off berhasil) / 142 (Restore berhasil) ikut menandai selesai.
let cmdTblReady = false;
async function ensureCmdTable(env) {
  if (cmdTblReady || !env.DB) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS device_command_status (id TEXT PRIMARY KEY, action TEXT NOT NULL, expected_cut INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)").run();
  cmdTblReady = true;
}
async function confirmCommandByAlarm(env, cut) {
  await ensureCmdTable(env);
  const now = Date.now();
  await env.DB.prepare("UPDATE device_command_status SET status='done', message='alarm', updated_at=? WHERE status='pending' AND expected_cut=? AND created_at>?").bind(now, cut ? 1 : 0, now - 15 * 60000).run();
}
export async function commandStatus(env, id) {
  await ensureCmdTable(env);
  const now = Date.now();
  const row = id ? await env.DB.prepare("SELECT * FROM device_command_status WHERE id=?").bind(id).first() : await env.DB.prepare("SELECT * FROM device_command_status ORDER BY created_at DESC LIMIT 1").first();
  if (!row) throw fail(404, "perintah tidak ditemukan", "no_command");
  const cut = !!row.expected_cut;
  let status = row.status, via = row.message || null, st = null;
  if (status === "pending") {
    st = await refreshState(env, true).catch(() => null);
    if (st && st.online && st.relayCut !== null && st.relayCut !== undefined && !!st.relayCut === cut && now - row.created_at > 1500) { status = "done"; via = "relay"; }
    if (status === "pending" && now - row.created_at > 4000) {
      try {
        const j = await iopFetch(env, `/rest/instruction/history?imei=${imeiOf(env)}&currentPage=1&pageSize=10&v=${now}&lang=id&source=25`);
        const list = rowsOf(j);
        const hit = list.find((r) => String(pick(r, ["historyId", "id", "instructionHistoryId"]) ?? "") === String(row.id))
          || list.find((r) => Number(pick(r, ["instructionId", "instructId"])) === (cut ? 15 : 16) && (toMs(pick(r, ["createTime", "sendTime", "time", "createdAt"])) || 0) >= row.created_at - 60000);
        if (hit) {
          const txt = String(pick(hit, ["statusName", "resultMsg", "resultStatus", "result", "executeResult", "status", "state"]) ?? "");
          if (/berhasil|sukses|success|成功|executed|done/i.test(txt)) { status = "done"; via = "history"; }
          else if (/gagal|fail|reject|ditolak|失败|error/i.test(txt)) { status = "failed"; via = "history"; }
        }
      } catch (e) { /* riwayat tidak terjangkau: lanjut mengandalkan relay */ }
    }
    if (status === "pending" && now - row.created_at > 120000) status = "timeout";
    if (status !== row.status) await env.DB.prepare("UPDATE device_command_status SET status=?, message=?, updated_at=? WHERE id=?").bind(status, via, now, row.id).run().catch(() => {});
  }
  const texts = { pending: "⏳ Menunggu sinyal motor...", done: cut ? "✅ Mesin berhasil diputus" : "✅ Mesin berhasil dinyalakan", failed: "❌ Perintah ditolak/gagal dieksekusi perangkat", timeout: "⚠️ Motor belum merespons (offline?). Perintah dijalankan saat motor online kembali." };
  return { ok: true, id: row.id, action: cut ? "STOP_ENGINE" : "RESTORE_ENGINE", status, message: texts[status] || texts.pending, via, relayCut: st && st.relayCut !== undefined ? st.relayCut : null, online: st ? !!st.online : null, elapsedSec: Math.round((now - row.created_at) / 1000) };
}
// ---------- perintah mesin ----------
const ACTIONS = { STOP_ENGINE: { id: 15, cut: true, label: "Matikan mesin" }, RESTORE_ENGINE: { id: 16, cut: false, label: "Nyalakan mesin" } };
export async function sendEngineCommand(env, req, who, body) {
  const act = ACTIONS[String(body.action || "")];
  if (!act) throw fail(400, "action harus STOP_ENGINE atau RESTORE_ENGINE", "bad_action");
  const md5 = passwordMd5(env);
  if (!MD5_RE.test(md5)) throw fail(500, md5
    ? `IOPGPS_PASSWORD_MD5 di Worker berisi ${md5.length} karakter${/^[a-f0-9]+$/i.test(md5) ? "" : " dan ada karakter non-heksadesimal"}; harus tepat 32 karakter heksadesimal (MD5 sandi, bukan SHA-256).`
    : "IOPGPS_PASSWORD_MD5 belum sampai ke Worker. Jalankan ulang workflow Deploy GPS Worker setelah mengisi secret GitHub (GPS_IOPGPS_PASSWORD_MD5).", "config");
  let speed = null;
  if (act.cut) {
    if (body.confirm !== true) throw fail(400, "perlu konfirmasi (confirm:true)", "need_confirm");
    const st = await refreshState(env, true).catch(() => null);      // abaikan cache: kecepatan harus data terbaru
    speed = st ? st.speed : null;
    if ((speed === null || speed > 10) && body.force !== true)
      throw fail(409, speed === null ? "kecepatan tidak diketahui; kirim force:true bila yakin" : `motor sedang melaju ${Math.round(speed)} km/jam; mematikan mesin saat bergerak berbahaya`, "vehicle_moving", { speed });
  }
  const j = await iopFetch(env, `/rest/instruction?v=${Date.now()}&lang=id&source=25`, {
    method: "POST", body: { instructionParameterBeans: { beanList: [{ value: md5 }] }, instructionId: act.id, imei: imeiOf(env), platformType: 1 },
  });
  const ok = !!(j && ((j.resultBean && j.resultBean.code === 0) || (j.resultStatusBean && j.resultStatusBean.code === 0)));
  const msg = ok ? "terkirim" : cleanText((j && ((j.resultBean && (j.resultBean.msg || j.resultBean.message)) || j.msg || j.message)) || "ditolak portal/perangkat", 120);
  const cmdId = String(j && j.historyId ? j.historyId : "C" + Date.now()).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "C" + Date.now();
  if (ok) {
    await kvSet(env, "iop_relay", { cut: act.cut, at: Date.now(), by: who.email });
    try { await ensureCmdTable(env); await env.DB.prepare("INSERT OR REPLACE INTO device_command_status(id,action,expected_cut,status,message,created_at,updated_at) VALUES(?,?,?,?,?,?,?)").bind(cmdId, act.cut ? "STOP_ENGINE" : "RESTORE_ENGINE", act.cut ? 1 : 0, "pending", null, Date.now(), Date.now()).run(); } catch (e) { /* abaikan */ }
  }
  await env.DB.prepare("INSERT INTO command_log(at,email,action,command,ok,via,reply) VALUES(?,?,?,?,?,?,?)")
    .bind(Date.now(), who.email, act.cut ? "iop_stop_engine" : "iop_restore_engine", String(act.id), ok ? 1 : 0, "iopgps", JSON.stringify({ code: j && j.resultBean && j.resultBean.code, hid: j && j.historyId, msg }).slice(0, 300)).run().catch(() => {});
  await audit(env, req, who, "iop_" + (act.cut ? "stop_engine" : "restore_engine"), null, { ok, speed, force: body.force === true });
  if (ok) await telegram(env, `🔧 ${unitName(env)}: ${act.label} dikirim oleh ${who.email}${speed !== null ? ` (kecepatan ${Math.round(speed)} km/jam)` : ""}`);
  return { ok, message: msg, action: body.action, historyId: j && j.historyId || null, commandId: ok ? cmdId : null, status: ok ? "pending" : "failed", statusText: ok ? "⏳ Menunggu sinyal motor..." : msg, note: ok ? "Perintah diterima portal; eksekusi menunggu perangkat online." : undefined };
}

// Perintah SMS GS10G (WanWayTech). Format resmi; semuanya diakhiri "#".
const SMS_CMDS = {
  SOS_ADD:      { label: "Daftarkan Nomor SOS", needNumbers: true, build: (n) => "SOS,A," + n.join(",") + "#" },
  SOS_DEL:      { label: "Hapus Nomor SOS", build: () => "SOS,D,1,2,3#" },
  CENTER_SET:   { label: "Atur Nomor Pusat (Admin)", needNumbers: true, build: (n) => "CENTER,A," + n[0] + "#" },
  WHERE:        { label: "Cek Lokasi (WHERE)", build: () => "WHERE#" },
  URL:          { label: "Cek Lokasi (URL)", build: () => "URL#" },
  STATUS:       { label: "Cek Status", build: () => "STATUS#" },
  PARAM:        { label: "Cek Parameter", build: () => "PARAM#" },
  MOVING_ON:    { label: "Aktifkan Alarm Gerakan", build: () => "MOVING,ON,100,2#" },
  MOVING_OFF:   { label: "Matikan Alarm Gerakan", build: () => "MOVING,OFF#" },
  SENALM_ON:    { label: "Aktifkan Alarm Getar", build: () => "SENALM,ON,2#" },
  SENALM_OFF:   { label: "Matikan Alarm Getar", build: () => "SENALM,OFF#" },
  RELAY_CUT:    { label: "Potong Mesin (SMS)", strong: true, build: () => "RELAY,1#" },
  RELAY_RESTORE:{ label: "Pulihkan Mesin (SMS)", strong: true, build: () => "RELAY,0#" },
  RESET:        { label: "Reboot GPS", build: () => "RESET#" },
};
// ---------- pembungkus rute ----------
const CMD_ROLES = (env, who) => who.role === "owner" || (who.role === "family" && env.FAMILY_CAN_COMMAND !== "0");
// Perintah kritis (matikan/nyalakan mesin, ganti token, reset sesi): kode Authenticator 6 digit WAJIB di tiap permintaan
// (jendela +-1 langkah; kode yang sudah dipakai ditolak lewat tabel used_totp_codes). 5 gagal / menit per IP atau akun => blokir 5 menit.
async function strongGate(req, env, who, scope, body) {
  const ip = clientIp(req), kIp = "fail:" + scope + ":ip:" + ip, kAcc = "fail:" + scope + ":acc:" + String(who.email).slice(0, 80);
  await assertNotBlocked(env, kIp); await assertNotBlocked(env, kAcc);
  try {
    // Anti-replay (B.2): X-Request-Timestamp (<= 30 dtk) + X-Request-Nonce sekali pakai + X-WebAuthn-Assertion; mesin: maks 5 perintah / 5 menit.
    await replayGuard(env, req, who, body, { machine: scope === "engine" });
    // Sidik jari (WebAuthn) diprioritaskan; bila body.assertion tidak ada => TOTP 6 digit seperti sebelumnya.
    if (body && body.assertion) { await bioVerifyAssertion(env, req, who, body.assertion); delete body.assertion; if (body) body.__via = "biometric"; }
    else await totpAttempt(req, env, req.headers.get("x-totp"), "command");
  }
  catch (e) {
    if (e && ["totp_invalid", "totp_format", "bio_sig", "bio_challenge", "bio_counter", "bio_unknown", "bio_uv", "bio_authdata"].includes(e.code)) { await recordFailure(env, kIp, 5, 60, 300); await recordFailure(env, kAcc, 5, 60, 300); }
    await securityAudit(env, req, who, scope + "_auth_fail", false, { code: e && e.code || null, action: body && body.action ? String(body.action).slice(0, 20) : null });
    throw e;
  }
  await clearFailures(env, kIp); await clearFailures(env, kAcc);
}
// Pesan galat untuk klien: detail dari portal/konfigurasi hanya untuk pemilik; selain itu generik. Tidak pernah ada header/cookie/stack trace.
function safeMsg(e, owner) {
  const code = e && e.code;
  if (code && (/^iop_/.test(code) || code === "config" || code === "ssrf")) return owner ? cleanText(String((e && e.error) || "gagal"), 200) : "layanan GPS sementara tidak tersedia";
  return cleanText(String((e && (e.error || e.message)) || "gagal"), 160);
}
async function wrap(req, env, write, fn) {
  const methods = "GET, POST, OPTIONS";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...corsFor(env, req, methods) } });
  let owner = false;
  try {
    if (write && !originOk(env, req)) throw fail(403, "asal permintaan tidak diizinkan", "bad_origin");
    await rateLimit(env, "ip:iop:" + clientIp(req), 120, 60);
    const u = new URL(req.url);
    const who = await authenticate(req, env, u, u.pathname);
    owner = who.role === "owner";
    await rateLimit(env, "who:iop:" + who.email, Math.max(10, Number(env.API_RATE_PER_MIN) || 30), 60);   // maks 30 request API / menit / akun (429)
    return await fn(who, u);
  } catch (e) {
    if (e instanceof HttpError) return reply(env, req, { ok: false, code: e.code, error: e.message }, e.status);
    if (e && e.httpStatus) { if (e.httpStatus >= 500) console.error("iop route", e.code, e.error); return reply(env, req, { ok: false, code: e.code, error: safeMsg(e, owner), ...(e.speed !== undefined ? { speed: e.speed } : {}) }, e.httpStatus); }
    console.error("iop route", new URL(req.url).pathname, e && e.name, e && e.message, String((e && e.stack) || "").split("\n").slice(0, 3).join(" | ").slice(0, 300));
    return reply(env, req, { ok: false, error: "gagal memproses" }, 500);
  }
}
// Versi ringan untuk polling berfrekuensi tinggi (alarm-ping): autentikasi + batas laju MEMORI saja => nol baca/tulis D1.
async function wrapLight(req, env, fn) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...corsFor(env, req, "GET, OPTIONS") } });
  let owner = false;
  try {
    if (req.method !== "GET") throw fail(405, "gunakan GET", "method");
    rateLimitMem("ip:alp:" + clientIp(req), 60, 60);
    const u = new URL(req.url);
    const who = await authenticate(req, env, u, u.pathname);
    owner = who.role === "owner";
    rateLimitMem("who:alp:" + who.email, 30, 60);
    return await fn(who, u);
  } catch (e) {
    if (e instanceof HttpError) return reply(env, req, { ok: false, code: e.code, error: e.message }, e.status);
    if (e && e.httpStatus) return reply(env, req, { ok: false, code: e.code, error: safeMsg(e, owner) }, e.httpStatus);
    console.error("iop light", e && e.name, e && e.message, String((e && e.stack) || "").split("\n").slice(0, 3).join(" | ").slice(0, 300));
    return reply(env, req, { ok: false, error: "gagal memproses" }, 500);
  }
}
function sampleFields(raw) {                    // hanya NAMA field dari contoh respons portal, tidak pernah nilainya
  try { const o = JSON.parse(raw && raw.device); return o && typeof o === "object" ? Object.keys(o).slice(0, 80) : null; } catch (e) { return null; }
}
const aliasCheck = (u) => { const d = u.searchParams.get("device"); if (d && d !== DEVICE_ALIAS) throw fail(400, "perangkat tidak dikenal", "bad_device"); };
const readJson = async (req) => { const t = await req.text(); if (t.length > 4000) throw fail(413, "terlalu besar", "too_big"); try { return JSON.parse(t || "{}"); } catch (e) { throw fail(400, "JSON rusak", "bad_json"); } };

async function buildStatus(env, who, fresh) {
  let st = await kvGet(env, "iop_state").catch(() => null), err = null;
  const liveMs = st && (st.engineRunning === true || Number(st.speed) > 0) ? 12000 : 45000;      // motor jalan: spidometer butuh data <= 12 dtk (refreshState tetap cache 10 dtk)
    if (fresh || !st || Date.now() - (Number(st.at) || 0) > liveMs) { try { st = await refreshState(env, !!fresh); } catch (e) { err = e; if (!st) throw e; } }
  st = enforceFreshness(st, Date.now(), statusLimit(env));       // data tersimpan ikut menua: tracker mati tidak pernah tampil bergerak
  const eng = await engineView(env, st).catch(() => ({ engineRunning: false, engineLabel: "" }));      // mesin hidup dihitung ulang terhadap umur data (tanpa menulis)
  const tz0 = Number(env.TIMEZONE) || 7, srv = await tripTotals(env, Date.now(), tz0).catch(() => null), ride = await rideLive(env).catch(() => null), odo = await kvGet(env, "odo_offset_km").catch(() => null);
  const ml = await readMileage(env, false).catch(() => null);
  const still = await kvGet(env, "trk_stationary").catch(() => null);
  const health = (await kvGet(env, "iopgps_health").catch(() => null)) || { ok: true };
  const park = await kvGet(env, "iop_parking").catch(() => null);
  const ctl = await readCtl(env);
  return {
    ok: true, serverTime: Date.now(), canCommand: CMD_ROLES(env, who), isOwner: who.role === "owner",
    device: { id: DEVICE_ALIAS, label: unitName(env), online: st.online, acc: st.acc, engineRunning: eng.engineRunning, engineReason: eng.engineReason || null, engineSince: eng.engineSince || null, engineLabel: eng.engineLabel || "", ride, lat: st.lat, lng: st.lng, speedKmh: Math.round(st.speed || 0), heading: st.heading, gpsMs: st.gpsMs, serverMs: st.serverMs, fetchedAt: st.at,
      satellites: st.satellites ?? null, gsmSignal: st.gsmSignal ?? null, voltageV: st.voltageV ?? null, stateDuration: st.stateDuration || null, relayCut: st.relayCut ?? null, model: st.model || null, motionState: st.motionState ?? 0, stateChangeMs: st.stateChangeMs || null,
      dataAgeSec: st.ageSec, lastSeenMs: st.lastSeenMs || null, offlineReason: st.online ? null : (st.portalOnline ? "data_stale" : "portal_offline") },
    relay: await relayInfo(env, st), mileage: ml ? { todayKm: Math.max(ml.today, srv ? srv.todayKm : 0), totalKm: odo && srv ? Math.round((srv.totalKm + odo.km) * 100) / 100 : Math.max(ml.total, srv ? srv.totalKm : 0), calibrated: !!(odo && srv), offsetKm: odo ? odo.km : 0, at: ml.at, server: srv } : (srv ? { todayKm: srv.todayKm, totalKm: srv.totalKm, at: Date.now(), server: srv } : null),
    stationarySince: st.online ? (still && still.since || null) : null, emergencies: await activeEmergencies(env), alarms: await recentAlarms(env, 10),
    parking: { on: !!(park && park.on === true), mode: park && typeof park.on === "boolean" && !park.auto ? "manual" : "auto", armedAuto: !!(park && park.auto && park.on === true), virtual: !!(park && park.virtual), since: park && park.on === true ? park.at || null : null },
    parkingLock: await getLock(env),
    cctvCapture: await getCaptureStatus(env, false).catch(() => null),
    sensors: { senalm: ctl.sensors && typeof ctl.sensors.senalm === "boolean" ? ctl.sensors.senalm : null, moving: ctl.sensors && typeof ctl.sensors.moving === "boolean" ? ctl.sensors.moving : null },
    safeZone: ctl.zone && ctl.zone.radius ? { radius: ctl.zone.radius, armed: !ctl.zone.alertedAt, alertedAt: ctl.zone.alertedAt || null, at: ctl.zone.at } : null,
    controls: { reboot: !!instrId(env, CTL_ACTIONS.REBOOT), senalm: !!instrId(env, CTL_ACTIONS.SENALM_ON), moving: !!instrId(env, CTL_ACTIONS.MOVING_ON) },
    hasVoice: !!simNumber(env), health: { ok: health.ok !== false, reason: health.reason || null },
    warning: err ? "data langsung gagal, memakai data tersimpan" : null,
  };
}

export async function handleIop(req, env, ctx) {
  const path = new URL(req.url).pathname;
  if (path === "/api/device/status") return wrap(req, env, false, async (who, u) => reply(env, req, await buildStatus(env, who, u.searchParams.get("fresh") === "1")));
  if (path === "/api/device/alarms") return wrap(req, env, false, async (who, u) => reply(env, req, { ok: true, rows: await recentAlarms(env, Number(u.searchParams.get("limit")) || 30), emergencies: await activeEmergencies(env) }));
  if (path === "/api/device/stats") return wrap(req, env, false, async (who, u) => {
    aliasCheck(u);
    const from = Number(u.searchParams.get("from")), to = Number(u.searchParams.get("to"));
    if (!isNum(from) || !isNum(to) || to <= from || to - from > 31 * 86400000 || to > Date.now() + 86400000) throw fail(400, "rentang waktu tidak valid (maks 31 hari, ms)", "bad_range");
    const div = env.IOPGPS_TS_UNIT === "s" ? 1000 : 1;
    const j = await iopFetch(env, `/rest/device/statistics/move/total?startTime=${Math.floor(from / div)}&endTime=${Math.floor(to / div)}&imei=${imeiOf(env)}`);
    const r = (j && Array.isArray(j.data) && j.data[0]) || {};
    return reply(env, req, { ok: true, miles: Number(r.miles) || 0, durationSec: Number(r.duration) || 0, runTimeSec: Number(r.runTime) || 0, stayTimeSec: Number(r.stayTime) || 0, overspeed: Number(r.overspeed) || 0 });
  });
  if (path === "/api/device/alarms/dismiss") return wrap(req, env, true, async (who) => {
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mengonfirmasi alarm", "forbidden_role");
    const b = await readJson(req), id = b.id ? String(b.id).slice(0, 80) : null;
    const dr = await dismissEmergency(env, id, who.email), r = { meta: { changes: dr.changed } };
    await audit(env, req, who, "iop_alarm_dismiss", null, { id: id || "all" });
    await securityAudit(env, req, who, "alarm_ack", true, { id: id || "all", via: b.via === "siren" ? "siren" : "button" });
    return reply(env, req, { ok: true, changed: (r.meta && r.meta.changes) || 0, ackedAt: dr.ackedAt || Date.now() });
  });
  if (path === "/api/device/alarm-ping") return wrapLight(req, env, async (who) => {      // dipanggil tiap 6 dtk saat layar terbuka; nol D1 saat aman
    let info = { alarmNo: null, changed: false, polled: false }, warning = null;
    try { info = await alarmCheck(env, {}); } catch (e) { warning = "portal tidak terjangkau"; }
    const now = Date.now();
    const emg = await emergenciesCached(env).catch(() => []);
    const list = emg.map((a) => ({ id: a.alarm_id, type: a.type, kind: kindOfType(env, a.type), title: a.name, alarmMs: a.alarm_ms, ageSec: Math.max(0, Math.floor((now - a.alarm_ms) / 1000)), lat: a.lat, lng: a.lng, address: a.address || "" }));
    return reply(env, req, { ok: true, t: now, alarmNo: info.alarmNo, changed: !!info.changed, polled: !!info.polled, emergencies: list, hasNew: list.some((x) => x.ageSec < 120), warning });
  });
  if (path === "/api/device/parking" || path === "/api/device/parking-mode") return wrap(req, env, req.method !== "GET", async (who) => {      // Mode Parkir Virtual: true / false = manual, null = otomatis (Smart Parking Guard: ACC mati > 5 menit di luar Safe Zone)
    if (req.method === "GET") { const o = await kvGet(env, "iop_parking").catch(() => null); return reply(env, req, { ok: true, on: o && typeof o.on === "boolean" ? o.on : null }); }
    if (req.method !== "POST") throw fail(405, "gunakan GET/POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mengubah Mode Parkir", "forbidden_role");
    const b = await readJson(req);
    if (b.on !== true && b.on !== false && b.on !== null) throw fail(400, "on harus true, false, atau null", "bad_body");
    await kvSet(env, "iop_parking", { on: b.on, at: Date.now(), by: who.email });
    await securityAudit(env, req, who, "parking_mode", true, { on: b.on });
    return reply(env, req, { ok: true, on: b.on });
  });
  if (path === "/api/device/parking-lock") return wrap(req, env, req.method !== "GET", async (who) => {      // Kunci Parkir Pintar: GET status | POST { action: on|off|radius|reanchor, radiusM? }
    if (req.method === "GET") return reply(env, req, { ok: true, lock: await getLock(env) });
    if (req.method !== "POST") throw fail(405, "gunakan GET/POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mengubah Kunci Parkir", "forbidden_role");
    await rateLimit(env, "who:plock:" + who.email, 10, 60);
    const b = await readJson(req), act = String(b.action || "");
    if (!["on", "off", "radius", "reanchor"].includes(act)) throw fail(400, "action harus on, off, radius, atau reanchor", "bad_body");
    if ((act === "radius" || (act === "on" && b.radiusM !== undefined)) && !(Number(b.radiusM) >= 10 && Number(b.radiusM) <= 100)) throw fail(400, "radiusM harus 10-100 meter", "bad_body");
    const lock = await setLock(env, who, act, b.radiusM);
    await securityAudit(env, req, who, "parking_lock", true, { action: act, radiusM: lock.radiusM });
    return reply(env, req, { ok: true, lock });
  });
  if (path === "/api/device/cctv-capture") return wrap(req, env, req.method !== "GET", async (who) => {      // Rekam CCTV Otomatis: GET status (+5 log terakhir tanpa URL/kunci R2) | POST { mode: off|parking_or_sos|always_moving }
    if (req.method === "GET") return reply(env, req, { ok: true, capture: { ...(await getCaptureStatus(env, true)), auto: await getAutoSwitches(env) } });
    if (req.method !== "POST") throw fail(405, "gunakan GET/POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mengubah Rekam CCTV Otomatis", "forbidden_role");
    await rateLimit(env, "who:cctvcap:" + who.email, 10, 60);
    const b = await readJson(req);
    if (b.mode === undefined && (typeof b.motor === "boolean" || typeof b.family === "boolean")) {        // sakelar rekam otomatis dekat-CCTV: { motor?: bool, family?: bool }
      if (typeof b.motor === "boolean") await setAutoSwitch(env, "motor", b.motor);
      if (typeof b.family === "boolean") await setAutoSwitch(env, "family", b.family);
      await securityAudit(env, req, who, "cctv_auto_switch", true, { motor: b.motor, family: b.family });
      return reply(env, req, { ok: true, capture: { ...(await getCaptureStatus(env, true)), auto: await getAutoSwitches(env) } });
    }
    const mode = String(b.mode || "");
    if (!CAPTURE_MODES.includes(mode)) throw fail(400, "mode harus off, parking_or_sos, atau always_moving", "bad_body");
    await setCaptureMode(env, who, mode);
    await securityAudit(env, req, who, "cctv_capture_mode", true, { mode });
    return reply(env, req, { ok: true, capture: await getCaptureStatus(env, true) });
  });
  if (path === "/api/device/voice-recordings") return wrap(req, env, req.method !== "GET", async (who, u) => {   // unggah rekaman Sadap Suara -> R2 (AUDIO) + metadata D1
    if (req.method === "GET") return reply(env, req, await audioList(env, u.origin));
    if (req.method !== "POST") throw fail(405, "gunakan GET/POST", "method");
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    await rateLimit(env, "who:voicerec:" + who.email, 6, 60);
    try {
      const out = await audioUpload(req, env, who);                // validasi tipe (webm/mp4/ogg), maks 15 MB, byte awal, nama file bersih
      await securityAudit(env, req, who, "voice_recording_upload", true, { size: out.size });
      return reply(env, req, out);
    } catch (e) { await securityAudit(env, req, who, "voice_recording_upload", false, { code: e && e.code || null }); throw e; }
  });
  if (path === "/api/device/command") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) { await securityAudit(env, req, who, "engine_cmd_forbidden", false, {}); throw fail(403, "akun ini tidak diizinkan mengirim perintah", "forbidden_role"); }
    await rateLimit(env, "who:iopcmd:" + who.email, 4, 60);
    const body = await readJson(req);
    await strongGate(req, env, who, "engine", body);               // TOTP 6 digit + anti-replay + pemblokir gagal
    let out;
    try { out = await sendEngineCommand(env, req, who, body); }
    catch (e) { await securityAudit(env, req, who, "engine_cmd", false, { action: String(body.action || "").slice(0, 20), code: e && e.code || null }); throw e; }
    await securityAudit(env, req, who, body.action === "STOP_ENGINE" ? "engine_stop" : "engine_restore", !!out.ok, { ok: !!out.ok, via: body.__via || "totp" });
    return reply(env, req, out, out.ok ? 200 : 502);
  });
  // Status eksekusi perintah mesin: dipolling klien tiap ~4 dtk -> "⏳ Menunggu sinyal motor..." lalu "✅ Mesin berhasil diputus/dinyalakan".
  if (path === "/api/device/command-status") return wrap(req, env, false, async (who, u) => {
    if (req.method !== "GET") throw fail(405, "gunakan GET", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak diizinkan", "forbidden_role");
    const id = String(u.searchParams.get("id") || "").trim();
    if (id && !/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw fail(400, "id tidak valid", "bad_id");
    return reply(env, req, await commandStatus(env, id));
  });
  // Uji simulasi SOS end-to-end: Worker -> Telegram + Web Push -> Service Worker -> sirene. TIDAK menulis alarm ke D1 dan TIDAK memicu FCM/APK.
  if (path === "/api/device/sos-test") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak diizinkan", "forbidden_role");
    await rateLimit(env, "who:sostest:" + who.email, 3, 60);
    const body = await readJson(req);
    await strongGate(req, env, who, "sostest", body);                        // sidik jari (assertion) atau TOTP 6 digit
    const scope = body.scope === "family" && who.role === "owner" ? "family" : "self";   // bawaan: hanya perangkat si penguji
    const st = memState || null, now = Date.now();
    const a = { id: "TEST-" + now, type: "1", kind: "sos", name: "Simulasi SOS", alarmMs: now, emergency: 1, addr: "Ini hanya uji coba, motor aman.", lat: st && validLat(st.lat) ? st.lat : NaN, lng: st && validLng(st.lng) ? st.lng : NaN };
    const job = notifyAlarm(env, a, { test: true, email: scope === "self" ? who.email : null }).catch((e) => console.error("sos-test", e && e.message));
    const tg = telegramConfig(env);
    await securityAudit(env, req, who, "sos_test", true, { scope, via: body.__via || "totp", queued: !!(ctx && ctx.waitUntil) });
    if (ctx && ctx.waitUntil) {                                                  // balas < 200 ms; Telegram + Web Push jalan paralel di latar belakang
      ctx.waitUntil(job);
      return reply(env, req, { ok: true, queued: true, scope, alarmId: a.id, telegramReady: !tg.missing.length, telegramMissing: tg.missing, note: "Dikirim di latar belakang. Cek HP: notifikasi bergetar + sirene saat diketuk. Tidak ada data alarm disimpan." });
    }
    const res = await job;
    return reply(env, req, { ok: true, scope, alarmId: a.id, telegram: !!(res && res.telegram), telegramError: res && res.telegramError || null, web: res && res.web || null, telegramReady: !tg.missing.length, telegramMissing: tg.missing, note: "Cek HP: notifikasi bergetar + sirene saat diketuk. Tidak ada data alarm disimpan." });
  });
  // Uji kirim pesan ke Bot Telegram langsung dari UI Buku Kas (tanpa alarm, tanpa FCM). Hasil tertulis di security_audit_logs.
  if (path === "/api/device/test-telegram") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak diizinkan", "forbidden_role");
    await rateLimit(env, "who:tgtest:" + who.email, 5, 60);
    const cfg = telegramConfig(env), now = Date.now();
    const when = new Date(now + (Number(env.TIMEZONE) || 7) * 3600000).toISOString().slice(0, 19).replace("T", " ");
    const t = await telegram(env, `🧪 <b>UJI TELEGRAM BUKU KAS</b>\n✅ Bot terhubung dan bisa mengirim pesan.\n🕒 ${when} WIB\n👤 ${String(who.email || "").replace(/[<>&]/g, "")}`, { html: true, detail: true, buttons: [[{ text: "✅ Konfirmasi Aman", callback_data: "ack:TEST" }]] });
    await securityAudit(env, req, who, "telegram_test", !!t.ok, { sent: t.sent || 0, total: t.total || 0, error: t.error || null, missing: cfg.missing.join(",") || null });
    return reply(env, req, { ok: !!t.ok, sent: t.sent || 0, total: t.total || cfg.ids.length, tokenSet: !!cfg.token, chatIdCount: cfg.ids.length, missing: cfg.missing, error: t.error || null, health: await telegramHealth(env, {}) }, t.ok ? 200 : 502);
  });
  // Audit READ-ONLY daftar alarmtypes akun portal (tidak pernah memanggil PUT): memastikan tipe kritis tidak hilang dari konfigurasi akun.
  if (path === "/api/admin/iopgps-alarmtypes") return wrap(req, env, false, async (who) => {
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    await rateLimit(env, "who:iopatypes:" + who.email, 4, 60);
    const j = await iopFetch(env, `/rest/app/company/alarmtypes?v=${Date.now()}&lang=id&source=25`);
    const ids = new Set(); (function walk(n, d) { if (d > 5 || !n) return; if (Array.isArray(n)) return n.forEach((x) => walk(x, d + 1)); if (typeof n === "object") { for (const k of ["alarmType", "type", "typeId", "value", "code", "id"]) if (/^\d{1,3}$/.test(String(n[k] ?? ""))) ids.add(String(n[k])); Object.values(n).forEach((x) => walk(x, d + 1)); } })(j && j.data !== undefined ? j.data : j, 0);
    const critical = [...new Set([...sosTypes(env), ...emergencyTypes(env), ...theftTypes(env)])].filter(Boolean);
    const missing = critical.filter((t) => !ids.has(t));
    await securityAudit(env, req, who, "alarmtypes_audit", true, { missing: missing.join(",") });
    return reply(env, req, { ok: true, parsed: ids.size > 0, enabledCount: ids.size, critical, missing, silent: [...silentTypes(env)], alert: [...alertTypes(env)],
      advice: !ids.size ? "Format respons tidak dikenali; periksa manual di portal IOPGPS (Pengaturan alarm)." : missing.length ? "Tipe kritis " + missing.join(", ") + " TIDAK aktif di akun portal. Aktifkan lagi di portal; Worker tidak mengubah konfigurasi akun." : "Semua tipe kritis aktif." });
  });
  // ---------- sidik jari (WebAuthn) ----------
  if (path === "/api/auth/biometric/status") return wrap(req, env, false, async (who) => reply(env, req, await bioStatus(env, who)));
  if (path === "/api/auth/biometric/register-options") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mendaftarkan sidik jari", "forbidden_role");
    await rateLimit(env, "who:bioreg:" + who.email, 6, 60);
    return reply(env, req, await bioRegisterOptions(env, req, who));
  });
  if (path === "/api/auth/biometric/register-verify") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mendaftarkan sidik jari", "forbidden_role");
    await rateLimit(env, "who:bioreg:" + who.email, 6, 60);
    const body = await readJson(req);
    await strongGate(req, env, who, "bioreg", {});                         // TOTP 6 digit WAJIB sekali saat mendaftar (tanpa assertion)
    try { const out = await bioRegisterVerify(env, req, who, body); await securityAudit(env, req, who, "biometric_register", true, {}); return reply(env, req, out); }
    catch (e) { await securityAudit(env, req, who, "biometric_register", false, { code: e && e.code || null }); throw e; }
  });
  if (path === "/api/auth/biometric/challenge") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak diizinkan", "forbidden_role");
    await rateLimit(env, "who:biochal:" + who.email, 12, 60);
    return reply(env, req, await bioChallenge(env, req, who));
  });
  if (path === "/api/auth/biometric/delete") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    const body = await readJson(req);
    await strongGate(req, env, who, "bioreg", {});
    await securityAudit(env, req, who, "biometric_delete", true, {});
    return reply(env, req, await bioDelete(env, who, body.id));
  });
  // ---------- shortcut SMS ke tracker: nomor SIM hanya keluar dari sini (hanya pemilik) ----------
  if (path === "/api/device/sms-shortcut") return wrap(req, env, req.method !== "GET", async (who, u) => {
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    aliasCheck(u);
    await rateLimit(env, "who:iopsms:" + who.email, 12, 60);
    const b = req.method === "POST" ? await readJson(req) : { cmd: u.searchParams.get("cmd"), numbers: String(u.searchParams.get("numbers") || "").split(",").filter(Boolean) };
    const cmd = String(b.cmd || "").toUpperCase(), def = SMS_CMDS[cmd];
    if (!def) throw fail(400, "perintah SMS tidak dikenal", "bad_cmd");
    const nums = (Array.isArray(b.numbers) ? b.numbers : []).map((n) => String(n).replace(/[^\d+]/g, "")).filter((n) => /^\+?\d{8,16}$/.test(n)).slice(0, 5);
    if (def.needNumbers && !nums.length) throw fail(400, "isi minimal satu nomor HP yang valid", "need_numbers");
    if (def.strong) {                                                       // RELAY lewat SMS: sidik jari / TOTP wajib dulu (POST)
      if (req.method !== "POST") throw fail(403, "perintah ini wajib POST dengan sidik jari atau kode Authenticator", "need_strong_auth");
      await strongGate(req, env, who, "engine", b);
    }
    const tel = simNumber(env).replace(/[^\d+]/g, "");
    if (!/^\+?\d{6,20}$/.test(tel)) throw fail(404, "Nomor SIM tracker belum diisi di server", "no_sim");
    const text = def.build(nums);
    await securityAudit(env, req, who, "sms_shortcut", true, { cmd });
    return reply(env, req, { ok: true, cmd, label: def.label, uri: "sms:" + tel + "?body=" + encodeURIComponent(text), tel, body: text });
  });
  if (path === "/api/device/voice-target") return wrap(req, env, false, async (who, u) => {      // nomor SIM hanya diberikan saat tombol Sadap Suara diklik
    if (req.method !== "GET") throw fail(405, "gunakan GET", "method");
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    aliasCheck(u);
    await rateLimit(env, "who:iopvoice:" + who.email, 6, 60);
    const tel = simNumber(env).replace(/[^\d+]/g, "");
    if (!/^\+?\d{6,20}$/.test(tel)) throw fail(404, "Nomor SIM tracker belum diisi di server", "no_sim");
    await audit(env, req, who, "iop_voice_target", null, {});
    await securityAudit(env, req, who, "voice_target_access", true, {});
    return reply(env, req, { ok: true, tel });
  });
  // Riwayat: ?range=today|yesterday|1h|6h|24h|3d  |  ?date=YYYY-MM-DD  |  ?from=&to= (ms, kompatibel dengan klien lama).
  // Gabungan portal IOPGPS (<= 24 jam) + D1 (device_track_logs & positions) + ringkasan: jarak, kecepatan maks, durasi jalan/parkir, titik berhenti.
  if (path === "/api/device/history") return wrap(req, env, false, async (who, u) => {
    aliasCheck(u);
    const now = Date.now(), tz = Number(env.TIMEZONE) || 7, rg = rangeFromParams(u.searchParams, now, tz);
    if (!rg || rg.to - rg.from > 31 * 86400000) throw fail(400, "rentang waktu tidak valid (range=today|yesterday|1h|6h|24h|3d, date=YYYY-MM-DD, atau from/to ms maks 31 hari)", "bad_range");
    const past = rg.kind === "yesterday" || rg.kind === "date", ck = rg.kind + ":" + rg.label + ":" + (past ? rg.from : Math.floor(now / 30000)) + ":" + (rg.kind === "custom" ? rg.from + "-" + rg.to : "");
    const hit = histMem.get(ck);
    if (hit && now - hit.at < (past ? 600000 : 30000)) return reply(env, req, hit.body);
    const db = await dbPoints(env, rg.from, rg.to);
    let portal = [];
    if (rg.to - rg.from <= 24 * 3600000 && u.searchParams.get("portal") !== "0") portal = await portalTrack(env, rg.from, rg.to).catch(() => []);
    const { summary, points } = summarize(mergePoints(db, portal)), out = downsample(points, 3000);
    const body = { ok: true, range: { from: rg.from, to: rg.to, label: rg.label, kind: rg.kind }, source: portal.length ? (db.length ? "portal+d1" : "portal") : "d1", rawCount: points.length, count: out.length,
      points: out.map((r) => ({ t: r.t, lat: r.lat, lng: r.lng, speedKmh: Math.round(r.speedKmh || 0) })), summary };
    if (histMem.size > 20) histMem.clear();
    histMem.set(ck, { at: now, body });
    return reply(env, req, body);
  });
  // Riwayat perjalanan motor dari server (sesi engineRunning): daftar sesi + total km hari ini (WIB) dan kumulatif.
  if (path === "/api/device/trips") return wrap(req, env, false, async (who, u) => {
    aliasCheck(u);
    const now = Date.now(), tz = Number(env.TIMEZONE) || 7;
    return reply(env, req, { ok: true, serverTime: now, trips: await listTrips(env, Number(u.searchParams.get("limit")) || 30), live: await rideLive(env, now), totals: await tripTotals(env, now, tz) });
  });
  // Jarak tempuh nyata: portal + hitung dari titik GPS tersimpan (bukan 0 km). ?range=... / ?date=... ; daily=0 untuk melewatkan rekap 7 hari.
  if (path === "/api/device/mileage") return wrap(req, env, false, async (who, u) => {
    aliasCheck(u);
    const now = Date.now(), tz = Number(env.TIMEZONE) || 7;
    const rg = rangeFromParams(u.searchParams, now, tz) || rangeFromParams(new URLSearchParams("range=today"), now, tz);
    const ml = await readMileage(env, false).catch(() => null);
    const s = summarize(await dbPoints(env, rg.from, rg.to)).summary;
    const daily = u.searchParams.get("daily") === "0" ? [] : await dailyKm(env, now, tz, Math.max(1, Math.min(7, Number(u.searchParams.get("days")) || 7)));
    return reply(env, req, { ok: true, range: { from: rg.from, to: rg.to, label: rg.label, kind: rg.kind }, km: rg.kind === "today" && ml ? Math.max(s.distanceKm, ml.today) : s.distanceKm,
      maxSpeedKmh: s.maxSpeedKmh, movingSec: s.movingSec, parkedSec: s.parkedSec, portal: ml ? { todayKm: ml.today, totalKm: ml.total, source: ml.todaySource || "portal" } : null, daily });
  });
  // Perintah tambahan perangkat: Reboot, Alarm Getar (SENALM), Alarm Gerakan (MOVING). Matikan/Reboot wajib sidik jari atau TOTP.
  if (path === "/api/device/control") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak diizinkan mengirim perintah", "forbidden_role");
    await rateLimit(env, "who:iopctl:" + who.email, 6, 60);
    const body = await readJson(req), def = CTL_ACTIONS[String(body.action || "")];
    if (!def) throw fail(400, "action tidak dikenal", "bad_action");
    if (def.strong) await strongGate(req, env, who, "engine", body);
    // instructionId: var khusus per perintah (IOPGPS_INSTR_*) -> bila kosong, "perintah kustom" portal (IOPGPS_INSTR_CUSTOM) membawa teks standar GS10G
    // (MOVING,ON# dst.) -> bila itu pun kosong, JANGAN gagal: balas via:"sms" agar klien membuka Shortcut SMS dengan perintah yang sama.
    const id = instrId(env, def), customId = Number(String(env.IOPGPS_INSTR_CUSTOM || "").trim());
    let beans = [];
    let useId = id;
    if (def.bean === "md5" && useId) {
      const md5 = passwordMd5(env);
      if (!MD5_RE.test(md5)) throw fail(500, "IOPGPS_PASSWORD_MD5 belum valid di Worker (32 karakter heksadesimal)", "config");
      beans = [{ value: md5 }];
    }
    if (!useId && Number.isInteger(customId) && customId > 0 && def.text) { useId = customId; beans = [{ value: def.text }]; }
    if (!useId) {
      // Alarm Getar / Gerakan: portal tidak punya instructionId terpisah => hubungkan ke Mode Parkir Virtual di D1 (pergeseran dari titik parkir + alarm 3/4 masuk)
      // dan sertakan teks Shortcut SMS (SENALM,ON,2# / MOVING,ON,100,2#) agar sensor di perangkat ikut aktif.
      if (def.sensor) {
        const park = await virtualSensor(env, who, def);
        await securityAudit(env, req, who, "device_" + String(body.action).toLowerCase(), true, { via: "virtual", __via: body.__via || "plain" });
        return reply(env, req, { ok: true, via: "virtual", smsCmd: def.sms, text: def.text, parking: park, message: def.val ? "Mode Parkir Virtual aktif (pantau pergeseran + alarm masuk)" : "Mode Parkir Virtual dinonaktifkan", note: "Kirim juga Shortcut SMS " + def.text + " agar sensor di tracker ikut aktif." });
      }
      return reply(env, req, { ok: true, via: "sms", smsCmd: def.sms, text: def.text, note: "Perintah online belum dikonfigurasi (" + def.env + " / IOPGPS_INSTR_CUSTOM); memakai Shortcut SMS " + def.text });
    }
    const j = await iopFetch(env, `/rest/instruction?v=${Date.now()}&lang=id&source=25`, { method: "POST", body: { instructionParameterBeans: { beanList: beans }, instructionId: useId, imei: imeiOf(env), platformType: 1 } });
    const ok = !!(j && ((j.resultBean && j.resultBean.code === 0) || (j.resultStatusBean && j.resultStatusBean.code === 0)));
    const msg = ok ? "terkirim" : cleanText((j && ((j.resultBean && (j.resultBean.msg || j.resultBean.message)) || j.msg || j.message)) || "ditolak portal/perangkat", 120);
    if (ok && def.sensor) { const c = await readCtl(env); await writeCtl(env, { sensors: { ...(c.sensors || {}), [def.sensor]: def.val, at: Date.now() } }); }
    await env.DB.prepare("INSERT INTO command_log(at,email,action,command,ok,via,reply) VALUES(?,?,?,?,?,?,?)").bind(Date.now(), who.email, "iop_" + String(body.action).toLowerCase(), String(useId), ok ? 1 : 0, "iopgps", JSON.stringify({ msg }).slice(0, 300)).run().catch(() => {});
    await securityAudit(env, req, who, "device_" + String(body.action).toLowerCase(), ok, { via: body.__via || "plain" });
    return reply(env, req, { ok, action: body.action, message: msg }, ok ? 200 : 502);
  });
  // Zona aman kendaraan: titik pusat = posisi motor SAAT INI; radius 50 / 100 / 250 / 500 m (0 = matikan). Alarm hanya saat Mode Parkir aktif.
  if (path === "/api/device/safe-zone") return wrap(req, env, req.method !== "GET", async (who) => {
    const ctl = await readCtl(env), z = ctl.zone;
    if (req.method === "GET") return reply(env, req, { ok: true, zone: z && z.radius ? { radius: z.radius, armed: !z.alertedAt, alertedAt: z.alertedAt || null, at: z.at } : null, radii: ZONE_RADII.slice(1) });
    if (req.method !== "POST") throw fail(405, "gunakan GET/POST", "method");
    if (!CMD_ROLES(env, who)) throw fail(403, "akun ini tidak boleh mengubah zona aman", "forbidden_role");
    await rateLimit(env, "who:iopzone:" + who.email, 6, 60);
    const b = await readJson(req), radius = Number(b.radius);
    if (!ZONE_RADII.includes(radius)) throw fail(400, "radius harus 0, 50, 100, 250, atau 500", "bad_body");
    if (radius === 0) { await writeCtl(env, { zone: null }); await securityAudit(env, req, who, "safe_zone", true, { radius: 0 }); return reply(env, req, { ok: true, zone: null }); }
    const st = await refreshState(env, false).catch(() => null);
    if (!st || !st.online || !validLat(st.lat) || !validLng(st.lng)) throw fail(409, "posisi motor belum tersedia / perangkat offline; zona aman butuh titik parkir", "no_position");
    await writeCtl(env, { zone: { radius, lat: st.lat, lng: st.lng, at: Date.now(), by: who.email, alertedAt: 0 } });
    await securityAudit(env, req, who, "safe_zone", true, { radius });
    return reply(env, req, { ok: true, zone: { radius, armed: true }, note: "Aktif saat Mode Parkir menyala (otomatis bila mesin mati)." });
  });
  if (path === "/api/admin/iopgps-token") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    await strongGate(req, env, who, "admin", {});
    await rateLimit(env, "who:ioptok:" + who.email, 5, 60);
    const b = await readJson(req);
    let t = String(b.token || "").trim().replace(/^USER_TOKEN=/i, "").split(";")[0].trim();
    if (!TOKEN_RE.test(t)) throw fail(400, "format token tidak valid (salin nilai cookie USER_TOKEN saja)", "bad_token");
    let tested = true, why = "";
    try { await iopFetch(env, `/rest/device/mileage?imei=${imeiOf(env)}&mapType=0`, null, t); } catch (e) { tested = false; why = e.error || "uji gagal"; }
    if (!tested && b.force !== true) throw fail(422, "token ditolak portal: " + why + " (kirim force:true untuk menyimpan tetap)", "token_rejected");
    await saveSessionToken(env, t);
    await kvSet(env, "iopgps_health", { ok: true, warned: false, at: Date.now() });
    memState = null;
    await audit(env, req, who, "iop_token_update", null, { tested });
    return reply(env, req, { ok: true, tested });
  });
  if (path === "/api/admin/iopgps-reset-session") return wrap(req, env, true, async (who) => {
    if (req.method !== "POST") throw fail(405, "gunakan POST", "method");
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    await strongGate(req, env, who, "admin", {});
    await rateLimit(env, "who:iopreset:" + who.email, 5, 60);
    const b = await readJson(req);
    await ensureSession(env);
    const sync = await syncEnvToken(env, b.useEnvToken === true);       // useEnvToken:true = paksa token secret menggantikan token aktif di D1
    await resetLoginLock(env);                                           // hapus kunci anti-spam apa pun hasil sinkronisasi
    memState = null;
    let live = { ok: true };
    try { await refreshState(env, true); } catch (e) { live = { ok: false, code: e && e.code || null, error: cleanText(String((e && e.error) || "sinkronisasi gagal"), 400) }; }
    await audit(env, req, who, "iop_reset_session", null, { envApplied: sync.envApplied, live: live.ok });
    return reply(env, req, { ok: true, reset: true, envTokenApplied: sync.envApplied, live });
  });
  if (path === "/api/admin/iopgps-debug") return wrap(req, env, false, async (who) => {
    if (who.role !== "owner") throw fail(403, "hanya pemilik", "forbidden_role");
    const raw = await kvGet(env, "iopgps_raw");
    const ss = await readSession(env);
    const ln = await kvGet(env, "iop_last_notify");
    return reply(env, req, {
      ok: true, lastNotify: ln ? { at: ln.at, emergency: ln.emergency, telegram: ln.telegram, fcm: ln.fcm || null, web: ln.web ? { sent: ln.web.sent, total: ln.web.total } : null, native: ln.native || null } : null, md5Ready: MD5_RE.test(passwordMd5(env)), configured: await iopConfigured(env), primary: await iopPrimary(env), sampleFields: sampleFields(raw),
      autoLogin: { ready: autoLoginReady(env), hasSessionToken: !!ss.user_token, tokenUpdatedAt: ss.updated_at || null, lastLoginAttemptAt: ss.last_login_attempt_at || null, failCount: ss.fail_count || 0, lastError: ss.last_error || null },
    });
  });
  return null;
}

// ---------- kompatibilitas UI lama: /pos, /api/sync, /alarms dari data GS10G ----------
export async function handleCompat(req, env, ctx, path) {
  return wrap(req, env, false, async (who, u) => {
    const fresh = u.searchParams.get("fresh") === "1";
    let st = await kvGet(env, "iop_state").catch(() => null), posErr = null;
    if (fresh || !st || Date.now() - (Number(st.at) || 0) > 45000) { try { st = await refreshState(env, !!fresh); } catch (e) { posErr = e; } }
    if (st) st = enforceFreshness(st, Date.now(), statusLimit(env));       // tracker mati => offline, kecepatan 0, tidak bergerak
    const emg = await activeEmergencies(env), rows = await recentAlarms(env, 40);      // keduanya tahan galat D1 (mengembalikan [])
    const relay = await relayInfo(env, st);
    const still = await kvGet(env, "trk_stationary").catch(() => null);
    const alarmRows = rows.map((a) => ({ id: a.alarm_id, typeId: Number(a.type) || 0, desc: a.name, name: a.name, sendMs: a.alarm_ms, gpsMs: a.gps_ms, lat: a.lat, lon: a.lng, speed: 0, emergency: !!a.emergency }));
    const engC = st ? await engineView(env, enforceFreshness(st, Date.now(), statusLimit(env))).catch(() => null) : null;
    const pos = st ? {
      ok: true, source: "iopgps", fetchedAt: new Date(st.at).toISOString(), name: unitName(env), lat: st.lat, lon: st.lng, speed: st.speed, heading: st.heading,
      positionMs: st.gpsMs || st.serverMs, positionTime: st.gpsMs ? new Date(st.gpsMs + 7 * 3600000).toISOString().slice(0, 19).replace("T", " ") : "",
      isSos: emg.length > 0, alarmText: emg[0] ? emg[0].name : "", fuelCut: relay.cut, fuelCutSource: relay.source, acc: st.acc, engineRunning: engC ? engC.engineRunning : false, engineSince: engC ? engC.engineSince : 0, engineLabel: engC ? engC.engineLabel : "", voltageV: st.voltageV ?? null, satellites: st.satellites ?? null, online: st.online,
      stationarySince: still && still.since || null, heartbeatMs: st.online === false ? (st.serverMs || 0) : st.at,
      gpsAgeSec: Math.max(0, Math.round((Date.now() - (st.gpsMs || st.serverMs || st.at || Date.now())) / 1000)),    // umur data dari waktu GPS asli perangkat
      trip: engC && engC.engineRunning ? await rideLive(env, Date.now()).catch(() => null) : null,                      // sesi aktif: distKm, maxKmh, avgKmh, durationSec
    } : null;
    if (path === "/alarms") return reply(env, req, { ok: true, fetchedAt: new Date().toISOString(), count: rows.length, rows: alarmRows });
    if (path === "/pos") return pos ? reply(env, req, pos) : reply(env, req, { ok: false, step: "iopgps", error: posErr ? safeMsg(posErr, who.role === "owner") : "belum ada data" }, 502);
    return reply(env, req, {
      ok: !!pos || rows.length > 0, serverTime: Date.now(), pos, posError: pos ? null : { step: "iopgps", error: safeMsg(posErr, who.role === "owner") },
      alarms: alarmRows, alarmsError: null, relay: { fuelCut: relay.cut, source: relay.source }, sos: emg.length > 0,
    });
  });
}
