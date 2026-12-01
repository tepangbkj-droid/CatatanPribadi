// =====================================================================================
// replay.js — proteksi replay attack + rate limit khusus perintah kritis mesin (Bagian B.2).
//   Header wajib pada perintah kritis (Matikan/Nyalakan Mesin, Reboot GPS):
//     X-Request-Timestamp : epoch ms klien; selisih > 30 dtk dari jam server => 401 stale_request
//     X-Request-Nonce     : 16-64 karakter [A-Za-z0-9_-], SEKALI PAKAI (disimpan di D1 request_nonces, PK atomik) => 409 replay
//     X-WebAuthn-Assertion: assertion WebAuthn (JSON base64url) — dipindahkan ke body.assertion untuk bioVerifyAssertion.
//                           Tanpa header ini jalur TOTP (X-TOTP) tetap diterima, KECUALI STRICT_WEBAUTHN = "1" (wajib passkey).
//   Rate limit: maks 5 perintah mesin / 5 menit / akun (429).
// =====================================================================================
import { HttpError, rateLimit } from "./security.js";

export const REPLAY_WINDOW_MS = 30000;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const dec = new TextDecoder();
function b64uToText(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "=";
  const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return dec.decode(u);
}
let tblReady = false;
async function ensureNonceTable(env) {
  if (tblReady || !env.DB) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS request_nonces (nonce TEXT PRIMARY KEY, who TEXT NOT NULL, at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_request_nonces_at ON request_nonces(at)"),
  ]);
  tblReady = true;
}

/** Validasi timestamp + nonce + (opsional) pindahkan assertion header ke body. Lempar HttpError bila gagal. */
export async function replayGuard(env, req, who, body, opt) {
  opt = opt || {};
  if (!env.DB) throw new HttpError(500, "config", "D1 belum terpasang");
  const ts = Number(req.headers.get("x-request-timestamp"));
  if (!Number.isFinite(ts) || ts <= 0) throw new HttpError(400, "ts_missing", "header X-Request-Timestamp wajib");
  if (Math.abs(Date.now() - ts) > REPLAY_WINDOW_MS) throw new HttpError(401, "stale_request", "permintaan kedaluwarsa (selisih waktu > 30 detik); sinkronkan jam HP");
  const nonce = String(req.headers.get("x-request-nonce") || "");
  if (!NONCE_RE.test(nonce)) throw new HttpError(400, "nonce_missing", "header X-Request-Nonce wajib (16-64 karakter)");
  await ensureNonceTable(env);
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO request_nonces(nonce,who,at) VALUES(?,?,?)").bind(nonce, String(who.email).slice(0, 80), Date.now()).run();
  if (!ins || !ins.meta || ins.meta.changes < 1) throw new HttpError(409, "replay", "nonce sudah dipakai (replay ditolak)");
  if (Math.random() < 0.05) env.DB.prepare("DELETE FROM request_nonces WHERE at < ?").bind(Date.now() - 10 * 60000).run().catch(() => {});

  const hdr = req.headers.get("x-webauthn-assertion");
  if (hdr && body && typeof body === "object" && !body.assertion) {
    try { body.assertion = JSON.parse(b64uToText(hdr.slice(0, 8192))); }
    catch (e) { throw new HttpError(400, "assertion_format", "X-WebAuthn-Assertion rusak"); }
  }
  { const fm = String(env.STRICT_WEBAUTHN || "").trim().toLowerCase(), missing = !(body && body.assertion);
    if (missing && (fm === "report" || fm === "test")) console.warn("[STRICT_WEBAUTHN:report] perintah tanpa passkey akan DITOLAK bila flag aktif");
    if (missing && (fm === "1" || fm === "on" || fm === "true")) throw new HttpError(401, "webauthn_required", "perintah kritis wajib sidik jari (X-WebAuthn-Assertion)"); }
  if (opt.machine) await rateLimit(env, "who:machinecmd:" + who.email, 5, 300);   // maks 5 perintah mesin / 5 menit -> 429
}
