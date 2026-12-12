import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import { resolve } from "node:path";
import { loadSet } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs";
// entry.js asli; semua modul lain ditiru otomatis (nama diambil dari baris import), kecuali proxyhook / proxyfetch / atcsresolve yang asli.
const OVERRIDE = { withFirebaseEnv: "export const withFirebaseEnv = (env) => env;", pollingThrottled: "export const pollingThrottled = async () => false;" };
const REAL = new Set(["proxyhook.js", "proxyfetch.js", "atcsresolve.js"]), src = readFileSync(resolve(ROOT, "gps-worker/entry.js"), "utf8"), mods = {}, rep = [];
for (const m of src.matchAll(/^import\s+(.+?)\s+from\s+"\.\/([\w-]+\.js)";$/gm)) {
  const [, spec, file] = m, name = file.replace(/\.js$/, ".mjs"); rep.push([`"./${file}"`, `"./${name}"`]);
  if (REAL.has(file)) { mods[name] = ["gps-worker/" + file, []]; continue; }
  const names = []; let def = false; const dm = spec.match(/^(\w+)\s*(?:,|$)/); if (dm) def = true;
  const nm = spec.match(/\{([^}]*)\}/); if (nm) nm[1].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean).forEach((n) => names.push(n));
  mods[name] = (mods[name] || "") + (def ? "export default {};\n" : "") + names.map((n) => OVERRIDE[n] || `export const ${n} = async () => ({});`).join("\n");
}
mods["proxyhook.mjs"] = ["gps-worker/proxyhook.js", []];
mods["proxyfetch.mjs"] = ["gps-worker/proxyfetch.js", []]; mods["atcsresolve.mjs"] = ["gps-worker/atcsresolve.js", []];
mods["entry.mjs"] = ["gps-worker/entry.js", rep];
const E = await loadSet(mods, "entry.mjs"), env = { ALLOW_ORIGIN: "https://app.test" };
const call = (path) => E.default.fetch(new Request("https://w.test" + path, { headers: { origin: "https://app.test" } }), env, { waitUntil() {} });
const M3U8 = "#EXTM3U\n#EXTINF:2,\nseg1.ts\n#EXTINF:2,\nseg2.ts\n";
let log = [];
const rec = (url, init) => log.push({ url: String(url), h: new Headers(init && init.headers) });

test("balitower-m 404 di atcsindonesia.com -> resolusi direktori Jakarta -> m3u8 aktual diputar; pemetaan di-cache (tidak 404 lagi)", async () => {
  log = []; globalThis.fetch = async (url, init) => { rec(url, init); url = String(url);
    if (url === "https://atcsindonesia.com/api/proxy/cctv/balitower-m/2547") return new Response("nf", { status: 404 });
    if (url === "https://atcsindonesia.com/api/cctv/jakarta/balitower-m") return Response.json({ data: [{ id: 111, stream: "https://cctv.balitower.co.id/x/index.m3u8" }, { id: 2547, name: "JPO Kenari 002", stream_url: "https://cctv.balitower.co.id/Kenari-002/index.m3u8" }] });
    if (url === "https://cctv.balitower.co.id/Kenari-002/index.m3u8") return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    return new Response("?", { status: 404 }); };
  const r = await call("/api/proxy/cctv/balitower-m/2547"), t = await r.text();
  assert.equal(r.status, 200); assert.match(t, /^#EXTM3U/); assert.match(t, /\/api\/proxy\/cctv\?url=https%3A%2F%2Fcctv\.balitower\.co\.id%2FKenari-002%2Fseg1\.ts/);
  const n404 = log.filter((l) => l.url.endsWith("/balitower-m/2547")).length; assert.ok(n404 >= 1);
  log = []; const r2 = await call("/api/proxy/cctv/balitower-m/2547"); assert.equal(r2.status, 200); assert.equal(log.filter((l) => l.url.endsWith("/api/proxy/cctv/balitower-m/2547")).length, 0);         // dari cache 6 jam
  assert.equal(log.filter((l) => l.url.includes("/api/cctv/jakarta/balitower-m")).length, 0);
});
test("balitower-m 404 dan id tidak ada di direktori -> galat terstruktur (bukan layar HTTP 404 kosong): code not_found + keterangan direktori", async () => {
  globalThis.fetch = async (url) => String(url).includes("/api/cctv/jakarta") ? Response.json({ data: [{ id: 5, stream: "https://x.balitower.co.id/a.m3u8" }] }) : new Response("nf", { status: 404 });
  const r = await call("/api/proxy/cctv/balitower-m/999001"), j = await r.json();
  assert.equal(r.status, 404); assert.equal(j.code, "not_found"); assert.equal(j.upstreamStatus, 404); assert.match(j.reason, /tidak ditemukan di direktori ATCS/);
});
test("semua permintaan ke atcsindonesia.com membawa Referer https://atcsindonesia.com/cctv, Origin atcsindonesia.com dan UA Chrome Android; domain .info tidak pernah dipanggil", async () => {
  log = []; globalThis.fetch = async (url, init) => { rec(url, init); return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } }); };
  const r = await call("/api/proxy/cctv/balitower-m/263"); assert.equal(r.status, 200);
  const h = log[0].h; assert.equal(h.get("referer"), "https://atcsindonesia.com/cctv"); assert.equal(h.get("origin"), "https://atcsindonesia.com"); assert.match(h.get("user-agent"), /Android.*Chrome/);
  log = []; await call("/api/proxy/cctv?url=" + encodeURIComponent("https://atcsindonesia.info/api/proxy/cctv/balitower-m/263"));
  assert.ok(log.length >= 1); assert.ok(log.every((l) => !/atcsindonesia\.info/.test(l.url))); assert.match(log[0].url, /^https:\/\/atcsindonesia\.com\//);
});
test("Depok: JSON pembungkus { url } -> alamat .m3u8 asli diambil dan segmen ditulis ulang lewat proxy", async () => {
  globalThis.fetch = async (url) => { url = String(url);
    if (url.endsWith("/api/proxy/cctv/depok/1010903.m3u8")) return new Response(JSON.stringify({ url: "https://atcsindonesia.com/live/depok/1010903/index.m3u8" }), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/live/depok/1010903/index.m3u8")) return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    return new Response("?", { status: 404 }); };
  const r = await call("/api/proxy/cctv/depok/1010903.m3u8"), t = await r.text();
  assert.equal(r.status, 200); assert.match(t, /^#EXTM3U/); assert.match(t, /\/api\/proxy\/cctv\?url=https%3A%2F%2Fatcsindonesia\.com%2Flive%2Fdepok%2F1010903%2Fseg2\.ts/);
});
test("Depok: HTML redirect berisi .m3u8 diikuti; isi lain tanpa #EXTM3U -> ulang 1x lalu galat bad_stream dengan cuplikan isi", async () => {
  globalThis.fetch = async (url) => { url = String(url);
    if (url.endsWith("/depok/1010903.m3u8")) return new Response('<html><meta http-equiv="refresh" content="0;url=https://atcsindonesia.com/live/d/index.m3u8"></html>', { headers: { "content-type": "text/html" } });
    if (url.endsWith("/live/d/index.m3u8")) return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    return new Response("?", { status: 404 }); };
  assert.equal((await call("/api/proxy/cctv/depok/1010903.m3u8")).status, 200);
  let n = 0; log = []; globalThis.fetch = async (url, init) => { rec(url, init); n++; return new Response("<html>login required</html>", { headers: { "content-type": "application/vnd.apple.mpegurl" } }); };
  const r = await call("/api/proxy/cctv/depok/77.m3u8"), j = await r.json();
  assert.equal(r.status, 502); assert.equal(j.code, "bad_stream"); assert.match(j.reason, /isi bukan playlist HLS yang valid: <html>login required/); assert.equal(n, 2);       // percobaan awal + 1x ulang
  assert.equal(log[1].h.get("referer"), "https://atcsindonesia.com/cctv");
});
