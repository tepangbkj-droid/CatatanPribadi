// =====================================================================================
// security.js — kontrol keamanan bersama untuk endpoint baru (snap-roads, notify, ping, places).
//  - Verifikasi Firebase ID Token (RS256, JWKS securetoken) + cek keanggotaan keluarga (zero-trust)
//  - CORS ketat (tanpa "*"), header keamanan, rate limit D1, validasi koordinat, audit log
// Endpoint lama (index.js / entry.js proxy CCTV, traffic, bmkg) TIDAK diubah.
// =====================================================================================
const enc = new TextEncoder();
const dec = new TextDecoder();
const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
// Allowlist ketat (Bagian B.1): origin resmi + WebView Android. Tidak pernah "*". ALLOW_ORIGIN di wrangler.toml menambah, tidak menggantikan.
const OFFICIAL_ORIGINS = ["https://tepangbkj-droid.github.io", "https://id.bukukas.app"];
const APK_ORIGINS = ["https://localhost", "http://localhost", "capacitor://localhost"];
export const FID_RE = /^[a-z0-9]{3,40}$/;
export const UID_RE = /^[A-Za-z0-9_-]{6,128}$/;

export class HttpError extends Error {
  constructor(status, code, msg) { super(msg || code); this.status = status; this.code = code; }
}

// ---------- CORS & header ----------
export function allowedOrigins(env) {
  const own = String(env.ALLOW_ORIGIN || "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  return Array.from(new Set(own.concat(OFFICIAL_ORIGINS, APK_ORIGINS)));
}
export function corsFor(env, req, methods) {
  const o = (req.headers.get("origin") || "").replace(/\/+$/, "");
  const list = allowedOrigins(env);
  const first = String(env.ALLOW_ORIGIN || "").split(",")[0].trim().replace(/\/+$/, "");
  return {
    "access-control-allow-origin": o && list.includes(o) ? o : first || "null", // tidak pernah "*"
    "access-control-allow-methods": methods || "POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type, x-family, x-totp, x-webauthn-assertion, x-request-timestamp, x-request-nonce",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}
export const SEC_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "permissions-policy": "geolocation=(), camera=(), microphone=()",
  "cross-origin-resource-policy": "same-site",
};
export function reply(env, req, obj, status, extra) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...SEC_HEADERS, ...corsFor(env, req), "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(extra || {}) },
  });
}
export function originOk(env, req) {
  const o = (req.headers.get("origin") || "").replace(/\/+$/, "");
  if (!o) return false; // endpoint tulis wajib datang dari aplikasi (browser/WebView selalu kirim Origin untuk POST lintas-asal)
  return allowedOrigins(env).includes(o);
}
export const clientIp = (req) => req.headers.get("cf-connecting-ip") || "0.0.0.0";

// ---------- base64url ----------
function b64uDec(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u;
}

// ---------- Firebase ID Token ----------
let jwks = null;
async function getJwks(force) {
  if (!force && jwks && Date.now() < jwks.exp) return jwks.keys;
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new HttpError(502, "jwks", "gagal mengambil kunci Firebase");
  const j = await r.json();
  const ma = Number(((r.headers.get("cache-control") || "").match(/max-age=(\d+)/) || [])[1]) || 3600;
  jwks = { keys: j.keys || [], exp: Date.now() + ma * 1000 };
  return jwks.keys;
}
export async function verifyFirebaseToken(env, token) {
  const pid = env.FIREBASE_PROJECT_ID;
  if (!pid) throw new HttpError(500, "config", "FIREBASE_PROJECT_ID belum diisi");
  const p = String(token || "").split(".");
  if (p.length !== 3 || token.length > 4096) throw new HttpError(401, "token_invalid", "token tidak valid");
  let h, c;
  try { h = JSON.parse(dec.decode(b64uDec(p[0]))); c = JSON.parse(dec.decode(b64uDec(p[1]))); }
  catch (e) { throw new HttpError(401, "token_invalid", "token rusak"); }
  if (h.alg !== "RS256" || !h.kid) throw new HttpError(401, "token_invalid", "algoritma tidak didukung");
  let keys = await getJwks(false), jwk = keys.find((k) => k.kid === h.kid);
  if (!jwk) { keys = await getJwks(true); jwk = keys.find((k) => k.kid === h.kid); }
  if (!jwk) throw new HttpError(401, "token_invalid", "kunci penanda tangan tidak dikenal");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uDec(p[2]), enc.encode(p[0] + "." + p[1]));
  if (!ok) throw new HttpError(401, "token_invalid", "tanda tangan tidak cocok");
  const now = Math.floor(Date.now() / 1000);
  if (c.iss !== "https://securetoken.google.com/" + pid || c.aud !== pid) throw new HttpError(401, "token_invalid", "token bukan untuk proyek ini");
  if (!c.exp || c.exp + 30 < now) throw new HttpError(401, "token_expired", "token kedaluwarsa, masuk ulang");
  if (c.iat && c.iat - 120 > now) throw new HttpError(401, "token_invalid", "waktu token tidak wajar");
  if (!c.sub || !UID_RE.test(c.sub)) throw new HttpError(401, "token_invalid", "uid tidak valid");
  if (c.firebase && c.firebase.sign_in_provider === "anonymous") throw new HttpError(403, "anonymous", "akun anonim tidak diizinkan");
  return { uid: c.sub, email: String(c.email || "").toLowerCase(), token };
}

// ---------- Keanggotaan keluarga (zero-trust): dibaca dengan token pengguna sendiri, jadi Firestore Rules ikut menjaga ----------
const memCache = new Map(); // `${fid}:${uid}` -> { role, exp }
export async function requireMember(env, req, fidIn) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m) throw new HttpError(401, "no_auth", "perlu token autentikasi");
  const fid = String(fidIn || req.headers.get("x-family") || "");
  if (!FID_RE.test(fid)) throw new HttpError(400, "bad_family", "familyId tidak valid");
  const who = await verifyFirebaseToken(env, m[1]);
  const ck = fid + ":" + who.uid, hit = memCache.get(ck);
  if (hit && hit.exp > Date.now()) return { ...who, fid, role: hit.role };
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/bukukas_shared/${fid}/members/${who.uid}`,
    { headers: { authorization: "Bearer " + who.token } });
  if (!r.ok) throw new HttpError(403, "not_member", "bukan anggota keluarga ini");
  const j = await r.json().catch(() => ({}));
  const role = (j.fields && j.fields.role && j.fields.role.stringValue) || "member";
  const docMail = String((j.fields && j.fields.email && j.fields.email.stringValue) || "").toLowerCase();
  if (docMail && who.email && docMail !== who.email) throw new HttpError(403, "email_mismatch", "email token tidak cocok dengan data anggota");
  if (memCache.size > 500) memCache.clear();
  memCache.set(ck, { role, exp: Date.now() + 5 * 60000 });
  return { ...who, fid, role };
}

// ---------- Rate limit (jendela tetap, D1; cadangan memori bila D1 gagal) ----------
const memHits = new Map();
export async function rateLimit(env, key, limit, windowSec) {
  const now = Math.floor(Date.now() / 1000), w = now - (now % windowSec);
  const mk = key + "|" + w, mem = (memHits.get(mk) || 0) + 1;
  if (memHits.size > 2000) memHits.clear();
  memHits.set(mk, mem);
  if (mem > limit) throw new HttpError(429, "rate_limited", "terlalu banyak permintaan, coba lagi sebentar");
  if (!env.DB) return;
  try {
    const row = await env.DB.prepare(
      "INSERT INTO rate_limit(k,n,w) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN w < ? THEN 1 ELSE n+1 END, w = CASE WHEN w < ? THEN ? ELSE w END RETURNING n"
    ).bind(key, w, w, w, w).first();
    if (row && row.n > limit) throw new HttpError(429, "rate_limited", "terlalu banyak permintaan, coba lagi sebentar");
  } catch (e) { if (e instanceof HttpError) throw e; /* D1 gagal: batas memori tetap berlaku */ }
}

// ---------- Validasi masukan ----------
export const isNum = (v) => typeof v === "number" && Number.isFinite(v);
export const validLat = (v) => isNum(v) && v >= -90 && v <= 90;
export const validLng = (v) => isNum(v) && v >= -180 && v <= 180;
export function cleanText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max || 60);
}
export function haversineM(a, b) {
  const R = 6371000, r = (x) => (x * Math.PI) / 180, dLa = r(b.lat - a.lat), dLo = r(b.lng - a.lng);
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLo / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** Titik rangkaian: tolak koordinat di luar batas, akurasi buruk (>45 m bila ada), dan "teleportasi" (>70 m/s dengan lompatan >300 m). */
export function sanitizePoints(raw, maxN) {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > (maxN || 400)) throw new HttpError(400, "bad_points", "points harus 2.." + (maxN || 400) + " titik");
  const out = [];
  for (const p of raw) {
    if (!Array.isArray(p)) throw new HttpError(400, "bad_points", "format titik salah");
    const lat = +p[0], lng = +p[1], t = p[2] == null ? null : +p[2], acc = p[3] == null ? null : +p[3];
    if (!validLat(lat) || !validLng(lng)) throw new HttpError(400, "bad_coord", "koordinat di luar batas");
    if (acc !== null && (!isNum(acc) || acc < 0 || acc > 45)) continue;
    const prev = out[out.length - 1];
    if (prev) {
      const d = haversineM(prev, { lat, lng });
      if (d > 300 && t !== null && prev.t !== null && t > prev.t && d / ((t - prev.t) / 1000) > 70) continue; // lonjakan mustahil
    }
    out.push({ lat: +lat.toFixed(6), lng: +lng.toFixed(6), t });
  }
  return out;
}

// ---------- Audit trail (SOS, tempat/geofence, perintah sensitif) ----------
export async function audit(env, req, who, action, fid, detail) {
  if (!env.DB) return;
  try {
    await env.DB.prepare("INSERT INTO audit_log(at,actor,action,fid,ip,ua,detail) VALUES(?,?,?,?,?,?,?)")
      .bind(Date.now(), String((who && (who.email || who.uid)) || "system").slice(0, 120), action, fid || null, req ? clientIp(req) : null,
        req ? cleanText(req.headers.get("user-agent"), 160) : null, detail ? JSON.stringify(detail).slice(0, 800) : null).run();
  } catch (e) { console.error("audit", e); }
}

// ---------- Pembungkus rute: CORS, origin, ralat seragam ----------
export async function guarded(env, req, ctx, opts, fn) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...SEC_HEADERS, ...corsFor(env, req, opts.methods) } });
  if (req.method !== (opts.method || "POST")) return reply(env, req, { ok: false, error: "method tidak didukung" }, 405);
  try {
    if (!originOk(env, req)) throw new HttpError(403, "bad_origin", "asal permintaan tidak diizinkan");
    await rateLimit(env, "ip:" + opts.name + ":" + clientIp(req), opts.ipLimit || 120, 60);
    const who = await requireMember(env, req);
    await rateLimit(env, "uid:" + opts.name + ":" + who.uid, opts.uidLimit || 60, 60);
    return await fn(who);
  } catch (e) {
    if (e instanceof HttpError) return reply(env, req, { ok: false, code: e.code, error: e.message }, e.status);
    console.error(opts.name, e && e.message);
    return reply(env, req, { ok: false, error: "gagal memproses" }, 500);
  }
}


// =====================================================================================
// ---------- Tambahan hardening (v3) ----------
// =====================================================================================

// Rate limit MEMORI SAJA (tanpa D1): untuk endpoint polling/lokasi yang dipanggil tiap beberapa detik,
// supaya batas tulis D1 Free Plan tidak habis hanya untuk menghitung permintaan.
const memOnly = new Map();
export function rateLimitMem(key, limit, windowSec) {
  const now = Math.floor(Date.now() / 1000), w = now - (now % windowSec), mk = key + "|" + w;
  const n = (memOnly.get(mk) || 0) + 1;
  if (memOnly.size > 3000) memOnly.clear();
  memOnly.set(mk, n);
  if (n > limit) throw new HttpError(429, "rate_limited", "terlalu banyak permintaan, coba lagi sebentar");
}

// Tabel keamanan dibuat otomatis (sekali per isolate) bila schema.sql belum dijalankan ulang.
let secReady = false;
export async function ensureSecTables(env) {
  if (secReady || !env.DB) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS used_totp_codes (code_step TEXT PRIMARY KEY, used_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS security_audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, status TEXT NOT NULL, ip_address TEXT, user_agent TEXT, detail TEXT, created_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS rate_limits (bucket_key TEXT PRIMARY KEY, fail_count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL, blocked_until INTEGER NOT NULL DEFAULT 0)"),
  ]);
  secReady = true;
}

// Catatan audit keamanan: eksekusi perintah mesin, akses nomor sadap suara, unggah rekaman, kegagalan TOTP/otorisasi.
// Tidak pernah menyimpan kode TOTP, token, IMEI, atau nomor SIM. Pelaku (email) ada di kolom detail.
export async function securityAudit(env, req, who, action, ok, detail) {
  if (!env.DB) return;
  try {
    await ensureSecTables(env);
    const d = { actor: String((who && (who.email || who.uid)) || "anon").slice(0, 120), ...(detail || {}) };
    await env.DB.prepare("INSERT INTO security_audit_logs(action,status,ip_address,user_agent,detail,created_at) VALUES(?,?,?,?,?,?)")
      .bind(String(action).slice(0, 60), ok === false ? "fail" : "ok", req ? clientIp(req) : null, req ? cleanText(req.headers.get("user-agent"), 160) : null, JSON.stringify(d).slice(0, 600), Date.now()).run();
  } catch (e) { console.error("securityAudit", e && e.message); }
}

// Pemblokir percobaan gagal: >= limit kegagalan dalam windowSec => blokir blockSec (bawaan 5 gagal / 60 dtk => blokir 5 menit).
const memBlock = new Map();
export async function assertNotBlocked(env, key) {
  const now = Date.now(), m = memBlock.get(key);
  if (m && m > now) throw new HttpError(429, "blocked", "terlalu banyak percobaan gagal, diblokir sementara. Coba lagi dalam " + Math.ceil((m - now) / 60000) + " menit");
  if (!env.DB) return;
  await ensureSecTables(env);
  const r = await env.DB.prepare("SELECT blocked_until FROM rate_limits WHERE bucket_key=?").bind(key).first();
  if (r && r.blocked_until > now) {
    memBlock.set(key, r.blocked_until);
    throw new HttpError(429, "blocked", "terlalu banyak percobaan gagal, diblokir sementara. Coba lagi dalam " + Math.ceil((r.blocked_until - now) / 60000) + " menit");
  }
}
export async function recordFailure(env, key, limit, windowSec, blockSec) {
  limit = limit || 5; windowSec = windowSec || 60; blockSec = blockSec || 300;
  if (!env.DB) return { n: 0, blocked: false };
  try {
    await ensureSecTables(env);
    const now = Date.now(), w = Math.floor(now / (windowSec * 1000));
    const row = await env.DB.prepare("SELECT fail_count AS n, window_start AS w, blocked_until FROM rate_limits WHERE bucket_key=?").bind(key).first();
    const n = row && row.w === w ? row.n + 1 : 1;
    const until = n >= limit ? now + blockSec * 1000 : (row ? row.blocked_until : 0);
    await env.DB.prepare("INSERT INTO rate_limits(bucket_key,fail_count,window_start,blocked_until) VALUES(?,?,?,?) ON CONFLICT(bucket_key) DO UPDATE SET fail_count=excluded.fail_count, window_start=excluded.window_start, blocked_until=excluded.blocked_until")
      .bind(key, n, w, until).run();
    if (n >= limit) memBlock.set(key, until);
    return { n, blocked: n >= limit };
  } catch (e) { console.error("recordFailure", e && e.message); return { n: 0, blocked: false }; }
}
export async function clearFailures(env, key) {
  memBlock.delete(key);
  if (!env.DB) return;
  try { await env.DB.prepare("DELETE FROM rate_limits WHERE bucket_key=?").bind(key).run(); } catch (e) { /* abaikan */ }
}

// Nama file aman: tanpa path, tanpa karakter kontrol/spasi aneh, tanpa titik berulang, maks 60 karakter.
export function sanitizeFileName(name) {
  const s = String(name == null ? "" : name).normalize("NFKC").replace(/[\\/]+/g, "_").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/\.{2,}/g, ".").replace(/^[._-]+/, "").slice(0, 60);
  return s || "rekaman";
}
