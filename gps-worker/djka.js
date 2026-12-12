// Proxy HLS + snapshot CCTV Stasiun DJKA Kemenhub (cctv-stasiun.kemenhub.go.id).
//   GET /api/djka/hls?src=<id>[&u=<path segmen/playlist anak>]   -> playlist m3u8 (URL di dalamnya ditulis ulang lewat rute ini) / segmen
//   GET /api/djka/snapshot?src=<id>                              -> JPEG terbaru (frame.jpeg: ringan, untuk pratinjau peta/kartu stasiun)
// Situs sumber dilindungi WAF F5 BIG-IP (cookie TS01481f97...) + cek Referer stream.html?src=<id>. WAF sering membalas "200 OK" bertipe text/html
// ("Request Rejected") alih-alih 403, jadi setiap respons DIVALIDASI isinya (playlist harus #EXTM3U, snapshot harus gambar, segmen bukan HTML).
// Bila tidak sah: cookie sesi diperbarui dari stream.html lalu permintaan diulang SEKALI secara transparan dalam panggilan yang sama.
// Cookie disimpan 10 menit (memori isolate + KV/D1). Hanya host DJKA dan 20 id kamera katalog yang boleh diproxy.
import DJKA from "./djka-stations.json";
import { kvGet, kvSet } from "./index.js";
import { parseM3u8 } from "./cctv.js";

const HOST = "cctv-stasiun.kemenhub.go.id", ORIGIN = "https://" + HOST;
const SESSION_TTL_MS = 10 * 60000, FETCH_TIMEOUT_MS = 12000, MAX_U_LEN = 600;
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const IDS = new Set(DJKA.flatMap((s) => s.cameras.map((c) => c.id)));
export const DJKA_STATIONS = DJKA;
export const isDjkaId = (id) => IDS.has(String(id));
/** Daftar datar kamera DJKA: [{ id, title, lat, lng, station, code }] (dipakai pemantau dekat-CCTV). */
export const DJKA_CAMERAS = DJKA.flatMap((s) => s.cameras.filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng)).map((c) => ({ id: c.id, title: s.name + " — " + c.name, lat: c.lat, lng: c.lng, station: s.name, code: s.code || "" })));

let mem = null, inflight = null;
function cookieJar(res) {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  return raw.map((c) => String(c).split(";")[0].trim()).filter((c) => c.includes("=")).join("; ");
}
async function timedFetch(url, init, timeoutMs) { return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs || FETCH_TIMEOUT_MS) }); }
export function _resetSession() { mem = null; inflight = null; }
const SESS_URL = "https://djka-session.internal/cookie";
const hasCaches = () => typeof caches !== "undefined" && caches.default;
/** Gabung cookie lama + Set-Cookie dari respons (nama sama = nilai baru; F5 BIG-IP sering memutar cookie TS di tiap respons). */
export function mergeCookies(oldJar, res) {
  const add = cookieJar(res); if (!add) return oldJar || "";
  const m = new Map(); for (const c of String(oldJar || "").split(/;\s*/).filter(Boolean)) m.set(c.split("=")[0], c);
  for (const c of add.split(/;\s*/).filter(Boolean)) m.set(c.split("=")[0], c);
  return [...m.values()].join("; ");
}
async function saveSession(env, jar) {
  mem = { cookie: jar, at: Date.now() };
  try { if (hasCaches()) await caches.default.put(SESS_URL, new Response(JSON.stringify(mem), { headers: { "content-type": "application/json", "cache-control": "max-age=" + Math.round(SESSION_TTL_MS / 1000) } })); } catch (e) { /* tanpa Cache API */ }
  await kvSet(env, "djka_sess", mem).catch(() => {});
}
async function dropSession() { mem = null; try { if (hasCaches()) await caches.default.delete(SESS_URL); } catch (e) { /* abaikan */ } }
async function getSession(env, id, force) {
  const now = Date.now();
  if (force) await dropSession();                                                  // soft-block WAF: buang cookie lama (memori + Cache API), ambil baru
  if (!force && mem && now - mem.at < SESSION_TTL_MS) return mem.cookie;
  if (!force) {
    try { if (hasCaches()) { const r = await caches.default.match(SESS_URL); if (r) { const k = await r.json(); if (k && now - (k.at || 0) < SESSION_TTL_MS) { mem = k; return k.cookie; } } } } catch (e) { /* lanjut */ }
    const k = await kvGet(env, "djka_sess").catch(() => null); if (k && now - (k.at || 0) < SESSION_TTL_MS) { mem = k; return k.cookie; }
  }
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      // GET stream.html?src=<id> menangkap Set-Cookie sesi F5 (TS01481f97...). Bila belum ada, coba beranda dan /api/streams (go2rtc) untuk melengkapi.
      let jar = "";
      for (const path of [`/stream.html?src=${encodeURIComponent(id)}`, "/", "/api/streams"]) {
        try {
          const r = await timedFetch(ORIGIN + path, { headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "id-ID,id;q=0.9", ...CH, ...(jar ? { cookie: jar } : {}), "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", "upgrade-insecure-requests": "1" }, redirect: "follow" });
          try { r.body && await r.body.cancel(); } catch (e) { /* abaikan */ }
          jar = mergeCookies(jar, r);
        } catch (e) { /* coba path berikutnya */ }
        if (/TS[0-9a-f]{6,}=/i.test(jar)) break;
      }
      jar = [jar, env.DJKA_COOKIE || ""].filter(Boolean).join("; ");               // DJKA_COOKIE (opsional, secret) = cadangan manual bila WAF mengubah cara cookie diberikan
      await saveSession(env, jar);
      return jar;
    } finally { inflight = null; }
  })();
  return inflight;
}
const CH = { "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"', "sec-ch-ua-mobile": "?1", "sec-ch-ua-platform": '"Android"' };
function upstreamHeaders(id, cookie, accept, kind) {
  const h = { "user-agent": UA, referer: `${ORIGIN}/stream.html?src=${encodeURIComponent(id)}`, origin: ORIGIN, accept: accept || "*/*", "accept-language": "id-ID,id;q=0.9", ...CH,
    "sec-fetch-site": "same-origin", "sec-fetch-mode": kind === "image" ? "no-cors" : "cors", "sec-fetch-dest": kind === "image" ? "image" : "empty" };
  if (cookie) h.cookie = cookie;
  return h;
}
const isJpeg = (b) => b && b.length >= 2 && b[0] === 0xff && b[1] === 0xd8;
/** Murni: apakah isi balasan sah untuk jenis yang diminta? kind: "playlist" (butuh text) | "image" (butuh bytes) | "binary" (hanya header). */
export function djkaValid(kind, status, ct, text, bytes) {
  ct = String(ct || "").toLowerCase();
  if (status === 401 || status === 403 || status === 502) return false;                 // ditolak WAF / gateway: coba lagi sekali dengan cookie baru
  if (status < 200 || status >= 300) return true;                         // 404/5xx: bukan tantangan WAF, laporkan apa adanya
  if (kind === "playlist") return /^#EXTM3U/.test(String(text || "").trimStart());
  if (kind === "image") return /^image\//.test(ct) ? true : isJpeg(bytes);
  return !ct.includes("text/html");                                       // segmen / lainnya: HTML = halaman "Request Rejected"
}
// Ambil dari DJKA dengan validasi isi + perbarui cookie sekali. Mengembalikan { r, text?, bytes?, ok } (r.body belum dibaca untuk kind "binary").
async function djkaGet(env, id, url, accept, kind, timeoutMs) {
  let cookie = await getSession(env, id, false), last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await timedFetch(url, { headers: upstreamHeaders(id, cookie, accept, kind) }, timeoutMs);
    const ct = r.headers.get("content-type") || "";
    let text, bytes;
    if (kind === "playlist" && r.ok) text = await r.text();
    else if (kind === "image" && r.ok) bytes = new Uint8Array(await r.arrayBuffer());
    const ok = djkaValid(kind, r.status, ct, text, bytes);
    const hint = /html|text/i.test(ct) || r.status >= 400 ? String(text || (bytes ? new TextDecoder().decode(bytes.slice(0, 200)) : "")).replace(/\s+/g, " ").slice(0, 100) : "";
    last = { r, text, bytes, ok, hint, ct: ct.split(";")[0] };
    if (ok) { if (attempt > 0 || !mem || !mem.cookie.includes("=")) { const j = mergeCookies(cookie, r); if (j !== cookie) await saveSession(env, j).catch(() => {}); } return last; }
    if (kind === "binary") { try { r.body && await r.body.cancel(); } catch (e) { /* abaikan */ } }
    if (attempt === 0) cookie = await getSession(env, id, true);
  }
  return last;
}
function cors(extra) {
  return { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "range, content-type", "access-control-expose-headers": "content-length, content-range, x-djka-fallback, x-cctv-code", "cache-control": "no-store", ...(extra || {}) };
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

// ---------- dipakai pemantau dekat-CCTV: klip (3-4 segmen .ts terbaru) dan burst snapshot ----------
const streamUrl = (id) => `${ORIGIN}/api/stream.m3u8?src=${encodeURIComponent(id)}`;
const sameHostHttps = (u) => { try { const x = new URL(u); return x.protocol === "https:" && x.hostname === HOST; } catch (e) { return false; } };
/** Gabungan segmen .ts terbaru (maks maxSegments, total <= maxBytes). { bytes, segments, reason }. Tidak pernah melempar. */
export async function djkaClip(env, id, opt) {
  opt = opt || {};
  const maxSeg = opt.maxSegments || 4, maxBytes = opt.maxBytes || 5 * 1024 * 1024, deadline = opt.deadline || Date.now() + 14000;
  const left = () => Math.max(500, Math.min(5000, deadline - Date.now()));
  try {
    if (!isDjkaId(id)) return { bytes: null, segments: 0, reason: "id tidak dikenal" };
    let g = await djkaGet(env, id, streamUrl(id), "application/vnd.apple.mpegurl,*/*;q=0.5", "playlist", left());
    if (!g.ok || !g.text) return { bytes: null, segments: 0, reason: "playlist ditolak (" + (g.r && g.r.status) + ")" };
    let pl = parseM3u8(g.text, streamUrl(id));
    if (pl.kind === "master" && pl.variants.length && sameHostHttps(pl.variants[0].url)) {
      g = await djkaGet(env, id, pl.variants[0].url, "application/vnd.apple.mpegurl,*/*;q=0.5", "playlist", left());
      if (!g.ok || !g.text) return { bytes: null, segments: 0, reason: "playlist varian ditolak" };
      pl = parseM3u8(g.text, pl.variants[0].url);
    }
    if (pl.kind === "unsupported") return { bytes: null, segments: 0, reason: pl.reason };
    if (pl.kind !== "media" || !pl.segments.length) return { bytes: null, segments: 0, reason: "tanpa segmen" };
    const picked = pl.segments.slice(-maxSeg).filter((s) => sameHostHttps(s.url));
    const parts = []; let used = 0;
    for (let i = picked.length - 1; i >= 0 && Date.now() < deadline - 400; i--) {       // terbaru dulu; segmen lebih lama hanya bila masih muat
      try {
        const s = await djkaGet(env, id, picked[i].url, "video/mp2t,*/*;q=0.5", "binary", left());
        if (!s.ok || !s.r.ok) break;
        const b = new Uint8Array(await s.r.arrayBuffer());
        if (used + b.length > maxBytes) break;
        parts.unshift(b); used += b.length;
      } catch (e) { break; }
    }
    if (!parts.length) return { bytes: null, segments: 0, reason: "segmen gagal diunduh" };
    const out = new Uint8Array(used); let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return { bytes: out, segments: parts.length, reason: null };
  } catch (e) { return { bytes: null, segments: 0, reason: String((e && e.message) || e).slice(0, 80) }; }
}
/** Segmen .ts yang BELUM ada di seen (array kunci path), maks `max` terbaru, urut lama -> baru. Dipakai perekam sesi (cctvrec.js) tiap update GPS di radius yang sama.
 *  Mengembalikan { segments: [{ key, bytes }], reason }. Tidak pernah melempar. */
export async function djkaSegments(env, id, opt) {
  opt = opt || {};
  const max = opt.max || 4, seen = new Set(opt.seen || []), maxBytes = opt.maxBytes || 5 * 1024 * 1024, deadline = opt.deadline || Date.now() + 9000;
  const left = () => Math.max(500, Math.min(5000, deadline - Date.now()));
  try {
    if (!isDjkaId(id)) return { segments: [], reason: "id tidak dikenal" };
    let g = await djkaGet(env, id, streamUrl(id), "application/vnd.apple.mpegurl,*/*;q=0.5", "playlist", left());
    if (!g.ok || !g.text) return { segments: [], reason: "playlist ditolak (" + (g.r && g.r.status) + ")" };
    let pl = parseM3u8(g.text, streamUrl(id));
    if (pl.kind === "master" && pl.variants.length && sameHostHttps(pl.variants[0].url)) {
      g = await djkaGet(env, id, pl.variants[0].url, "application/vnd.apple.mpegurl,*/*;q=0.5", "playlist", left());
      if (!g.ok || !g.text) return { segments: [], reason: "playlist varian ditolak" };
      pl = parseM3u8(g.text, pl.variants[0].url);
    }
    if (pl.kind !== "media" || !pl.segments.length) return { segments: [], reason: pl.reason || "tanpa segmen" };
    const keyOf = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch (e) { return u; } };
    const fresh = pl.segments.filter((s) => sameHostHttps(s.url) && !seen.has(keyOf(s.url))).slice(-max), out = []; let used = 0;
    for (const s of fresh) {
      if (Date.now() >= deadline - 300) break;
      try {
        const r = await djkaGet(env, id, s.url, "video/mp2t,*/*;q=0.5", "binary", left());
        if (!r.ok || !r.r.ok) break;
        const b = new Uint8Array(await r.r.arrayBuffer());
        if (used + b.length > maxBytes) break;
        out.push({ key: keyOf(s.url), bytes: b }); used += b.length;
      } catch (e) { break; }
    }
    return { segments: out, reason: out.length ? null : "segmen gagal diunduh" };
  } catch (e) { return { segments: [], reason: String((e && e.message) || e).slice(0, 80) }; }
}
/** Cadangan bila klip gagal: n frame.jpeg berjarak gapMs. Mengembalikan array Uint8Array (bisa kosong). */
export async function djkaSnapshotBurst(env, id, n, gapMs) {
  const out = [];
  try {
    if (!isDjkaId(id)) return out;
    let miss = 0;
    for (let i = 0; i < (n || 3); i++) {
      const g = await djkaGet(env, id, `${ORIGIN}/api/frame.jpeg?src=${encodeURIComponent(id)}`, "image/jpeg,image/*;q=0.8", "image", 6000).catch(() => null);
      if (g && g.ok && g.bytes && g.bytes.length) { out.push(g.bytes); miss = 0; } else if (++miss >= 2) break;      // 2x gagal berturut-turut: kamera mati, jangan buang waktu cron
      if (i < (n || 3) - 1) await new Promise((r) => setTimeout(r, gapMs || 1500));
    }
  } catch (e) { /* kembalikan yang sudah ada */ }
  return out;
}

export async function handleDjka(req, env, ctx, h) {
  const url = new URL(req.url), path = url.pathname;
  const J = (o, st, extra) => h.jsonRes(o, st, env, req, cors(extra));
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors({ "access-control-max-age": "86400" }) });
  if (req.method !== "GET") return J({ ok: false, error: "method tidak didukung" }, 405);
  const gate = h.appCheck(env, req, path);
  if (gate) return J({ ok: false, error: gate.error }, gate.status);
  const id = url.searchParams.get("src") || "";
  if (!IDS.has(id)) return J({ ok: false, error: "kamera DJKA tidak dikenal" }, 404);
  try {
    if (path === "/api/djka/snapshot") {
      const g = await djkaGet(env, id, `${ORIGIN}/api/frame.jpeg?src=${encodeURIComponent(id)}`, "image/jpeg,image/*;q=0.8", "image");
      if (!g.ok || !g.r.ok || !g.bytes) return J({ ok: false, error: "snapshot DJKA tidak tersedia (HTTP " + g.r.status + ")", code: g.r.ok ? "html_block" : g.r.status === 403 ? "origin_denied" : g.r.status === 404 ? "not_found" : "origin_error", upstreamStatus: g.r.status, reason: "snapshot DJKA ditolak (HTTP " + g.r.status + (g.ct ? ", " + g.ct : "") + (g.hint ? ": " + g.hint : "") + "); cookie sudah diperbarui 1x", hint: g.hint || "" }, g.r.ok ? 502 : (g.r.status === 404 ? 404 : 502));
      return new Response(g.bytes, { status: 200, headers: cors({ "content-type": /^image\//i.test(g.r.headers.get("content-type") || "") ? g.r.headers.get("content-type") : "image/jpeg" }) });
    }
    // /api/djka/hls
    const u = url.searchParams.get("u");
    let target = streamUrl(id);
    if (u) {
      if (u.length > MAX_U_LEN || u.charAt(0) !== "/" || u.startsWith("//")) return J({ ok: false, error: "parameter u tidak valid" }, 400);
      target = ORIGIN + u;
    }
    const isList = !u || /\.m3u8(\?|$)/i.test(u);
    const g = await djkaGet(env, id, target, "application/vnd.apple.mpegurl,application/x-mpegURL,video/*;q=0.9,*/*;q=0.5", isList ? "playlist" : "binary");
    // HLS gagal (403 / 502 / WAF "Request Rejected" setelah cookie diperbarui 1x): arahkan pemutar ke endpoint snapshot DJKA (header x-djka-fallback + payload fallback).
    const fb = (code, reason, st) => J({ ok: false, error: reason, code, upstreamStatus: st, reason, fallback: { mode: "snapshot", snapshotUrl: `${url.origin}/api/djka/snapshot?src=${encodeURIComponent(id)}`, refreshSec: 4 } }, g.r.status === 404 ? 404 : 502, { "x-djka-fallback": "snapshot", "x-cctv-code": code });
    if (!g.r.ok) return fb(g.r.status === 403 || g.r.status === 401 ? "origin_denied" : g.r.status === 404 ? "not_found" : "origin_error", "stream DJKA tidak tersedia (HTTP " + g.r.status + ")", g.r.status);
    if (!g.ok) return fb("html_block", "DJKA menolak permintaan (Request Rejected" + (g.hint ? ": " + g.hint : "") + "); cookie sudah diperbarui 1x, gunakan mode snapshot", g.r.status);
    if (isList) return new Response(rewritePlaylist(g.text, target, url.origin, id), { status: 200, headers: cors({ "content-type": "application/vnd.apple.mpegurl" }) });
    return new Response(g.r.body, { status: 200, headers: cors({ "content-type": g.r.headers.get("content-type") || "video/mp2t", "cache-control": "public, max-age=30" }) });
  } catch (e) {
    return J({ ok: false, error: (e && e.name === "AbortError") ? "DJKA tidak merespons (timeout)" : "gagal: " + String((e && e.message) || e).slice(0, 80) }, 502);
  }
}
