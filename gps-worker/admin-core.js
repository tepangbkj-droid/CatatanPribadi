// Fungsi murni keamanan admin (TOTP RFC 6238, hash, token).
export const ADMIN_EMAIL = "tebbyiliansyah29@gmail.com";
export const isAdminEmail = (e) => String(e || "").toLowerCase() === ADMIN_EMAIL;
const enc = new TextEncoder(), B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
export function b32enc(u) { let bits = 0, v = 0, o = ""; for (const x of u) { v = ((v << 8) | x) & 0xffff; bits += 8; while (bits >= 5) { o += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } return bits ? o + B32[(v << (5 - bits)) & 31] : o; }
export function b32dec(s) { let bits = 0, v = 0; const o = []; for (const c of s) { v = ((v << 5) | B32.indexOf(c)) & 0xffff; bits += 5; if (bits >= 8) { o.push((v >>> (bits - 8)) & 255); bits -= 8; } } return new Uint8Array(o); }
export async function hmac(keyBytes, data, hash = "SHA-256") {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, typeof data === "string" ? enc.encode(data) : data));
}
export async function totp(secret, step) {
  const c = new Uint8Array(8); new DataView(c.buffer).setBigUint64(0, BigInt(step));
  const h = await hmac(b32dec(secret), c, "SHA-1"), i = h[19] & 15;
  return String((((h[i] & 127) << 24) | (h[i + 1] << 16) | (h[i + 2] << 8) | h[i + 3]) % 1e6).padStart(6, "0");
}
/** Kembalikan step yang cocok (±1) dan lebih baru dari lastStep (anti pakai ulang), atau 0. */
export async function verifyTotp(secret, code, now = Date.now(), lastStep = 0) {
  const s = Math.floor(now / 30000);
  for (const d of [-1, 0, 1]) if (s + d > lastStep && (await totp(secret, s + d)) === String(code)) return s + d;
  return 0;
}
export async function passHash(pass, saltHex) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(saltHex), iterations: 100000 }, k, 256));
}
export const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
export async function makeToken(key, bind, now = Date.now()) { const exp = now + 15 * 60000; return exp + "." + hex(await hmac(enc.encode(key), exp + "|" + bind)); }
export async function checkToken(key, bind, token, now = Date.now()) {
  const [exp, sig] = String(token || "").split(".");
  return Number(exp) > now && sig === hex(await hmac(enc.encode(key), exp + "|" + bind));
}
export async function cctvEnabled(env) {   // status CCTV PUBLIK
  if (!env.DB) return true;
  const r = await env.DB.prepare("SELECT value FROM app_settings WHERE key IN ('cctv_public_enabled','cctv_enabled') ORDER BY key DESC LIMIT 1").first().catch(() => null);
  return !r || r.value !== "0";
}
export async function gpsPublicEnabled(env) {   // GPS kendaraan terlihat oleh anggota lain?
  if (!env.DB) return true;
  const r = await env.DB.prepare("SELECT value FROM app_settings WHERE key='gps_public_enabled'").first().catch(() => null);
  return !r || r.value !== "0";
}
// Izin admin untuk permintaan media (<video>/HLS tidak bisa membawa token): diikat ke IP + User-Agent, 2 jam.
const grantKey = async (req) => "cctv_grant:" + await sha((req.headers.get("cf-connecting-ip") || "") + "|" + (req.headers.get("user-agent") || ""));
export async function cctvGrant(env, req, now = Date.now()) {
  await env.DB.prepare("DELETE FROM app_settings WHERE key LIKE 'cctv_grant:%' AND updated_at<?").bind(now - 7200000).run();
  await env.DB.prepare("INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES(?,'1',?)").bind(await grantKey(req), now).run();
}
export async function canCctv(env, req, now = Date.now()) {
  if (await cctvEnabled(env)) return true;
  return !!(await env.DB.prepare("SELECT 1 FROM app_settings WHERE key=? AND updated_at>=?").bind(await grantKey(req), now - 7200000).first().catch(() => null));
}
