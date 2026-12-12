// Resolusi kamera Balitower (ATCS) yang dibalas 404 oleh atcsindonesia.com/api/proxy/cctv/balitower-m/<id>:
// id lama sering sudah diganti di direktori. Ambil direktori CCTV Jakarta, cari kamera dengan id itu, ambil alamat .m3u8 aktualnya,
// simpan pemetaan 6 jam (Cache API; cadangan memori) lalu pemanggil melanjutkan streaming tanpa layar "HTTP 404".
// Skema JSON direktori tidak dijamin: pencarian toleran (array / { data: [...] } / objek bersarang), cocok lewat id/cctv_id/camera_id/code.
export const ATCS_BASE = "https://atcsindonesia.com";
export const RESOLVE_TTL_MS = 6 * 3600 * 1000, RESOLVE_NEG_TTL_MS = 10 * 60 * 1000;
const UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const ID_KEYS = ["id", "cctv_id", "cctvId", "camera_id", "cameraId", "ID", "code", "uid"];
const mem = new Map();
const key = (id) => `https://cctv.internal/resolve/balitower-m/${id}`;

async function cacheGet(id) {
  const m = mem.get(String(id)); if (m && m.exp > Date.now()) return m.v; if (m) mem.delete(String(id));
  try { if (typeof caches !== "undefined" && caches.default) { const r = await caches.default.match(key(id)); if (r) { const v = await r.json(); mem.set(String(id), { v, exp: Date.now() + 60000 }); return v; } } } catch (e) { /* tanpa cache */ }
  return null;
}
async function cachePut(id, v, ttlMs) {
  mem.set(String(id), { v, exp: Date.now() + Math.min(ttlMs, 30 * 60000) }); while (mem.size > 300) mem.delete(mem.keys().next().value);
  try { if (typeof caches !== "undefined" && caches.default) await caches.default.put(key(id), new Response(JSON.stringify(v), { headers: { "content-type": "application/json", "cache-control": "max-age=" + Math.round(ttlMs / 1000) } })); } catch (e) { /* abaikan */ }
}
const M3U8_RE = /\.m3u8(\?|$)/i;
/** Cari string .m3u8 pertama di dalam objek/array (dalam batas kedalaman). */
export function deepM3u8(v, base, depth) {
  depth = depth || 0; if (depth > 6 || v == null) return null;
  if (typeof v === "string") { const s = v.trim(); if (M3U8_RE.test(s) && (/^https?:\/\//i.test(s) || s.charAt(0) === "/")) { try { return new URL(s, base || ATCS_BASE).href; } catch (e) { return null; } } return null; }
  if (Array.isArray(v)) { for (const x of v) { const r = deepM3u8(x, base, depth + 1); if (r) return r; } return null; }
  if (typeof v === "object") { for (const k of Object.keys(v)) { const r = deepM3u8(v[k], base, depth + 1); if (r) return r; } }
  return null;
}
/** Murni: benar bila JSON memuat id kamera LAIN (berarti ini daftar direktori, bukan satu entri). */
export function hasOtherIds(json, id) {
  const want = String(id); let nodes = 0, other = false;
  (function walk(v, d) { if (other || nodes++ > 20000 || d > 6 || v == null || typeof v !== "object") return; if (Array.isArray(v)) return v.forEach((x) => walk(x, d + 1)); for (const k of Object.keys(v)) { if (ID_KEYS.includes(k) && v[k] != null && typeof v[k] !== "object" && String(v[k]) !== want) { other = true; return; } walk(v[k], d + 1); } })(json, 0);
  return other;
}
/** Murni: cari entri direktori ber-id sama, kembalikan alamat .m3u8-nya (atau null). */
export function findStreamInDirectory(json, id, base) {
  const want = String(id); let nodes = 0;
  const walk = (v, depth) => {
    if (nodes++ > 20000 || depth > 6 || v == null || typeof v !== "object") return null;
    if (Array.isArray(v)) { for (const x of v) { const r = walk(x, depth + 1); if (r) return r; } return null; }
    if (ID_KEYS.some((k) => v[k] != null && String(v[k]) === want)) { const r = deepM3u8(v, base); if (r) return r; }
    for (const k of Object.keys(v)) { const r = walk(v[k], depth + 1); if (r) return r; }
    return null;
  };
  return walk(json, 0);
}
export async function cachedBalitower(env, id) { const v = await cacheGet(id); return v && v.url ? v.url : null; }
/** Resolusi langsung (tanpa membaca cache pemetaan positif; negatif dihormati). Mengembalikan { url, source } atau null. deps.fetchFn untuk tes. */
export async function resolveBalitower(env, id, deps) {
  const doFetch = (deps && deps.fetchFn) || fetch;
  const hit = await cacheGet(id); if (hit) return hit.url ? { url: hit.url, source: "cache" } : null;
  const urls = String((env && env.ATCS_DIRECTORY_URLS) || "").split(",").map((x) => x.trim()).filter(Boolean);
  const list = urls.length ? urls.map((u) => u.replace("{id}", id)) : [`${ATCS_BASE}/api/cctv/jakarta/balitower-m`, `${ATCS_BASE}/api/cctv/jakarta/balitower-m/${id}`, `${ATCS_BASE}/api/cctv/balitower-m/${id}`];
  for (const u of list) {
    try {
      const r = await doFetch(u, { headers: { "user-agent": UA, accept: "application/json,*/*;q=0.8", referer: ATCS_BASE + "/cctv", origin: ATCS_BASE }, redirect: "follow", signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const j = await r.json().catch(() => null); if (!j) continue;
      const single = /\/balitower-m\/[^/?#]+$/i.test(u.split("?")[0]) && !hasOtherIds(j, id);              // endpoint per-id: hanya dipercaya bila JSON tidak memuat kamera lain
      const url = single ? deepM3u8(j, u) : findStreamInDirectory(j, id, u);
      if (url) { await cachePut(id, { url }, RESOLVE_TTL_MS); return { url, source: u }; }
    } catch (e) { /* endpoint berikutnya */ }
  }
  await cachePut(id, { url: null }, RESOLVE_NEG_TTL_MS);
  return null;
}
export function _resetForTest() { mem.clear(); }
