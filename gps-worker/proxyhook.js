// Penghubung ke handler proxy CCTV (entry.js) untuk perekam di cron: entry.js memasang fungsinya saat modul dimuat, cctvrec.js memanggilnya.
// Dengan begitu perekam memakai jalur yang SAMA dengan pemutar (daftar host, fallback http:// untuk SSL bermasalah, header Referer, penulisan ulang manifest,
// penemuan alamat media dari JSON ATCS) tanpa impor melingkar dan tanpa fetch ke Worker sendiri (dilarang Cloudflare: error 1042).
let fn = null;
export const INTERNAL_ORIGIN = "https://cctv.internal";
// Panggilan internal (perekam cron -> handler proxy) membawa kunci acak per-isolate: tidak pernah dikirim lewat jaringan dan tidak bisa ditebak dari luar,
// sehingga pemeriksaan Origin/Referer (appCheck) boleh dilewati hanya untuk panggilan ini. Origin/Referer aplikasi tetap disertakan.
const rnd = () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : String(Math.random()).slice(2) + String(Date.now()));
export const INTERNAL_KEY = rnd() + rnd();
export const APP_ORIGIN = "https://id.bukukas.app";
export const isInternal = (req) => !!req && req.headers.get("x-internal-worker-key") === INTERNAL_KEY;
export const internalHeaders = () => ({ accept: "*/*", origin: APP_ORIGIN, referer: APP_ORIGIN + "/", "x-internal-worker-key": INTERNAL_KEY });
export function setProxyGet(f) { fn = f; }
/** pathQuery mis. "/api/proxy/cctv/balitower-m/10" atau "/api/proxy/cctv?url=...". Mengembalikan Response, atau null bila proxy belum terpasang. */
export function proxyGet(env, pathQuery) { return fn ? fn(env, pathQuery) : null; }
/** URL absolut hasil tulis-ulang manifest (https://cctv.internal/api/proxy/cctv?url=...) -> pathQuery; selain itu null. */
export function internalPath(u) { try { const x = new URL(u); return x.origin === INTERNAL_ORIGIN ? x.pathname + x.search : null; } catch (e) { return null; } }
