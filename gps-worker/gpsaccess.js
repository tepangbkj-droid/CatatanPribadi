// Persetujuan akses data GPS motor: admin tetap penuh, anggota lain harus 'approved' di D1.
import { verifyFirebaseToken, rateLimit } from "./security.js";
import { isAdminEmail, gpsPublicEnabled } from "./admin-core.js";
export const decide = (email, status) => (isAdminEmail(email) || status === "approved") ? { allowed: true, status: "approved" } : { allowed: false, status: status || "pending" };
const DDL = "CREATE TABLE IF NOT EXISTS gps_access (email TEXT PRIMARY KEY, uid TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')), requested_at INTEGER, decided_at INTEGER)";
async function identify(env, req) {
  const idt = ((req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i) || [])[1];
  if (!idt) return null;
  const who = await verifyFirebaseToken(env, idt);
  const claim = JSON.parse(atob(idt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  return { uid: who.uid, email: String(who.email || "").toLowerCase(), verified: claim.email_verified === true };
}
async function statusOf(env, who) {
  await env.DB.prepare(DDL).run();
  await env.DB.prepare("INSERT OR IGNORE INTO gps_access(email,uid,status,requested_at) VALUES(?,?, 'pending', ?)").bind(who.email, who.uid, Date.now()).run();
  const r = await env.DB.prepare("SELECT status FROM gps_access WHERE email=?").bind(who.email).first();
  return decide(who.verified ? who.email : "", r && r.status);
}
/** null = lanjut; Response = ditolak. Tanpa token Firebase hanya ditolak bila GPS_APPROVAL_STRICT = "1". */
export async function gpsGate(env, req, cors) {
  if (req.method === "OPTIONS" || !env.DB) return null;
  const deny = (status, hidden) => Response.json({ allowed: false, status, hidden: !!hidden }, { status: 403, headers: { ...cors, "cache-control": "no-store" } });
  let who; try { who = await identify(env, req); } catch (e) { return null; }   // token rusak: ditolak oleh autentikasi lama
  if (!who) return env.GPS_APPROVAL_STRICT === "1" ? deny("pending") : null;
  const d = await statusOf(env, who);
  if (d.allowed && !isAdminEmail(who.verified ? who.email : "") && !(await gpsPublicEnabled(env))) return deny("hidden", true);   // disembunyikan admin: senyap
  return d.allowed ? null : deny(d.status);
}
export async function handleGpsAccess(req, env, cors) {
  const out = (o, s = 200) => Response.json(o, { status: s, headers: { ...cors, "access-control-allow-headers": "authorization,content-type", "cache-control": "no-store" } });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-headers": "authorization,content-type" } });
  const who = await identify(env, req).catch(() => null);
  if (!who) return out({ ok: false }, 401);
  const d = await statusOf(env, who);
  if (new URL(req.url).pathname.endsWith("/request") && req.method === "POST" && d.status === "rejected") {
    await rateLimit(env, "uid:gpsreq:" + who.uid, 3, 86400);
    await env.DB.prepare("UPDATE gps_access SET status='pending', requested_at=? WHERE email=?").bind(Date.now(), who.email).run();
    return out({ ok: true, allowed: false, status: "pending" });
  }
  return out({ ok: true, ...d });
}
