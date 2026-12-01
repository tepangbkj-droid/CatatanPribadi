// =====================================================================================
// biometric.js — WebAuthn (passkey platform / sidik jari HP) untuk perintah kritis GS10G.
//  * Hanya Web Crypto (crypto.subtle) — tanpa library Node. Hanya algoritma ES256 (ECDSA P-256 + SHA-256).
//  * Tabel D1: webauthn_credentials (id, public_key SPKI, sign_count) & webauthn_challenges (sekali pakai, TTL 60 dtk).
//  * Registrasi: dilindungi TOTP 6 digit (dicek di iopgps.js sebelum bioRegisterVerify dipanggil).
//  * Assertion: challenge dihapus atomik saat dipakai (anti-replay), rpIdHash + flag UP/UV + sign_count diperiksa.
//  * Galat dilempar berbentuk { httpStatus, error, code } agar ditangani pembungkus rute iopgps.js.
// =====================================================================================
import { allowedOrigins } from "./security.js";

const CHALLENGE_TTL_MS = 60000;
const MAX_CREDS = 5;
const fail = (httpStatus, error, code) => ({ httpStatus, error, code });
const enc = new TextEncoder();

const b64uEnc = (buf) => { const b = new Uint8Array(buf); let s = ""; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
function b64uDec(s) {
  s = String(s || ""); if (!/^[A-Za-z0-9_-]*$/.test(s) || s.length > 2048) throw fail(400, "data biometrik tidak valid", "bio_format");
  s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  const bin = atob(s), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out;
}
const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));
const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a, 0); o.set(b, a.length); return o; };
const eq = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };

let ready = null;
async function ensureTables(env) {
  if (!ready) ready = (async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS webauthn_credentials (credential_id TEXT PRIMARY KEY, email TEXT NOT NULL, public_key TEXT NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, rp_id TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS webauthn_challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, email TEXT NOT NULL, rp_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)").run();
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

// rpId diturunkan dari header Origin yang SUDAH lolos daftar ALLOW_ORIGIN (bukan dari input klien).
function rpFromRequest(env, req) {
  const o = (req.headers.get("origin") || "").replace(/\/+$/, "");
  if (!o || !allowedOrigins(env).includes(o)) throw fail(403, "asal permintaan tidak diizinkan", "bad_origin");
  const u = new URL(o);
  if (u.protocol !== "https:" && u.hostname !== "localhost") throw fail(400, "WebAuthn membutuhkan HTTPS", "bio_https");
  return { origin: o, rpId: u.hostname };
}

async function newChallenge(env, purpose, email, rpId) {
  await ensureTables(env);
  const now = Date.now(), ch = b64uEnc(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(now).run().catch(() => {});
  await env.DB.prepare("INSERT INTO webauthn_challenges(challenge,purpose,email,rp_id,created_at,expires_at) VALUES(?,?,?,?,?,?)").bind(ch, purpose, email, rpId, now, now + CHALLENGE_TTL_MS).run();
  return ch;
}
// Hapus atomik: hanya satu permintaan yang bisa memakai satu challenge.
async function consumeChallenge(env, ch, purpose, email, rpId) {
  const r = await env.DB.prepare("DELETE FROM webauthn_challenges WHERE challenge=? AND purpose=? AND email=? AND rp_id=? AND expires_at>=?").bind(ch, purpose, email, rpId, Date.now()).run();
  if (!(r && r.meta && r.meta.changes === 1)) throw fail(401, "challenge tidak valid / kedaluwarsa / sudah dipakai", "bio_challenge");
}

function parseClientData(raw, type, env, req) {
  let cd; try { cd = JSON.parse(new TextDecoder().decode(raw)); } catch (e) { throw fail(400, "clientDataJSON rusak", "bio_format"); }
  if (cd.type !== type) throw fail(401, "jenis operasi WebAuthn salah", "bio_type");
  const o = String(cd.origin || "").replace(/\/+$/, "");
  if (!allowedOrigins(env).includes(o)) throw fail(403, "origin WebAuthn tidak diizinkan", "bad_origin");
  return { cd, rpId: new URL(o).hostname };
}

export async function bioStatus(env, who) {
  await ensureTables(env);
  const r = await env.DB.prepare("SELECT credential_id AS id, label, created_at AS createdAt, last_used_at AS lastUsedAt FROM webauthn_credentials WHERE email=? ORDER BY created_at DESC").bind(who.email).all();
  return { ok: true, supported: true, credentials: (r.results || []).map((c) => ({ id: c.id, label: c.label, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt })) };
}

export async function bioRegisterOptions(env, req, who) {
  const { rpId } = rpFromRequest(env, req);
  await ensureTables(env);
  const ex = ((await env.DB.prepare("SELECT credential_id FROM webauthn_credentials WHERE email=?").bind(who.email).all()).results) || [];
  if (ex.length >= MAX_CREDS) throw fail(409, `maksimal ${MAX_CREDS} sidik jari terdaftar; hapus yang lama dulu`, "bio_limit");
  const challenge = await newChallenge(env, "register", who.email, rpId);
  const uid = await sha256(enc.encode("bukukas:" + who.email));
  return { ok: true, publicKey: {
    challenge, rp: { name: "Buku Kas — Motor GS10G", id: rpId },
    user: { id: b64uEnc(uid), name: who.email, displayName: who.email },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
    excludeCredentials: ex.map((c) => ({ type: "public-key", id: c.credential_id })),
    timeout: 60000, attestation: "none",
  } };
}

// Klien mengirim: id, clientDataJSON, publicKey (SPKI dari response.getPublicKey()), authenticatorData (dari getAuthenticatorData()), label.
export async function bioRegisterVerify(env, req, who, b) {
  const { rpId } = rpFromRequest(env, req);
  await ensureTables(env);
  const id = String(b.id || ""); if (!/^[A-Za-z0-9_-]{16,512}$/.test(id)) throw fail(400, "credential id tidak valid", "bio_format");
  const cdRaw = b64uDec(b.clientDataJSON), { cd, rpId: cdRp } = parseClientData(cdRaw, "webauthn.create", env, req);
  if (cdRp !== rpId) throw fail(403, "rpId tidak cocok", "bad_origin");
  await consumeChallenge(env, String(cd.challenge || ""), "register", who.email, rpId);
  const spki = b64uDec(b.publicKey);
  if (spki.length < 60 || spki.length > 200) throw fail(400, "public key tidak valid", "bio_format");
  try { await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]); }
  catch (e) { throw fail(400, "public key harus ECDSA P-256 (ES256)", "bio_key"); }
  if (b.authenticatorData) {            // bila klien menyertakannya: rpIdHash + UP + UV wajib benar
    const ad = b64uDec(b.authenticatorData);
    if (ad.length < 37 || !eq(ad.slice(0, 32), await sha256(enc.encode(rpId))) || !(ad[32] & 0x01) || !(ad[32] & 0x04)) throw fail(401, "authenticator data tidak valid (butuh verifikasi sidik jari)", "bio_authdata");
  }
  const n = ((await env.DB.prepare("SELECT COUNT(*) AS n FROM webauthn_credentials WHERE email=?").bind(who.email).first()) || {}).n || 0;
  if (n >= MAX_CREDS) throw fail(409, "batas sidik jari tercapai", "bio_limit");
  await env.DB.prepare("INSERT INTO webauthn_credentials(credential_id,email,public_key,sign_count,rp_id,label,created_at) VALUES(?,?,?,0,?,?,?) ON CONFLICT(credential_id) DO UPDATE SET public_key=excluded.public_key, rp_id=excluded.rp_id, email=excluded.email")
    .bind(id, who.email, b64uEnc(spki), rpId, String(b.label || "HP ini").replace(/[^\w .-]/g, "").slice(0, 40) || "HP ini", Date.now()).run();
  return { ok: true, registered: true, credentialId: id };
}

export async function bioChallenge(env, req, who) {
  const { rpId } = rpFromRequest(env, req);
  await ensureTables(env);
  const creds = ((await env.DB.prepare("SELECT credential_id FROM webauthn_credentials WHERE email=? AND rp_id=?").bind(who.email, rpId).all()).results) || [];
  if (!creds.length) return { ok: true, registered: false };
  const challenge = await newChallenge(env, "command", who.email, rpId);
  return { ok: true, registered: true, ttlSec: CHALLENGE_TTL_MS / 1000, publicKey: {
    challenge, rpId, userVerification: "required", timeout: 60000,
    allowCredentials: creds.map((c) => ({ type: "public-key", id: c.credential_id, transports: ["internal"] })),
  } };
}

export async function bioDelete(env, who, id) {
  await ensureTables(env);
  await env.DB.prepare("DELETE FROM webauthn_credentials WHERE credential_id=? AND email=?").bind(String(id || "").slice(0, 512), who.email).run();
  return { ok: true };
}

// ECDSA DER (ASN.1) -> raw r||s (64 byte) untuk crypto.subtle.verify.
function derToRaw(der) {
  try {
    let o = 2; if (der[0] !== 0x30) throw 0; if (der[1] & 0x80) o = 2 + (der[1] & 0x7f);
    if (der[o] !== 0x02) throw 0; const rl = der[o + 1]; let r = der.slice(o + 2, o + 2 + rl); o += 2 + rl;
    if (der[o] !== 0x02) throw 0; const sl = der[o + 1]; let s = der.slice(o + 2, o + 2 + sl);
    const fix = (x) => { while (x.length > 32 && x[0] === 0) x = x.slice(1); if (x.length > 32) throw 0; const out = new Uint8Array(32); out.set(x, 32 - x.length); return out; };
    return concat(fix(r), fix(s));
  } catch (e) { throw fail(401, "format signature tidak valid", "bio_sig"); }
}

// Verifikasi assertion untuk perintah mesin. a = { id, clientDataJSON, authenticatorData, signature } (semua base64url).
export async function bioVerifyAssertion(env, req, who, a) {
  if (!a || typeof a !== "object") throw fail(400, "assertion kosong", "bio_format");
  await ensureTables(env);
  const { rpId } = rpFromRequest(env, req);
  const cred = await env.DB.prepare("SELECT credential_id,public_key,sign_count,rp_id FROM webauthn_credentials WHERE credential_id=? AND email=?").bind(String(a.id || "").slice(0, 512), who.email).first();
  if (!cred || cred.rp_id !== rpId) throw fail(401, "sidik jari belum terdaftar untuk akun ini", "bio_unknown");
  const cdRaw = b64uDec(a.clientDataJSON), { cd, rpId: cdRp } = parseClientData(cdRaw, "webauthn.get", env, req);
  if (cdRp !== rpId) throw fail(403, "rpId tidak cocok", "bad_origin");
  const ad = b64uDec(a.authenticatorData); if (ad.length < 37) throw fail(401, "authenticator data tidak valid", "bio_authdata");
  if (!eq(ad.slice(0, 32), await sha256(enc.encode(rpId)))) throw fail(401, "rpIdHash tidak cocok", "bio_authdata");
  if (!(ad[32] & 0x01) || !(ad[32] & 0x04)) throw fail(401, "sidik jari / verifikasi pengguna tidak terdeteksi", "bio_uv");
  const key = await crypto.subtle.importKey("spki", b64uDec(cred.public_key), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const signed = concat(ad, await sha256(cdRaw));
  const okSig = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64uDec(a.signature)), signed);
  if (!okSig) throw fail(401, "signature sidik jari tidak valid", "bio_sig");
  await consumeChallenge(env, String(cd.challenge || ""), "command", who.email, rpId);      // dihapus setelah signature sah => anti-replay
  const count = ((ad[33] << 24) | (ad[34] << 16) | (ad[35] << 8) | ad[36]) >>> 0, prev = Number(cred.sign_count) || 0;
  if ((count !== 0 || prev !== 0) && count <= prev) throw fail(401, "sign_count tidak naik (perangkat diduga dikloning)", "bio_counter");
  await env.DB.prepare("UPDATE webauthn_credentials SET sign_count=?, last_used_at=? WHERE credential_id=?").bind(count, Date.now(), cred.credential_id).run();
  return true;
}
