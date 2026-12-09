// Proxy HLS + snapshot CCTV Stasiun DJKA Kemenhub (cctv-stasiun.kemenhub.go.id).
//   GET /api/djka/hls?src=<id>[&u=<url segmen/playlist anak>]   -> playlist m3u8 (URL di dalamnya ditulis ulang lewat rute ini) / segmen
//   GET /api/djka/snapshot?src=<id>                             -> JPEG terbaru
// Situs sumber dilindungi WAF cookie (TS01481f97...) + cek Referer stream.html?src=<id>. Cookie sesi diambil sekali dari stream.html lalu
// disimpan 10 menit (memori isolate + KV/D1) supaya tidak ada permintaan tambahan per segmen. Hanya host DJKA dan 20 id kamera katalog yang boleh diproxy.
import DJKA from "./djka-stations.json";
import { kvGet, kvSet } from "./index.js";

const HOST = "cctv-stasiun.kemenhub.go.id", ORIGIN = "https://" + HOST;
const SESSION_TTL_MS = 10 * 60000, FETCH_TIMEOUT_MS = 12000, MAX_U_LEN = 600;
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const IDS = new Set(DJKA.flatMap((s) => s.cameras.map((c) => c.id)));
export const DJKA_STATIONS = DJKA;

let mem = null, inflight = null;
function cookieJar(res) {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  return raw.map((c) => String(c).split(";")[0].trim()).filter((c) => c.includes("=")).join("; ");
}
async function timedFetch(url, init) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try { return await fetch(url, { ...init, signal: ac.signal }); } finally { clearTimeout(t); }
}
async function getSession(env, id, force) {
  const now = Date.now();
  if (!force && mem && now - mem.at < SESSION_TTL_MS) return mem.cookie;
  if (!force) { const k = await kvGet(env, "djka_sess").catch(() => null); if (k && now - (k.at || 0) < SESSION_TTL_MS) { mem = k; return k.cookie; } }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await timedFetch(`${ORIGIN}/stream.html?src=${encodeURIComponent(id)}`, { headers: { "user-agent": UA, accept: "text/html,*/*;q=0.8", "accept-language": "id-ID,id;q=0.9" }, redirect: "follow" });
      const jar = [cookieJar(r), env.DJKA_COOKIE || ""].filter(Boolean).join("; ");     // DJKA_COOKIE (opsional, secret) = cadangan manual bila WAF mengubah cara cookie diberikan
      mem = { cookie: jar, at: Date.now() };
      await kvSet(env, "djka_sess", mem).catch(() => {});
      return jar;
    } finally { inflight = null; }
  })();
  return inflight;
}
function upstreamHeaders(id, cookie, accept) {
  const h = { "user-agent": UA, referer: `${ORIGIN}/stream.html?src=${encodeURIComponent(id)}`, origin: ORIGIN, accept: accept || "*/*", "accept-language": "id-ID,id;q=0.9" };
  if (cookie) h.cookie = cookie;
  return h;
}
// Ambil dari DJKA; bila ditolak WAF (401/403/tantangan HTML), cookie diperbarui sekali lalu diulang.
async function djkaGet(env, id, url, accept, wantHtml) {
  let cookie = await getSession(env, id, false);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await timedFetch(url, { headers: upstreamHeaders(id, cookie, accept) });
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    const challenge = r.status === 401 || r.status === 403 || (!wantHtml && r.ok && ct.includes("text/html"));
    if (!challenge) return r;
    if (attempt === 0) { try { r.body && r.body.cancel(); } catch (e) { /* abaikan */ } cookie = await getSession(env, id, true); continue; }
    return r;
  }
}
function cors(env, req, extra) {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "range, content-type", "access-control-expose-headers": "content-length, content-range", "cache-control": "no-store", ...(extra || {}) };
}
// Tulis ulang setiap URL di playlist agar segmen/playlist anak juga lewat Worker (dengan cookie + Referer yang benar).
export function rewritePlaylist(text, baseUrl, selfOrigin, id) {
  const wrap = (u) => {
    let abs; try { abs = new URL(u, baseUrl); } catch (e) { return u; }
    if (abs.protocol !== "https:" || abs.hostname !== HOST) return u;
    return `${selfOrigin}/api/djka/hls?src=${encodeURIComponent(id)}&u=${encodeURIComponent(abs.pathname + abs.search)}`;
  };
  return text.split(/\r?\n/).map((ln) => {
    if (!ln) return ln;
    if (ln.charAt(0) === "#") return ln.replace(/URI="([^"]+)"/g, (m, u) => `URI="${wrap(u)}"`);
    return wrap(ln.trim());
  }).join("\n");
}
export async function handleDjka(req, env, ctx, h) {
  const url = new URL(req.url), path = url.pathname;
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env, req, { "access-control-max-age": "86400" }) });
  if (req.method !== "GET") return h.jsonRes({ ok: false, error: "method tidak didukung" }, 405, env, req, cors(env, req));
  const gate = h.appCheck(env, req, path);
  if (gate) return h.jsonRes({ ok: false, error: gate.error }, gate.status, env, req, cors(env, req));
  const id = url.searchParams.get("src") || "";
  if (!IDS.has(id)) return h.jsonRes({ ok: false, error: "kamera DJKA tidak dikenal" }, 404, env, req, cors(env, req));
  try {
    if (path === "/api/djka/snapshot") {
      const r = await djkaGet(env, id, `${ORIGIN}/api/frame.jpeg?src=${encodeURIComponent(id)}`, "image/jpeg,image/*;q=0.8");
      const ct = r.headers.get("content-type") || "";
      if (!r.ok || !/^image\//i.test(ct)) return h.jsonRes({ ok: false, error: "snapshot DJKA tidak tersedia (" + r.status + ")" }, r.ok ? 502 : r.status, env, req, cors(env, req));
      return new Response(r.body, { status: 200, headers: cors(env, req, { "content-type": ct }) });
    }
    // /api/djka/hls
    const u = url.searchParams.get("u");
    let target = `${ORIGIN}/api/stream.m3u8?src=${encodeURIComponent(id)}`;
    if (u) {
      if (u.length > MAX_U_LEN || u.charAt(0) !== "/" || u.startsWith("//")) return h.jsonRes({ ok: false, error: "parameter u tidak valid" }, 400, env, req, cors(env, req));
      target = ORIGIN + u;
    }
    const r = await djkaGet(env, id, target, "application/vnd.apple.mpegurl,application/x-mpegURL,video/*;q=0.9,*/*;q=0.5");
    if (!r.ok) return h.jsonRes({ ok: false, error: "stream DJKA tidak tersedia (" + r.status + ")" }, r.status === 404 ? 404 : 502, env, req, cors(env, req));
    const ct = (r.headers.get("content-type") || "").toLowerCase(), isList = /mpegurl/.test(ct) || /\.m3u8(\?|$)/i.test(target) || /stream\.m3u8/.test(target);
    if (isList) {
      const body = await r.text();
      if (!/^#EXTM3U/.test(body.trimStart())) return h.jsonRes({ ok: false, error: "respons DJKA bukan playlist HLS" }, 502, env, req, cors(env, req));
      return new Response(rewritePlaylist(body, target, url.origin, id), { status: 200, headers: cors(env, req, { "content-type": "application/vnd.apple.mpegurl" }) });
    }
    return new Response(r.body, { status: 200, headers: cors(env, req, { "content-type": r.headers.get("content-type") || "video/mp2t", "cache-control": "public, max-age=30" }) });
  } catch (e) {
    return h.jsonRes({ ok: false, error: (e && e.name === "AbortError") ? "DJKA tidak merespons (timeout)" : "gagal: " + String((e && e.message) || e).slice(0, 80) }, 502, env, req, cors(env, req));
  }
}
