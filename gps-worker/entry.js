// =====================================================================================
// entry.js — pintu masuk Worker (wrangler.toml: main = "entry.js").
// Menambah dua endpoint publik, selebihnya diteruskan apa adanya ke index.js (tidak diubah):
//
//   GET /api/proxy/cctv/<prefix>/<path>   (alias lama: /api/proxy-cctv?url=)
//       Proxy HLS untuk alamat relatif milik data ATCS. <prefix> dipetakan ke upstream aslinya SEBELUM fetch:
//         /api/proxy/cctv/bali/...               -> https://transcode.baliprov.go.id/...   (prefix "/bali" dibuang)
//         /api/proxy/cctv/asahan/...             -> https://cctv.asahankab.go.id/...       (prefix "/asahan" dibuang)
//         /api/proxy/cctv/binamarga-tol-cctv/... -> https://jmlive.jasamarga.com/...       (prefix dibuang)
//         prefix lain                            -> https://atcsindonesia.com/api/proxy/cctv/<prefix>/... (satu-satunya upstream bawaan; domain lama .info dialihkan ke .com)
//       Prefix yang dipetakan juga punya cadangan: path asli di atcsindonesia.com/.info bila upstream khusus gagal.
//       Pemetaan bisa ditambah lewat variabel CCTV_PREFIX_MAP (JSON {"prefix":"https://host"}).
//   GET /api/proxy/cctv?url=<URL penuh, atau path relatif "/api/...">
//       Proxy URL langsung yang tidak punya header CORS / memakai port non-standar (mis. pelindung.bandung.go.id:3443).
//   Bila upstream membalas JSON (mis. ATCS "balitower-m/<id>"), Worker mencari alamat media di dalamnya (.m3u8 / gambar),
//   mengikutinya (maks 2 lompatan, tetap lewat whitelist host), dan mengalirkan hasilnya. Tanpa alamat media: HTTP 502 + isi pesan upstream.
//   Keduanya: menyuntikkan Referer + Origin, menulis ulang playlist .m3u8 (segmen .ts/.m4s, sub-playlist, #EXT-X-KEY/MAP/MEDIA)
//   agar ikut lewat proxy, menolak respons text/html (halaman error/blokir) dengan status 502, dan selalu menyertakan header CORS.
//   GET /api/cctv-points?bbox=S,W,N,E
//       Titik lampu lalu lintas & kamera pengawas (OpenStreetMap/Overpass) untuk satu kotak peta,
//       di-cache 15 menit (Cache API + memori isolate) supaya browser tidak timeout.
//
// Perilaku proxy:
//   - Header Referer/Origin dicoba BERURUTAN per host sumber (portal resmi, host kamera sendiri, domain induk,
//     atcsindonesia.com, lalu tanpa header) sampai server kamera menerima; profil yang berhasil diingat per host
//     (memori isolate) dan dilaporkan di header respons x-cctv-ref.
//   - Whitelist host = akhiran domain (subdomain ikut). Wildcard bawaan *.atcsindonesia.com, *.binamarga.pu.go.id,
//     *.jasamarga.com, *.balitower.co.id, *.jakarta.go.id SELALU aktif, digabung dengan CCTV_PROXY_HOSTS.
//   - Origin WebView/APK Capacitor (https://localhost, http://localhost, capacitor://localhost, ionic://localhost)
//     otomatis diizinkan. Sub-request aset media (.ts .m4s .jpg .png .webp, atau <img>/<video> bertanda
//     Sec-Fetch-Dest) boleh tanpa Origin/Referer karena WebView sering tidak mengirimnya.
//
// Variabel (wrangler.toml [vars]):
//   ALLOW_ORIGIN     WAJIB untuk proxy. Origin aplikasi (boleh beberapa, pisah koma). /api/proxy-cctv hanya melayani permintaan
//                    yang header Origin atau Referer-nya cocok; permintaan langsung dari luar (tanpa keduanya) ditolak 403,
//                    kecuali aset media (lihat di atas).
//   CCTV_PROXY_HOSTS WAJIB untuk proxy. Daftar host yang BOLEH diproxy (akhiran domain, subdomain ikut; boleh IP persis).
//                    Pengalihan (redirect) ke host di luar daftar juga ditolak.
// Catatan keamanan: pemeriksaan Origin/Referer menahan pemakaian dari situs lain lewat browser, tetapi bukan autentikasi:
// klien non-browser bisa memalsukan header. Batas sebenarnya adalah daftar CCTV_PROXY_HOSTS + kuota Worker.
//
// CATATAN: Cache API (caches.default) TIDAK aktif di domain *.workers.dev; di sana yang bekerja hanya
// cache memori isolate (lebih pendek umurnya). Pasang Custom Domain/Route agar cache 15 menit penuh bekerja.
// =====================================================================================
import base from "./index.js";
import { handleAdmin } from "./admin.js";
import { gpsGate, handleGpsAccess } from "./gpsaccess.js";
import { cctvEnabled, canCctv, gpsPublicEnabled } from "./admin-core.js";
import { handleTrafficTile, handleTrafficStatus, handleCorridorCheck } from "./traffic.js";
import { handleSnapRoads } from "./snap.js";
import { handleDjka } from "./djka.js";
import { setProxyGet, INTERNAL_ORIGIN, isInternal, internalHeaders } from "./proxyhook.js";
import { ProxyError, codeFromStatus, isTimeoutErr, preferHttp, fixLegacyHost, fetchUpstream as fetchUp, rewriteM3u8 as rewriteM3u8Core } from "./proxyfetch.js";
import { cachedBalitower, resolveBalitower } from "./atcsresolve.js";
import { handleTelegramWebhook, handleTelegramSetup } from "./telegram.js";
import { withFirebaseEnv, fcmDiagnose, serviceAccount } from "./fcm.js";
import { handleIop, handleCompat, iopTick, iopPrimary } from "./iopgps.js";
import { handlePlacesSync, handleGeofenceStatus, handleNotify, handlePing, trackerTick, pruneOld, decoratePos, telegramHealth, telegramConfig } from "./geo.js";
import { smartTick, pollingThrottled } from "./smart.js";
import { handleNotifyTransaction, handleParseReceipt, handleBriefing, handleMaintenance, handlePresets, handlePresetUse } from "./bukukas.js";
import { refreshState } from "./iopgps.js";
import { handleFamilyLocation, handleFamilyLocations, handlePingLocation, handleFamilyState, handleFamilySosAck, handleFamilySosCancel, handleFamilySos, handleRegisterFcm, familyTick } from "./family.js";

// Header keamanan tambahan untuk respons Worker lama (tanpa CSP agar audio/CCTV tidak terganggu).
function hardened(res) {
  try {
    const h = new Headers(res.headers);
    h.set("x-content-type-options", "nosniff"); h.set("x-frame-options", "DENY");
    h.set("referrer-policy", "no-referrer"); h.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    if (/json/i.test(h.get("content-type") || "")) h.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");   // hanya JSON: audio/CCTV tidak terganggu
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  } catch (e) { return res; }
}

const REFERER = "https://atcsindonesia.com/";
const ORIGIN = "https://atcsindonesia.com";
const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const UPSTREAM_TIMEOUT_MS = 8000;         // setiap fetch ke server kamera: AbortSignal.timeout(8000) agar tidak menggantung saat origin mati / memblokir IP Cloudflare
const SNIFF_MAX_BYTES = 3 * 1024 * 1024;
const MAX_URL_LEN = 4096;            // URL segmen bertoken bisa panjang; sebelumnya 2000 membuat HTTP 400

// ---------- CORS & asal permintaan ----------
// Origin WebView/APK Capacitor: selalu diizinkan, di luar ALLOW_ORIGIN.
const APK_ORIGINS = ["https://localhost", "http://localhost", "capacitor://localhost", "ionic://localhost"];

function envOrigins(env) {
  return String(env.ALLOW_ORIGIN || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
}
function allowedOrigins(env) {
  return Array.from(new Set(envOrigins(env).concat(APK_ORIGINS)));
}
function corsHeaders(env, req) {
  const mine = envOrigins(env), list = allowedOrigins(env);
  const o = req && req.headers.get("origin");
  return {
    "access-control-allow-origin": mine.length ? (o && list.includes(o) ? o : mine[0]) : "null",   // allowlist ketat, tidak pernah "*"
    "access-control-allow-methods": "GET, OPTIONS",
    "access-control-allow-headers": "range, content-type",
    "access-control-expose-headers": "content-length, content-range, accept-ranges, x-cctv-cache, x-cctv-upstream, x-cctv-ref",
    "access-control-max-age": "86400",
    "cross-origin-resource-policy": "cross-origin",
    vary: "Origin",
  };
}
// Longgar (dipakai /api/cctv-points): hanya menolak Origin yang jelas salah.
function originForbidden(env, req) {
  const o = req.headers.get("origin");
  return !!(envOrigins(env).length && o && !allowedOrigins(env).includes(o));
}
// Longgar (dipakai /api/traffic-tile): <img> sering tanpa Origin/Referer, jadi hanya tolak bila Origin/Referer ADA tetapi bukan milik aplikasi.
function sourceForbidden(env, req) {
  if (!envOrigins(env).length) return false;
  const o = req.headers.get("origin"), r = req.headers.get("referer");
  const src = o && o !== "null" ? o.replace(/\/+$/, "") : (r ? originOf(r) : null);
  return !!(src && !allowedOrigins(env).includes(src));
}
// "scheme://host[:port]" dari sebuah URL; skema non-standar (capacitor://) tetap menghasilkan origin yang bisa dibandingkan.
function originOf(v) {
  try { const u = new URL(v); return u.origin !== "null" ? u.origin : u.protocol + "//" + u.host; } catch (e) { return null; }
}
// Aset media: WebView/<img>/<video> sering tidak mengirim Origin/Referer (apalagi dengan referrerPolicy no-referrer).
const MEDIA_ASSET_RE = /\.(ts|m4s|mp4|m4a|aac|jpe?g|png|webp|gif)$/i;
function mediaSubrequest(req, assetPath) {
  if (MEDIA_ASSET_RE.test(String(assetPath || "").split(/[?#]/)[0])) return true;
  const dest = (req.headers.get("sec-fetch-dest") || "").toLowerCase();
  if (dest === "image" || dest === "video" || dest === "audio") return true;
  const acc = (req.headers.get("accept") || "").toLowerCase();
  return acc.indexOf("image/") === 0 && acc.indexOf("text/html") < 0;
}
// Ketat (dipakai /api/proxy-cctv): Origin atau Referer harus cocok dengan ALLOW_ORIGIN (+ origin APK).
// Pengecualian: aset media tanpa Origin & Referer (WebView). Host tujuan tetap dibatasi CCTV_PROXY_HOSTS.
function appCheck(env, req, assetPath) {
  if (isInternal(req)) return null;                              // perekam cron (cctv-near/cctvrec) memanggil proxy sendiri: lewati Origin/Referer, kunci internal per-isolate
  if (!envOrigins(env).length) return { status: 500, error: "ALLOW_ORIGIN belum diisi di wrangler.toml; proxy dinonaktifkan" };
  const list = allowedOrigins(env);
  const o = req.headers.get("origin");
  let src = null;
  if (o && o !== "null") src = o.replace(/\/+$/, "");
  else {
    const r = req.headers.get("referer");
    if (r) src = originOf(r);
  }
  if (req.headers.get("x-internal-capture") === "1") return null;
  if (!src) {
    if (mediaSubrequest(req, assetPath)) return null;
    return { status: 403, error: "akses langsung ditolak: permintaan harus datang dari aplikasi (Origin/Referer kosong)" };
  }
  if (!list.includes(src)) return { status: 403, error: "asal permintaan tidak diizinkan" };
  return null;
}
function jsonRes(obj, status, env, req, extra) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders(env, req), "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...(extra || {}) },
  });
}

// ---------- keamanan proxy ----------
function hostBlocked(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (h.includes(":")) return /^(::1?$|f[cd][0-9a-f]{2}:|fe80:|::ffff:)/.test(h);
  return false;
}
// Cadangan bila CCTV_PROXY_HOSTS di wrangler.toml kosong. (Isi wrangler.toml, bila ada, yang dipakai.)
const DEFAULT_PROXY_HOSTS = [
  "atcsindonesia.com", "balitower.co.id", "jasamarga.com",
  "pelindung.bandung.go.id", "transcode.baliprov.go.id", "cctv.asahankab.go.id",
];
// Wildcard subdomain bawaan: SELALU aktif (digabung dengan CCTV_PROXY_HOSTS), supaya CDN/subdomain dinamis
// (segmen .ts, sub-playlist) tidak terblokir walau wrangler.toml belum memuatnya.
const WILDCARD_PROXY_HOSTS = ["*.atcsindonesia.com", "*.binamarga.pu.go.id", "*.jasamarga.com", "*.balitower.co.id", "*.jakarta.go.id"];
function normHost(x) { return String(x || "").trim().toLowerCase().replace(/^\*\./, "").replace(/^\./, "").replace(/\.$/, ""); }
let hostCache = { key: null, list: [] };
function proxyHostList(env) {
  const raw = String(env.CCTV_PROXY_HOSTS || "");
  if (hostCache.key === raw) return hostCache.list;
  const set = new Set(raw.split(",").map(normHost).filter(Boolean));
  if (!set.size) DEFAULT_PROXY_HOSTS.forEach((d) => set.add(normHost(d)));
  WILDCARD_PROXY_HOSTS.forEach((d) => set.add(normHost(d)));
  hostCache = { key: raw, list: Array.from(set) };
  return hostCache.list;
}
// Cocok bila host == domain atau subdomain berapa pun tingkatnya dari domain di daftar ("*.x" dan "x" setara). IP: harus persis.
function hostAllowed(env, hostname) {
  const list = proxyHostList(env);
  if (!list.length) return false;
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!h) return false;
  return list.some((d) => h === d || h.endsWith("." + d));
}

// ---------- pemetaan upstream untuk alamat relatif /api/proxy/cctv/<prefix>/... ----------
const PREFIX_UPSTREAMS = {
  bali: "https://transcode.baliprov.go.id",
  asahan: "https://cctv.asahankab.go.id",
  "binamarga-tol-cctv": "https://jmlive.jasamarga.com",
};
const DEFAULT_UPSTREAMS = ["https://atcsindonesia.com"];
function prefixMap(env) {
  const m = { ...PREFIX_UPSTREAMS };
  if (env.CCTV_PREFIX_MAP) { try { Object.assign(m, JSON.parse(env.CCTV_PREFIX_MAP)); } catch (e) { /* JSON salah: abaikan */ } }
  return m;
}
function defaultUpstreams(env) {
  const l = String(env.CCTV_DEFAULT_UPSTREAMS || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
  return l.length ? l : DEFAULT_UPSTREAMS;
}
// Buang parameter anti-cache "_t=<angka>" milik klien (penyegar snapshot); server kamera tidak perlu/tidak mengenalnya.
function stripCacheBust(s) {
  return String(s).replace(/([?&])_t=\d+(&|$)/, (m, a, b) => (b ? a : "")).replace(/[?&]$/, "");
}
// pathQuery = "/api/proxy/cctv/<prefix>/<sisa>?query" (atau path relatif lain). Hasil: daftar URL upstream yang dicoba berurutan:
//   1) prefix terpetakan  -> upstream khusus dengan prefix DIBUANG
//   2) cadangan           -> atcsindonesia.com dengan path ASLI (prefix tetap ada, itulah bentuk API ATCS)
function upstreamCandidates(env, pathQuery) {
  const pq = stripCacheBust(pathQuery);
  const out = [];
  const add = (b, p) => { try { const u = fixLegacyHost(new URL(p, b)); if (!out.some((x) => x.href === u.href)) out.push(u); } catch (e) { /* abaikan */ } };
  const m = pq.match(/^\/api\/proxy\/cctv\/([^\/?#]+)(\/[^?#]*)?(\?[^#]*)?/);
  if (m) {
    let key = m[1];
    try { key = decodeURIComponent(m[1]); } catch (e) { /* pakai apa adanya */ }
    const mapped = prefixMap(env)[key.toLowerCase()];
    if (mapped) add(mapped, (m[2] || "/") + (m[3] || ""));
  }
  defaultUpstreams(env).forEach((b) => add(b, pq));
  return out;
}

// ---------- profil header Referer/Origin per domain sumber ----------
// Server kamera yang anti-hotlink biasanya hanya menerima Referer dari situsnya sendiri atau portal resminya.
const SOURCE_ORIGINS = [
  [/(^|\.)jasamarga\.com$/i, ["https://www.jasamarga.com", "https://jmlive.jasamarga.com"]],
  [/(^|\.)binamarga\.pu\.go\.id$/i, ["https://binamarga.pu.go.id"]],
  [/(^|\.)balitower\.co\.id$/i, ["https://jakcctv.jakarta.go.id"]],
  [/(^|\.)jakarta\.go\.id$/i, ["https://jakcctv.jakarta.go.id"]],
];
const SECOND_LEVEL_RE = /\.(go|co|ac|or|web|net|my|sch|mil)\.id$/i;
function rootDomain(host) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.indexOf(":") >= 0) return null;
  const p = host.split(".");
  if (p.length <= 2) return host;
  return p.slice(SECOND_LEVEL_RE.test(host) ? -3 : -2).join(".");
}
const profileMemo = new Map();     // hostname -> nama profil yang terakhir berhasil
function rememberProfile(host, name) {
  profileMemo.set(host, name);
  while (profileMemo.size > 200) profileMemo.delete(profileMemo.keys().next().value);
}
// Urutan: CCTV_REFERER (bila diisi) -> portal sumber -> host kamera sendiri -> domain induk -> atcsindonesia.com -> tanpa header.
function headerProfiles(env, target) {
  const host = target.hostname.toLowerCase();
  const list = [], seen = new Set();
  const add = (origin) => {
    const k = origin || "none";
    if (seen.has(k)) return;
    seen.add(k);
    list.push(origin ? { name: k, origin, referer: origin + "/" } : { name: "none", origin: "", referer: "" });
  };
  if (env.CCTV_REFERER) { try { add(new URL(env.CCTV_REFERER).origin); } catch (e) { /* abaikan */ } }
  if (/^(dki-jkt\.balitower\.co\.id|jakcctv\.jakarta\.go\.id)$/.test(host)) add("https://jakcctv.jakarta.go.id");
  if (host === "atcs-dishub.bandung.go.id") add("https://atcs-dishub.bandung.go.id");
  if (host === "cctvjss.jogjakota.go.id") add("https://cctv.jogjakota.go.id");
  if (/(^|\.)atcsindonesia\.com$/i.test(host)) { seen.add("atcs-cctv"); list.push({ name: "atcs-cctv", origin: "https://atcsindonesia.com", referer: "https://atcsindonesia.com/cctv" }); add(target.origin); }
  SOURCE_ORIGINS.forEach((s) => { if (s[0].test(host)) s[1].forEach(add); });
  add(target.origin);
  const root = rootDomain(host);
  if (root) add("https://" + root);
  add(ORIGIN);
  add("");
  const memo = profileMemo.get(host);
  const i = memo ? list.findIndex((p) => p.name === memo) : -1;
  if (i > 0) list.unshift(list.splice(i, 1)[0]);
  return list.slice(0, 6);
}
let uaSeq = 0;
const UA_ROTATE = [
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Mobile Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36",
];
function upstreamHeaders(req, pf) {
  const h = new Headers({
    "user-agent": pf.ua || UA, accept: req.headers.get("accept") || "*/*", "accept-language": "id-ID,id;q=0.9,en;q=0.8",
  });
  if (pf.referer) h.set("referer", pf.referer);
  if (pf.origin) h.set("origin", pf.origin);
  const range = req.headers.get("range"); if (range) h.set("range", range);
  return h;
}

// ---------- penulisan ulang playlist HLS ----------
// Host yang lolos whitelist (termasuk subdomain wildcard) dialihkan lewat proxy; host di luar whitelist hanya dijadikan
// URL absolut (supaya path relatif tidak salah menunjuk ke Worker) dan dibiarkan memakai jalurnya sendiri.
const rewriteM3u8 = (text, baseUrl, selfBase, env) => rewriteM3u8Core(text, baseUrl, selfBase, env, { hostBlocked, hostAllowed });

const MEDIA_EXT = /\.(ts|m4s|mp4|m4a|aac|jpe?g|png|webp|gif|key|vtt|flv)$/i;

// Tebak tipe gambar dari byte awal (server kamera kadang melabeli snapshot sebagai octet-stream).
function sniffImage(buf) {
  const b = new Uint8Array(buf, 0, Math.min(12, buf.byteLength));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return "";
}

// Path aset yang diminta (untuk pengecualian Origin/Referer kosong): path relatif, atau path dari parameter ?url=.
function requestedAssetPath(self) {
  if (self.pathname.startsWith("/api/proxy/cctv/")) return self.pathname;
  const raw = self.searchParams.get("url") || "";
  try { return new URL(raw).pathname; } catch (e) { return raw.split(/[?#]/)[0]; }
}

// Cari alamat media di dalam respons JSON, mis. {"url":".../index.m3u8"}. Mengembalikan { url, msg } (url kosong = tidak ada).
function jsonMediaUrl(text, baseUrl) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { return { url: "", msg: String(text).slice(0, 160) }; }
  const found = [];
  let msg = "", nodes = 0;
  const KEYS = /^(url|stream|streamurl|stream_url|hls|m3u8|link|src|source|image|snapshot|thumbnail|thumb|file|play|playurl)$/i;
  (function walk(v, key, depth) {
    if (nodes++ > 300 || depth > 5) return;
    if (typeof v === "string") {
      const s = v.trim();
      if (/^(error|message|msg|detail)$/i.test(key || "") && !msg) msg = s;
      const rel = s.charAt(0) === "/" && /\.(m3u8|jpe?g|png|webp|mjpe?g)(\?|$)/i.test(s);
      if (!/^https?:\/\//i.test(s) && !rel) return;
      let score = 1;
      if (/\.m3u8(\?|$)/i.test(s)) score = 4;
      else if (/\.(jpe?g|png|webp)(\?|$)/i.test(s) || /snapshot|image|thumb/i.test(s)) score = 3;
      else if (KEYS.test(key || "")) score = 2;
      try { const abs = new URL(s, baseUrl).href; if (abs !== baseUrl) found.push({ score, url: abs }); } catch (e) { /* abaikan */ }
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key, depth + 1));
    else if (v && typeof v === "object") Object.keys(v).forEach((k) => walk(v[k], k, depth + 1));
  })(obj, "", 0);
  found.sort((a, b) => b.score - a.score);
  return { url: found.length ? found[0].url : "", msg };
}

// Coba tiap kandidat upstream dengan profil Referer/Origin berurutan. Hasil: { res, finalU, usedRef } atau { err }.
async function fetchFirst(req, env, self, cands, ov) {
  let lastErr = null;
  for (const target of cands) {
    if (!/^https?:$/.test(target.protocol)) { lastErr = new ProxyError(400, "hanya http/https"); continue; }
    if (target.host === self.host) { lastErr = new ProxyError(400, "tidak boleh memproxy dirinya sendiri"); continue; }
    if (hostBlocked(target.hostname)) { lastErr = new ProxyError(403, "host diblokir: " + target.hostname, { code: "blocked_host" }); continue; }
    if (!hostAllowed(env, target.hostname)) { lastErr = new ProxyError(403, "host tidak ada di daftar CCTV_PROXY_HOSTS: " + target.hostname, { code: "blocked_host" }); continue; }
    for (const pf of (ov ? [ov] : headerProfiles(env, target))) {
      let retry = false;
      try {
        const r = await fetchUp(target, upstreamHeaders(req, pf), UPSTREAM_TIMEOUT_MS, env, { hostBlocked, hostAllowed });
        const rct = (r.res.headers.get("content-type") || "").toLowerCase();
        const htmlOk = /\.m3u8?$/i.test(r.url.pathname);                      // path .m3u8 yang dibalas HTML: baca dulu, mungkin redirect/pembungkus berisi alamat .m3u8 asli (handleProxy)
        if ((r.res.ok || r.res.status === 206) && (!/text\/html/.test(rct) || htmlOk)) {
          rememberProfile(target.hostname.toLowerCase(), pf.name);
          return { res: r.res, finalU: r.url, usedRef: pf.name };
        }
        const st = r.res.status;
        lastErr = r.res.ok
          ? new ProxyError(502, "server kamera mengembalikan halaman HTML (diblokir atau error), bukan stream: " + r.url.host, { code: "html_block", upstreamStatus: st, reason: "origin mengembalikan halaman HTML (diblokir)" })
          : st === 525 || st === 526
            ? new ProxyError(526, "sertifikat SSL server kamera tidak valid (HTTP " + st + "): " + target.host, { code: "ssl_invalid", upstreamStatus: st, reason: "sertifikat SSL server kamera tidak valid" })
            : new ProxyError(st, "server kamera membalas HTTP " + st + " (" + target.host + ")", { upstreamStatus: st, reason: st === 401 || st === 403 ? "ditolak server kamera (HTTP " + st + ")" : "server kamera membalas HTTP " + st });
        try { await r.res.body.cancel(); } catch (e) { /* abaikan */ }
        retry = st !== 416 && st !== 429 && st !== 526 && st !== 525 && st !== 502 && st !== 504;       // 502/504 = masalah di server kamera: ganti Referer tidak membantu (ulang terjadwal ada di handleProxy)
      } catch (e) {
        lastErr = e instanceof ProxyError ? e
          : isTimeoutErr(e) ? new ProxyError(504, "server kamera tidak merespons (waktu habis): " + target.host, { code: "timeout", reason: "waktu habis 8 dtk" })
          : new ProxyError(504, "server kamera tidak dapat dijangkau: " + target.host, { code: "unreachable", reason: "server kamera tidak dapat dijangkau" });
      }
      if (!retry) break;
    }
  }
  return { err: lastErr || new ProxyError(502, "gagal memproxy") };
}

async function handleProxy(req, env) {
  const self = new URL(req.url);
  const gate = appCheck(env, req, requestedAssetPath(self));
  if (gate) return jsonRes({ ok: false, error: gate.error }, gate.status, env, req);

  // 1) tentukan kandidat upstream
  let cands;
  try {
    if (self.pathname.startsWith("/api/proxy/cctv/")) cands = upstreamCandidates(env, self.pathname + self.search);
    else {
      const raw = self.searchParams.get("url") || "";
      if (!raw || raw.length > MAX_URL_LEN) return jsonRes({ ok: false, error: "parameter url kosong atau terlalu panjang" }, 400, env, req);
      cands = raw.charAt(0) === "/" ? upstreamCandidates(env, raw) : [fixLegacyHost(new URL(raw))];
    }
  } catch (e) { return jsonRes({ ok: false, error: "alamat tidak valid" }, 400, env, req); }
  if (!cands.length) return jsonRes({ ok: false, error: "alamat tidak valid" }, 400, env, req);

  // Kamera Balitower (ATCS) yang idnya sudah tidak ada di atcsindonesia.com (404): alamat .m3u8 aktual diambil dari direktori CCTV Jakarta, dipetakan 6 jam (atcsresolve.js).
  const bm = (self.pathname.match(/^\/api\/proxy\/cctv\/balitower-m\/(\d{1,8})(?:[/?#]|$)/) || [])[1] || null;
  let resolved = false, retried = false, retried5xx = false, ov = null, resolveNote = "";
  if (bm) { const c = await cachedBalitower(env, bm).catch(() => null); if (c) { try { cands = [fixLegacyHost(new URL(c))]; resolved = true; } catch (e) { /* abaikan */ } } }

  // 2) ambil dari upstream; respons JSON/HTML yang memuat alamat media diikuti (maks 3 lompatan); 1x ulang dengan Referer /cctv bila isinya bukan playlist
  for (let depth = 0; depth < 5; depth++) {
    const f = await fetchFirst(req, env, self, cands, ov);
    if (f.err && bm && !retried5xx && (f.err.upstreamStatus === 404 || f.err.upstreamStatus === 502 || f.err.upstreamStatus === 504)) {      // 404/502/504: 1x ulang cepat (jeda 700 ms), UA berganti + Referer /cctv
      retried5xx = true; await new Promise((ok) => setTimeout(ok, 700));
      ov = { name: "atcs-5xx-retry", origin: "https://atcsindonesia.com", referer: "https://atcsindonesia.com/cctv", ua: UA_ROTATE[uaSeq++ % UA_ROTATE.length] };
      continue;
    }
    if (f.err && bm && !resolved && (f.err.upstreamStatus === 404 || f.err.upstreamStatus === 502 || f.err.upstreamStatus === 504)) {      // masih gagal: resolusi ulang URL stream dari direktori Balitower/ATCS
      resolved = true;
      const r = await resolveBalitower(env, bm).catch(() => null);
      if (r && r.url) { try { cands = [fixLegacyHost(new URL(r.url))]; continue; } catch (e) { /* jatuh ke galat */ } }
      resolveNote = " (id balitower-m/" + bm + " tidak ditemukan di direktori ATCS)";
    }
    if (f.err) {
      let st = f.err.status >= 400 && f.err.status < 600 ? f.err.status : 502;
      if (st >= 520 && st <= 530) st = 502;                       // kode 52x milik Cloudflare: jangan dikirim apa adanya (bisa diganti halaman galat edge); rinciannya ada di JSON (code/upstreamStatus)
      const ex = f.err; if (resolveNote) { ex.message += resolveNote; ex.reason = (ex.reason || "") + resolveNote; }
      return jsonRes({ ok: false, error: ex.message || "gagal memproxy", code: ex.code || codeFromStatus(st), upstreamStatus: ex.upstreamStatus != null ? ex.upstreamStatus : null, reason: ex.reason || ex.message || "gagal memproxy" }, st, env, req, { "x-cctv-upstream": String(ex.upstreamStatus != null ? ex.upstreamStatus : st), "x-cctv-code": String(ex.code || "") });
    }
    const res = f.res, finalUrl = f.finalU.href, finalPath = f.finalU.pathname;
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const out = { ...corsHeaders(env, req), "x-cctv-upstream": String(res.status), "x-cctv-ref": f.usedRef };

    const looksM3u8 = /\.m3u8?$/i.test(finalPath) || /mpegurl/.test(ct);
    const isPlainMedia = MEDIA_EXT.test(finalPath) || /^(image|video|audio)\//.test(ct);

    // Media biasa (segmen, gambar, mp4): alirkan langsung tanpa membaca isinya.
    if (!looksM3u8 && isPlainMedia) {
      ["content-type", "content-length", "content-range", "accept-ranges"].forEach((k) => { const v = res.headers.get(k); if (v) out[k] = v; });
      if (!out["content-type"] && /\.ts$/i.test(finalPath)) out["content-type"] = "video/mp2t";
      out["cache-control"] = /\.(ts|m4s)$/i.test(finalPath) ? "public, max-age=30" : "no-store";
      return new Response(res.body, { status: res.status, headers: out });
    }

    // Playlist, atau tipe tak jelas (alamat tanpa ekstensi): baca dan cek apakah isinya playlist HLS, JSON, atau gambar.
    const len = Number(res.headers.get("content-length") || 0);
    if (!looksM3u8 && len > SNIFF_MAX_BYTES) {
      ["content-type", "content-length", "content-range", "accept-ranges"].forEach((k) => { const v = res.headers.get(k); if (v) out[k] = v; });
      out["cache-control"] = "no-store";
      return new Response(res.body, { status: res.status, headers: out });
    }
    const buf = await res.arrayBuffer();
    const head = new TextDecoder().decode(buf.slice(0, 16)).replace(/^\uFEFF/, "").trimStart();
    if (looksM3u8 || head.startsWith("#EXTM3U")) {
      const text = new TextDecoder().decode(buf);
      const body = text.trimStart().replace(/^\uFEFF/, "");
      if (!body.startsWith("#EXTM3U")) {
        // JSON pembungkus { url: "..." } atau HTML redirect: ambil alamat .m3u8 aslinya; selain itu ulangi 1x dengan Referer https://atcsindonesia.com/cctv
        let next = null;
        if (/^[\[{]/.test(body)) next = jsonMediaUrl(body, finalUrl).url;
        else {
          const m = body.match(/https?:\/\/[^\s"'<>\\]+?\.m3u8[^\s"'<>\\]*/i) || body.match(/(?:src|href|url|location(?:\.href)?)\s*[=:]\s*["'](\/[^"'\s]+\.m3u8[^"'\s]*)["']/i);
          if (m) { try { next = new URL(m[1] || m[0], finalUrl).href; } catch (e) { /* abaikan */ } }
        }
        if (next && next !== finalUrl) { try { cands = [fixLegacyHost(new URL(next))]; continue; } catch (e) { /* jatuh ke ulang/galat */ } }
        if (!retried) { retried = true; ov = { name: "atcs-cctv-retry", origin: "https://atcsindonesia.com", referer: "https://atcsindonesia.com/cctv" }; continue; }
        const hint = body.slice(0, 60).replace(/\s+/g, " ");
        return jsonRes({ ok: false, error: "isi bukan playlist HLS yang valid (" + hint + ")", code: "bad_stream", upstreamStatus: res.status, reason: "isi bukan playlist HLS yang valid: " + hint }, 502, env, req);
      }
      out["content-type"] = "application/vnd.apple.mpegurl";
      out["cache-control"] = "no-store";
      return new Response(rewriteM3u8(text, finalUrl, self.origin, env), { status: 200, headers: out });
    }
    if (/json/.test(ct) || /^[\[{]/.test(head)) {
      const j = jsonMediaUrl(new TextDecoder().decode(buf), finalUrl);
      if (j.url && depth < 3) { try { cands = [fixLegacyHost(new URL(j.url))]; continue; } catch (e) { /* jatuh ke pesan galat */ } }
      return jsonRes({ ok: false, error: "server kamera membalas JSON" + (j.url ? " (terlalu banyak lompatan)" : " tanpa alamat stream") + (j.msg ? ": " + j.msg.slice(0, 120) : "") + " [" + f.finalU.host + "]" }, 502, env, req, { "x-cctv-upstream": String(res.status) });
    }
    const imgType = sniffImage(buf);
    if (imgType) { out["content-type"] = imgType; out["cache-control"] = "no-store"; return new Response(buf, { status: res.status, headers: out }); }
    if (/text\/html|xml|javascript/.test(ct)) return jsonRes({ ok: false, error: "tipe respons tidak didukung proxy (" + (ct.split(";")[0] || "?") + ")" }, 415, env, req);
    if (ct) out["content-type"] = ct;
    out["cache-control"] = "no-store";
    return new Response(buf, { status: res.status, headers: out });
  }
  return jsonRes({ ok: false, error: "terlalu banyak lompatan respons", code: "bad_redirect" }, 508, env, req);
}

// Perekam di cron (cctvrec.js) memakai handler yang sama lewat proxyhook.js.
setProxyGet((env, pathQuery) => handleProxy(new Request(INTERNAL_ORIGIN + pathQuery, { headers: internalHeaders() }), env));

// ---------- /api/cctv-points (Overpass + cache 15 menit) ----------
const OVP_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];
const POINTS_TTL_S = 15 * 60;
const POINTS_STALE_S = 24 * 3600;
const GRID = 0.05;                    // kotak diratakan ke grid 0,05° supaya banyak pengguna berbagi cache yang sama
const MAX_SPAN = 0.3;
const memCache = new Map();           // cadangan bila Cache API tidak aktif (workers.dev)
const MEM_MAX = 80;

function memGet(key, maxAgeMs) { const v = memCache.get(key); return v && Date.now() - v.t < maxAgeMs ? v.body : null; }
function memSet(key, body) { memCache.set(key, { t: Date.now(), body }); while (memCache.size > MEM_MAX) memCache.delete(memCache.keys().next().value); }

async function queryOverpass(q) {
  let lastErr = "";
  for (const url of OVP_URLS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 14000);
    try {
      const r = await fetch(url, {
        method: "POST", body: "data=" + encodeURIComponent(q), signal: ctl.signal,
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "BukuKasGPS/1.0 (peta CCTV; cache Worker)" },
      });
      if (!r.ok) { lastErr = "HTTP " + r.status; continue; }
      const j = await r.json();
      if (j && Array.isArray(j.elements)) return j;
      lastErr = "respons kosong";
    } catch (e) { lastErr = e && e.name === "AbortError" ? "waktu habis" : "koneksi gagal"; }
    finally { clearTimeout(timer); }
  }
  throw new Error(lastErr || "gagal");
}

async function handlePoints(req, env, ctx) {
  if (originForbidden(env, req)) return jsonRes({ ok: false, error: "forbidden origin" }, 403, env, req);
  const u = new URL(req.url);
  const p = (u.searchParams.get("bbox") || "").split(",").map(Number);
  if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) return jsonRes({ ok: false, error: "bbox harus S,W,N,E" }, 400, env, req);
  let [s, w, n, e] = p;
  if (s >= n || w >= e || s < -90 || n > 90 || w < -180 || e > 180 || n - s > MAX_SPAN || e - w > MAX_SPAN) {
    return jsonRes({ ok: false, error: "bbox tidak valid atau terlalu luas (maks " + MAX_SPAN + "°)" }, 400, env, req);
  }
  const f = (v) => Number(v.toFixed(5));
  const S = f(Math.floor(s / GRID) * GRID), W = f(Math.floor(w / GRID) * GRID), N = f(Math.ceil(n / GRID) * GRID), E = f(Math.ceil(e / GRID) * GRID);
  const id = [S, W, N, E].join("_");
  const freshReq = new Request("https://cctv-cache.invalid/points/" + id);
  const staleReq = new Request("https://cctv-cache.invalid/points-stale/" + id);
  const jh = (extra) => ({ ...corsHeaders(env, req), "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", ...extra });

  let cache = null; try { cache = caches.default; } catch (err) { cache = null; }

  const mem = memGet("f:" + id, POINTS_TTL_S * 1000);
  if (mem) return new Response(mem, { status: 200, headers: jh({ "x-cctv-cache": "MEM" }) });
  if (cache) {
    try {
      const hit = await cache.match(freshReq);
      if (hit) { const body = await hit.text(); memSet("f:" + id, body); return new Response(body, { status: 200, headers: jh({ "x-cctv-cache": "HIT" }) }); }
    } catch (err) { /* cache rusak: ambil baru */ }
  }

  const bb = S + "," + W + "," + N + "," + E;
  const q = '[out:json][timeout:25];(node["highway"="traffic_signals"](' + bb + ');node["man_made"="surveillance"](' + bb + ');node["highway"="speed_camera"](' + bb + '););out body 3000;';
  try {
    const j = await queryOverpass(q);
    const body = JSON.stringify({ ok: true, bbox: [S, W, N, E], count: j.elements.length, cachedAt: Date.now(), elements: j.elements });
    memSet("f:" + id, body); memSet("s:" + id, body);
    if (cache) {
      const put = Promise.all([
        cache.put(freshReq, new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=" + POINTS_TTL_S } })),
        cache.put(staleReq, new Response(body, { headers: { "content-type": "application/json", "cache-control": "public, max-age=" + POINTS_STALE_S } })),
      ]).catch(() => {});
      if (ctx && ctx.waitUntil) ctx.waitUntil(put);
    }
    return new Response(body, { status: 200, headers: jh({ "x-cctv-cache": "MISS" }) });
  } catch (err) {
    // Overpass gagal: sajikan data lama (maks 24 jam) bila ada, lebih baik daripada banner error.
    let stale = memGet("s:" + id, POINTS_STALE_S * 1000);
    if (!stale && cache) { try { const hit = await cache.match(staleReq); if (hit) stale = await hit.text(); } catch (e2) { /* abaikan */ } }
    if (stale) return new Response(stale, { status: 200, headers: jh({ "x-cctv-cache": "STALE" }) });
    return jsonRes({ ok: false, error: "Overpass: " + ((err && err.message) || "gagal") }, 502, env, req);
  }
}

let tgLiveAt = 0;
// GET / dan /api/health: isi lama (d1, r2, totp, vapid, ...) + google / telegram / fcm / fcmError.
//   google = service account Firebase terbaca & kuncinya bisa diimpor (sebelumnya field ini = GOOGLE_CLIENT_ID; nilai itu kini ada di googleLogin).
//   ?live=1 = juga menukar JWT ke Google (maks 1x / 10 dtk) untuk memastikan Google menerima service account.
async function handleHealth(req, env, ctx) {
  if (req.method === "HEAD") return new Response(null, { status: 200, headers: corsHeaders(env, req) });
  const u = new URL(req.url);
  const r = await base.fetch(new Request(new URL("/api/health", req.url).toString(), { method: "GET", headers: req.headers }), env, ctx);
  let j = null; try { j = await r.clone().json(); } catch (e) { /* bukan JSON */ }
  if (r.status === 403 || !j || typeof j !== "object") return r;                       // ditolak pemeriksaan origin: teruskan apa adanya
  const live = u.searchParams.get("live") === "1";
  const sa = serviceAccount(env), d = await fcmDiagnose(env, live).catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
  const tg = telegramConfig(env);
  const out = { ...j, googleLogin: j.google, google: !!d.ok, telegram: tg.missing.length === 0, telegramWebhookSecret: !!String(env.TELEGRAM_WEBHOOK_SECRET || "").trim(),
    fcm: !!d.ok && !!sa.projectId, fcmSource: sa.source || null, fcmError: d.ok ? "" : (d.error || "service account belum valid"), fcmChecked: live ? "google" : "lokal" };
  const h = new Headers(r.headers); h.delete("content-length"); h.set("content-type", "application/json; charset=utf-8"); h.set("cache-control", "no-store");
  return hardened(new Response(JSON.stringify(out), { status: 200, headers: h }));
}

export default {
  async fetch(req, env, ctx) {
    env = withFirebaseEnv(env);          // kredensial Firebase dari FIREBASE_SERVICE_ACCOUNT_JSON / ... diturunkan ke FIREBASE_PROJECT_ID, SA_CLIENT_EMAIL, SA_PRIVATE_KEY
    const path = new URL(req.url).pathname;
    // --- Health publik (tanpa auth): GET / dan GET /api/health. Hanya boolean + alasan singkat; kunci/token TIDAK pernah ditampilkan. ---
    if ((path === "/" || path === "/api/health") && (req.method === "GET" || req.method === "HEAD")) {
      try { return await handleHealth(req, env, ctx); }
      catch (e) { return jsonRes({ ok: false, error: "health gagal: " + String((e && e.message) || e).slice(0, 80) }, 500, env, req); }
    }
    if (env.CCTV_SKIP_DEAD === "1" && path.startsWith("/api/proxy/cctv/balitower-m/")) return jsonRes({ ok: false, externalOnly: true }, 404, env, req);
    if (path.startsWith("/api/admin/")) return handleAdmin(req, env, { corsHeaders });
    if (path === "/api/app-flags") { const on = await cctvEnabled(env); return jsonRes({ canAccessCctv: on, cctvPublicEnabled: on, gpsVisible: await gpsPublicEnabled(env) }, 200, env, req); }
    // CCTV dimatikan: jawab kosong 200 tanpa pesan apa pun
    if (req.method === "GET" && /^\/api\/(cctv(?!-points)|djka|proxy-cctv|proxy\/cctv)/.test(path) && !(await canCctv(env, req))) return jsonRes({ ok: false }, 403, env, req);
    if (path === "/api/djka/hls" || path === "/api/djka/snapshot") return handleDjka(req, env, ctx, { jsonRes, appCheck });    // CCTV Stasiun DJKA: relay cookie WAF + Referer
    const isProxy = path === "/api/proxy-cctv" || path === "/api/proxy/cctv" || path.startsWith("/api/proxy/cctv/");
    if (isProxy || path === "/api/cctv-points") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(env, req) });
      if (req.method !== "GET") return jsonRes({ ok: false, error: "method tidak didukung" }, 405, env, req);
      try { return isProxy ? await handleProxy(req, env) : await handlePoints(req, env, ctx); }
      catch (e) { return jsonRes({ ok: false, error: "gagal: " + ((e && e.message) || e) }, 502, env, req); }
    }
    const isCorridor = path === "/traffic/corridor-check" || path === "/api/traffic/corridor-check";
    const isTile = path.startsWith("/api/traffic-tile/"), isTStatus = path === "/api/traffic-status";
    if (isTile || isTStatus || isCorridor) {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(env, req) });
      if (req.method !== "GET") return jsonRes({ ok: false, error: "method tidak didukung" }, 405, env, req);
      try { return await (isTile ? handleTrafficTile : isCorridor ? handleCorridorCheck : handleTrafficStatus)(req, env, ctx, { corsHeaders, jsonRes, sourceForbidden, appCheck }); }
      catch (e) { return jsonRes({ ok: false, error: "gagal: " + ((e && e.message) || e) }, 502, env, req); }
    }
    // --- Diagnostik Telegram: GET /api/health/telegram[?live=1] -> hanya boolean/jumlah (token & chat id TIDAK pernah ditampilkan) ---
    if (path === "/api/health/telegram") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(env, req) });
      if (req.method !== "GET") return jsonRes({ ok: false, error: "method tidak didukung" }, 405, env, req);
      const live = new URL(req.url).searchParams.get("live") === "1" && Date.now() - tgLiveAt > 10000;
      if (live) tgLiveAt = Date.now();
      try { const h = await telegramHealth(env, { live }); return jsonRes(h, h.tokenSet && h.chatIdCount ? 200 : 503, env, req); }
      catch (e) { return jsonRes({ ok: false, error: "gagal: " + ((e && e.message) || e) }, 500, env, req); }
    }
    // --- Bot Telegram 2 arah (/posisi /aki /cctv /status + tombol Konfirmasi Aman); server-ke-server, diamankan secret webhook + allowlist chat id ---
    if (path === "/api/telegram/setup-webhook") return handleTelegramSetup(req, env, ctx);
    if (path === "/api/telegram/webhook") return handleTelegramWebhook(req, env, ctx);
    // --- Upgrade pelacakan keluarga (Firebase ID token + anggota keluarga; lihat security.js) ---
    if (path === "/api/notify-transaction") return handleNotifyTransaction(req, env, ctx);   // Bagian A: FCM transaksi baru ke anggota lain
    if (path === "/api/parse-receipt") return handleParseReceipt(req, env, ctx);              // Modul 4: scan struk / QRIS myBCA
    if (path === "/api/briefing") return handleBriefing(req, env, ctx);                       // Modul 3: banner briefing pagi
    if (path === "/api/vehicle/maintenance") return handleMaintenance(req, env, ctx);         // Modul 1: status & reset servis/BBM
    if (path === "/api/bukukas/presets") return handlePresets(req, env, ctx);                  // Modul 2: preset transaksi 1-tap (CRUD)
    if (path === "/api/bukukas/presets/use") return handlePresetUse(req, env, ctx);           // Modul 2: catat pemakaian preset
    if (path === "/api/snap-roads") return handleSnapRoads(req, env, ctx);
    if (path === "/api/places/sync") return handlePlacesSync(req, env, ctx);
    if (path === "/api/geofence/status") return handleGeofenceStatus(req, env, ctx);               // v4.2.5: lingkaran aktif di D1 + status inside/outside
    if (path === "/api/notify") return handleNotify(req, env, ctx);
    if (path === "/api/ping") return handlePing(req, env, ctx);
    if (path === "/api/family/location") return handleFamilyLocation(req, env, ctx);
    if (path === "/api/family/locations") return handleFamilyLocations(req, env, ctx);
    if (path === "/api/family/ping-location") return handlePingLocation(req, env, ctx);
    if (path === "/api/family/state" || path === "/api/family/status") return handleFamilyState(req, env, ctx);
    if (path === "/api/family/sos" || path === "/api/sos") return handleFamilySos(req, env, ctx);                    // v4.2.6: alias /api/sos
    if (path === "/api/sos/ack") return handleFamilySosAck(req, env, ctx);
    if (path === "/api/sos/cancel" || path === "/api/family/sos/cancel") return handleFamilySosCancel(req, env, ctx);
    if (path === "/api/push/register-fcm") return handleRegisterFcm(req, env, ctx);
    if (path === "/api/family/sos/ack") return handleFamilySosAck(req, env, ctx);
    // --- GPS tracker GS10G (portal IOPGPS): rute baru + UI lama dilayani dari data GS10G bila IOPGPS_PRIMARY != "0" ---
    if (path.startsWith("/api/gps-access/")) return handleGpsAccess(req, env, corsHeaders(env, req));
    if (path === "/pos" || path === "/alarms" || path === "/api/sync" || path.startsWith("/api/device/")) { const g = await gpsGate(env, req, corsHeaders(env, req)); if (g) return g; }
    if (path.startsWith("/api/device/") || path.startsWith("/api/auth/biometric/") || path.startsWith("/api/admin/iopgps-")) { const ir = await handleIop(req, env, ctx); if (ir) return ir; }
    // Tracker lama (CantrackPortal) DIMATIKAN: /pos, /api/sync, /alarms selalu dilayani dari GS10G. Nyalakan lagi hanya dengan var LEGACY_TRACKER = "1".
    if (req.method === "GET" && (path === "/pos" || path === "/api/sync" || path === "/alarms") && env.LEGACY_TRACKER !== "1") return handleCompat(req, env, ctx, path);
    const res = await base.fetch(req, env, ctx);
    if (path === "/pos" || path === "/api/sync") return hardened(await decoratePos(env, res, path));
    return hardened(res);
  },
  async scheduled(event, env, ctx) {
    env = withFirebaseEnv(env);
    const run = env.LEGACY_TRACKER === "1" ? base.scheduled(event, env, ctx) : null;   // cron tracker lama (login CantrackPortal + simpan posisinya) dimatikan
    if (ctx && ctx.waitUntil) {
      ctx.waitUntil((async () => { if (await pollingThrottled(env)) return; await iopTick(env); })().catch((e) => console.error("iopTick", e && (e.error || e.message))));
      ctx.waitUntil((async () => { if (await pollingThrottled(env)) return; const st = await refreshState(env, false).catch(() => null); await smartTick(env, st); })().catch((e) => console.error("smartTick", e && e.message)));
      ctx.waitUntil(trackerTick(env).catch((e) => console.error("trackerTick", e && e.message)));
      ctx.waitUntil(familyTick(env).catch((e) => console.error("familyTick", e && e.message)));
      if (new Date().getUTCMinutes() % 30 === 0) ctx.waitUntil(pruneOld(env));
    }
    return run;
  },
};
