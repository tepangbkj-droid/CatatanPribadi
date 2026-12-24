// /api/admin/* : akun Google admin + TOTP/recovery + passphrase -> vault token 15 menit.
import * as C from "./admin-core.js";
import { verifyFirebaseToken } from "./security.js";
import { dayStartMs, listTrips } from "./track.js";
import { bioChallenge, bioVerifyAssertion, bioRegisterOptions, bioRegisterVerify } from "./biometric.js";
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u) => btoa(String.fromCharCode(...u)), unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aes = async (env) => crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", enc.encode(env.ADMIN_SECRET)), "AES-GCM", false, ["encrypt", "decrypt"]);
async function seal(env, s) { const iv = C.rand(12); return b64(iv) + "." + b64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(env), enc.encode(s)))); }
async function open(env, s) { const [iv, d] = s.split("."); return dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await aes(env), unb64(d))); }
async function alertTg(env, text) {
  const t = env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN, ids = String(env.TELEGRAM_CHAT_ID || env.CHAT_ID || "").split(/[,\s]+/).filter(Boolean);
  for (const chat_id of t ? ids : []) await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id, text }) }).catch(() => {});
}
export async function handleAdmin(req, env, { corsHeaders }) {
  const headers = { ...corsHeaders(env, req), "access-control-allow-headers": "authorization,content-type,x-admin-vault-token", "access-control-allow-methods": "GET,POST,OPTIONS", "cache-control": "no-store" };
  const out = (o, status = 200) => Response.json(o, { status, headers });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  try {
    const idt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const who = await verifyFirebaseToken(env, idt);
    const claim = JSON.parse(atob(idt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (!C.isAdminEmail(who.email) || claim.email_verified !== true) return out({ ok: false }, 403);
    if (!env.DB || !(env.ADMIN_SECRET || "").length) return out({ ok: false, error: "D1 / ADMIN_SECRET belum siap" }, 500);
    const path = new URL(req.url).pathname.slice("/api/admin/".length), now = Date.now();
    for (const q of [
      "CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)",
      "CREATE TABLE IF NOT EXISTS admin_security (id INTEGER PRIMARY KEY CHECK (id=1), totp_secret_enc TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, recovery_hashes TEXT, failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, last_step INTEGER NOT NULL DEFAULT 0, pass_salt TEXT, pass_hash TEXT)",
      "INSERT OR IGNORE INTO admin_security(id) VALUES(1)",
    ]) await env.DB.prepare(q).run();
    const row = await env.DB.prepare("SELECT * FROM admin_security WHERE id=1").first();
    if (path === "access") { await C.cctvGrant(env, req, now); return out({ ok: true, canAccessCctv: true, cctvPublicEnabled: await C.cctvEnabled(env) }); }
    if (path === "status") return out({ ok: true, setup: !!row.totp_enabled });
    if (req.method !== "POST") return out({ ok: false }, 405);
    const b = await req.json().catch(() => ({}));
    const bind = who.uid + "|" + (req.headers.get("cf-connecting-ip") || "") + "|" + (req.headers.get("user-agent") || "");
    if (path === "setup") {
      if (row.totp_enabled) return out({ ok: false, error: "sudah disetup" }, 403);
      if (String(b.passphrase || "").length < 12) return out({ ok: false, error: "passphrase minimal 12 karakter" }, 400);
      const secret = C.b32enc(C.rand(20)), salt = C.hex(C.rand(16));
      await env.DB.prepare("UPDATE admin_security SET totp_secret_enc=?,pass_salt=?,pass_hash=? WHERE id=1").bind(await seal(env, secret), salt, await C.passHash(b.passphrase, salt)).run();
      return out({ ok: true, secret, url: `otpauth://totp/CatatanPribadi:${C.ADMIN_EMAIL}?secret=${secret}&issuer=CatatanPribadi` });
    }
    if (path === "confirm" || path === "login") {
      if (row.locked_until > now) return out({ ok: false, error: "terkunci, coba lagi nanti" }, 429);
      if (!row.totp_secret_enc || (path === "confirm") === !!row.totp_enabled) return out({ ok: false, error: "status setup tidak cocok" }, 409);
      // hitung percobaan dulu (atomik) supaya tebakan paralel tidak lolos dari batas
      const n = (await env.DB.prepare("UPDATE admin_security SET failed_attempts=failed_attempts+1 WHERE id=1 RETURNING failed_attempts AS n").first()).n;
      if (n > 5) return out({ ok: false, error: "terkunci, coba lagi nanti" }, 429);
      const code = String(b.code || "").trim().toLowerCase(), hashes = JSON.parse(row.recovery_hashes || "[]");
      const step = await C.verifyTotp(await open(env, row.totp_secret_enc), code, now, row.last_step);
      const rec = path === "login" ? hashes.indexOf(await C.sha(row.pass_salt + code)) : -1;
      const passOk = (await C.passHash(String(b.passphrase || ""), row.pass_salt)) === row.pass_hash;
      let bioError = "";
      let ok = passOk && (!!step || rec >= 0);
      if (ok && path === "login" && step) {          // lapisan sidik jari bila sudah terdaftar (kode pemulihan melewatinya)
        const bc = await bioChallenge(env, req, who);
        if (bc.registered && !b.assertion) {
          await env.DB.prepare("UPDATE admin_security SET failed_attempts=failed_attempts-1 WHERE id=1").run();
          return out({ ok: false, bio: bc.publicKey });
        }
        if (bc.registered) ok = await bioVerifyAssertion(env, req, who, b.assertion).catch((e) => { bioError = e.message; return false; });
      }
      if (!ok) {
        if (n === 5) { await env.DB.prepare("UPDATE admin_security SET locked_until=?,failed_attempts=0 WHERE id=1").bind(now + 30 * 60000).run(); await alertTg(env, "⚠️ Akses admin CatatanPribadi dikunci 30 menit: 5x gagal login."); }
        return out({ ok: false, error: bioError ? "sidik jari ditolak: " + bioError : "kode atau passphrase salah" }, 401);
      }
      let recovery;
      if (path === "confirm") { recovery = Array.from({ length: 8 }, () => C.hex(C.rand(8))); for (const r of recovery) hashes.push(await C.sha(row.pass_salt + r)); }
      else if (!step) hashes.splice(rec, 1);
      await env.DB.prepare("UPDATE admin_security SET totp_enabled=1,failed_attempts=0,locked_until=0,last_step=?,recovery_hashes=? WHERE id=1").bind(step || row.last_step, JSON.stringify(hashes)).run();
      return out({ ok: true, recovery, token: await C.makeToken(env.ADMIN_SECRET, bind, now) });
    }
    if (!row.totp_enabled || !(await C.checkToken(env.ADMIN_SECRET, bind, req.headers.get("x-admin-vault-token"), now))) return out({ ok: false, error: "sesi admin habis" }, 401);
    if (path === "trips") return out({ ok: true, trips: await listTrips(env, 30) });
    if (path === "bio-options") return out(await bioRegisterOptions(env, req, who));
    if (path === "bio-register") return out(await bioRegisterVerify(env, req, who, b));
    if (path === "gps-vis") {
      if (typeof b.enabled === "boolean") await env.DB.prepare("INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES('gps_public_enabled',?,?)").bind(b.enabled ? "1" : "0", now).run();
      return out({ ok: true, enabled: await C.gpsPublicEnabled(env) });
    }
    if (path === "gps-list") return out({ ok: true, rows: (await env.DB.prepare("SELECT email,status,requested_at FROM gps_access ORDER BY requested_at DESC LIMIT 100").all()).results });
    if (path === "gps-set") {
      if (!["approved", "rejected", "pending"].includes(b.status) || !/^[^\s@]{1,64}@[^\s@]{1,128}$/.test(String(b.email || ""))) return out({ ok: false, error: "data tidak valid" }, 400);
      await env.DB.prepare("UPDATE gps_access SET status=?, decided_at=? WHERE email=?").bind(b.status, now, String(b.email).toLowerCase()).run();
      return out({ ok: true });
    }
    if (path === "cctv") {
      if (typeof b.enabled === "boolean") await env.DB.prepare("INSERT OR REPLACE INTO app_settings(key,value,updated_at) VALUES('cctv_public_enabled',?,?)").bind(b.enabled ? "1" : "0", now).run();
      return out({ ok: true, enabled: await C.cctvEnabled(env) });
    }
    if (path === "odometer-reset") {   // hanya sesi hari ini / masih terbuka yang terlihat drift (maks <= 5 km/jam)
      const r = await env.DB.prepare("UPDATE vehicle_trips SET dist_m=0 WHERE max_kmh<=5 AND (ended_at IS NULL OR started_at>=?)").bind(dayStartMs(now, 7)).run();
      return out({ ok: true, changed: r.meta.changes });
    }
    return out({ ok: false }, 404);
  } catch (e) {
    return out({ ok: false, error: e.status ? e.message : "server: " + e.message }, e.status || 500);
  }
}
