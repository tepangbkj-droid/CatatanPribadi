// Dasar fetch ke server kamera untuk proxy CCTV (entry.js): galat terstruktur, fallback http:// untuk host dengan sertifikat SSL bermasalah
// (HTTP 525/526 dari edge Cloudflare), redirect terkontrol, timeout AbortSignal.timeout per fetch.
// Galat proxy terstruktur: code (timeout | ssl_invalid | origin_denied | not_found | rate_limited | origin_error | html_block | unreachable | blocked_host | bad_redirect | bad_stream),
// upstreamStatus (HTTP status asli server kamera, bila ada), reason (kalimat penyebab untuk UI).
export class ProxyError extends Error {
  constructor(status, msg, meta) { super(msg); this.status = status; this.code = (meta && meta.code) || codeFromStatus(status); this.upstreamStatus = meta && meta.upstreamStatus != null ? meta.upstreamStatus : null; this.reason = (meta && meta.reason) || msg; }
}
export function codeFromStatus(st) {
  if (st === 525 || st === 526) return "ssl_invalid";
  if (st === 401 || st === 403) return "origin_denied";
  if (st === 404) return "not_found";
  if (st === 429) return "rate_limited";
  if (st === 504 || st === 408) return "timeout";
  if (st >= 500) return "origin_error";
  return "proxy_error";
}
export const isTimeoutErr = (e) => !!e && (e.name === "TimeoutError" || e.name === "AbortError");

// ---------- host dengan sertifikat SSL bermasalah: paksa http:// (HTTP 526 dari edge Cloudflare) ----------
// Tanpa bawaan. Tambah lewat env CCTV_HTTP_HOSTS ("a.com,b.net"). Host yang membalas 525/526 lewat https juga diingat 30 menit (adaptif).
const HTTP_ONLY_DEFAULT = [], HTTP_ONLY_TTL_MS = 30 * 60000;      // atcsindonesia.info sudah dihapus (ATCS memakai atcsindonesia.com); host lain lewat CCTV_HTTP_HOSTS
const httpOnlyDyn = new Map();                              // host -> waktu kedaluwarsa
function httpOnlyList(env) { const l = String((env && env.CCTV_HTTP_HOSTS) || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean); return l.length ? [...HTTP_ONLY_DEFAULT, ...l] : HTTP_ONLY_DEFAULT; }
export function isHttpOnly(env, host) {
  host = String(host || "").toLowerCase();
  if (httpOnlyList(env).some((d) => host === d || host.endsWith("." + d))) return true;
  const t = httpOnlyDyn.get(host); if (t && t > Date.now()) return true; if (t) httpOnlyDyn.delete(host);
  return false;
}
export function markHttpOnly(host) { httpOnlyDyn.set(String(host).toLowerCase(), Date.now() + HTTP_ONLY_TTL_MS); while (httpOnlyDyn.size > 100) httpOnlyDyn.delete(httpOnlyDyn.keys().next().value); }
/** Domain lama atcsindonesia.info (sertifikat ditolak, HTTP 526) selalu dialihkan ke atcsindonesia.com. */
export function fixLegacyHost(u) {
  if (!u || !/(^|\.)atcsindonesia\.info$/i.test(u.hostname)) return u;
  const n = new URL(u.href); n.protocol = "https:"; n.port = ""; n.hostname = u.hostname.replace(/atcsindonesia\.info$/i, "atcsindonesia.com"); return n;
}
export function toHttpUrl(u) { if (u.protocol !== "https:" || u.port) return u; const n = new URL(u.href); n.protocol = "http:"; return n; }
export function preferHttp(env, u) { return u.protocol === "https:" && !u.port && isHttpOnly(env, u.hostname) ? toHttpUrl(u) : u; }

// Ikuti pengalihan satu per satu (maks 4) dan periksa ulang tiap host, supaya whitelist tidak bisa dilewati lewat redirect.
// Tambahan: host SSL-bermasalah dipaksa http:// (redirect: "manual"); 525/526 dari https -> ulangi lewat http:// sekali; redirect balik ke https
// untuk host itu tidak diikuti (akan memantul tanpa akhir) melainkan dilaporkan sebagai ssl_invalid. Referer/Origin disesuaikan ke host + skema tujuan.
export async function fetchUpstream(startUrl, headers, timeoutMs, env, deps) {
  deps = deps || {};
  const doFetch = deps.fetchFn || fetch, hostBlocked = deps.hostBlocked || (() => false), hostAllowed = deps.hostAllowed || (() => true);
  let url = preferHttp(env, startUrl), httpTried = url.protocol === "http:" && startUrl.protocol === "https:";
  const seen = new Set();
  for (let hop = 0; hop <= 4; hop++) {
    const key = url.href; if (seen.has(key)) throw new ProxyError(508, "pengalihan berputar di " + url.host, { code: "bad_redirect" }); seen.add(key);
    const h = new Headers(headers);
    for (const k of ["referer", "origin"]) { const v = h.get(k); try { if (v) { const nu = new URL(v); if (nu.hostname === url.hostname && nu.protocol !== url.protocol) { nu.protocol = url.protocol; h.set(k, k === "origin" ? nu.origin : nu.href); } } } catch (e) { /* abaikan */ } }      // hanya skema yang menyesuaikan; path Referer (mis. /cctv) dipertahankan
    let res;
    try { res = await doFetch(url.href, { method: "GET", headers: h, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) {
      if (isTimeoutErr(e)) throw new ProxyError(504, "server kamera tidak merespons dalam " + Math.round(timeoutMs / 1000) + " dtk: " + url.host, { code: "timeout", reason: "waktu habis " + Math.round(timeoutMs / 1000) + " dtk (origin offline atau memblokir IP Cloudflare)" });
      if (url.protocol === "https:" && !httpTried && /ssl|tls|certificate/i.test(String(e && e.message))) { markHttpOnly(url.hostname); url = toHttpUrl(url); httpTried = true; continue; }
      throw e;
    }
    if ((res.status === 526 || res.status === 525) && url.protocol === "https:" && !httpTried && !url.port) {   // sertifikat origin ditolak edge: ulangi lewat http://
      try { await res.body.cancel(); } catch (e) { /* abaikan */ }
      markHttpOnly(url.hostname); url = toHttpUrl(url); httpTried = true; continue;
    }
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!loc) return { res, url };
    try { await res.body.cancel(); } catch (e) { /* abaikan */ }
    let next;
    try { next = new URL(loc, url); } catch (e) { throw new ProxyError(502, "alamat pengalihan tidak valid", { code: "bad_redirect" }); }
    if (!/^https?:$/.test(next.protocol) || hostBlocked(next.hostname) || !hostAllowed(env, next.hostname)) {
      throw new ProxyError(403, "pengalihan ke host yang tidak diizinkan: " + next.hostname, { code: "blocked_host" });
    }
    if (next.protocol === "https:" && !next.port && isHttpOnly(env, next.hostname)) {          // origin memaksa HTTPS padahal sertifikatnya ditolak
      const back = toHttpUrl(next);
      if (back.href === url.href || seen.has(back.href)) throw new ProxyError(526, "server kamera memaksa HTTPS tetapi sertifikat SSL-nya tidak valid (" + next.host + ")", { code: "ssl_invalid", upstreamStatus: res.status, reason: "sertifikat SSL server kamera tidak valid dan origin memaksa HTTPS" });
      next = back;
    }
    url = next;                                                                                 // port alternatif / host lain yang diizinkan: diikuti
  }
  throw new ProxyError(508, "terlalu banyak pengalihan", { code: "bad_redirect" });
}


// ---------- penulisan ulang playlist HLS ----------
// Host yang lolos whitelist dialihkan lewat proxy (segmen .ts / sub-playlist tetap lewat Worker); host SSL-bermasalah ditulis http://;
// host di luar whitelist hanya dijadikan URL absolut.
export function rewriteM3u8(text, baseUrl, selfBase, env, deps) {
  deps = deps || {};
  const hostBlocked = deps.hostBlocked || (() => false), hostAllowed = deps.hostAllowed || (() => true);
  const prox = (raw) => {
    if (/^data:/i.test(raw)) return raw;
    let abs;
    try { abs = new URL(raw, baseUrl); } catch (e) { return raw; }
    if (!/^https?:$/.test(abs.protocol)) return raw;
    if (env && (hostBlocked(abs.hostname) || !hostAllowed(env, abs.hostname))) return abs.href;
    abs = fixLegacyHost(abs);
    if (env) abs = preferHttp(env, abs);                                                    // segmen .ts / sub-playlist host SSL-bermasalah langsung http://
    return selfBase + "/api/proxy/cctv?url=" + encodeURIComponent(abs.href);
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.charAt(0) === "#") return line.replace(/URI="([^"]+)"/g, (m, uri) => 'URI="' + prox(uri) + '"');
    return prox(t);
  }).join("\n");
}

