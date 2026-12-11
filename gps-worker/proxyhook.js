// Penghubung ke handler proxy CCTV (entry.js) untuk perekam di cron: entry.js memasang fungsinya saat modul dimuat, cctvrec.js memanggilnya.
// Dengan begitu perekam memakai jalur yang SAMA dengan pemutar (daftar host, fallback http:// untuk SSL bermasalah, header Referer, penulisan ulang manifest,
// penemuan alamat media dari JSON ATCS) tanpa impor melingkar dan tanpa fetch ke Worker sendiri (dilarang Cloudflare: error 1042).
let fn = null;
export const INTERNAL_ORIGIN = "https://cctv.internal";
export function setProxyGet(f) { fn = f; }
/** pathQuery mis. "/api/proxy/cctv/balitower-m/10" atau "/api/proxy/cctv?url=...". Mengembalikan Response, atau null bila proxy belum terpasang. */
export function proxyGet(env, pathQuery) { return fn ? fn(env, pathQuery) : null; }
/** URL absolut hasil tulis-ulang manifest (https://cctv.internal/api/proxy/cctv?url=...) -> pathQuery; selain itu null. */
export function internalPath(u) { try { const x = new URL(u); return x.origin === INTERNAL_ORIGIN ? x.pathname + x.search : null; } catch (e) { return null; } }
