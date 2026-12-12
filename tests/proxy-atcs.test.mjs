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
// perekam sungguhan (cctvrec.js) di instance proxyhook yang sama dengan entry.js; modul lain ditiru
mods["parse.mjs"] = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:new URL(l,base).toString()}))}}`;
mods["streams2.mjs"] = `export default { i: ["bt1", "bt502"], u: ["/api/proxy/cctv/balitower-m/263", "/api/proxy/cctv/balitower-m/777"] };`;
mods["djkastub.mjs"] = `export async function djkaSegments(){return{segments:[],reason:"x"}} export async function djkaSnapshotBurst(){return[]} export function isDjkaId(){return false}`;
mods["tgstub.mjs"] = `export async function sendClipVideo(){return{ok:true}} export async function sendPhotoBurst(){return{ok:true}}`;
mods["geostub.mjs"] = `export function telegramConfig(){return{missing:[],token:"t",ids:["1"]}}`;
mods["cctvrec.mjs"] = ["gps-worker/cctvrec.js", [['import GEO_STREAMS from "./cctv-streams.json";', 'import GEO_STREAMS from "./streams2.mjs";'], ['"./proxyhook.js"', '"./proxyhook.mjs"'], ['"./cctv.js"', '"./parse.mjs"'], ['"./djka.js"', '"./djkastub.mjs"'], ['"./tg-video.js"', '"./tgstub.mjs"'], ['"./geo.js"', '"./geostub.mjs"']]];
mods["harness.mjs"] = `import entry from "./entry.mjs"; export { entry }; export * from "./proxyhook.mjs"; export * from "./cctvrec.mjs";`;
const H = await loadSet(mods, "harness.mjs"), E = { default: H.entry }, env = { ALLOW_ORIGIN: "https://app.test" };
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

test("perekam internal menembus appCheck: proxyGet membawa kunci internal + Origin/Referer aplikasi; permintaan luar tanpa Origin tetap 403, kunci palsu ditolak", async () => {
  globalThis.fetch = async () => new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  const ext = await E.default.fetch(new Request("https://w.test/api/proxy/cctv/balitower-m/263"), env, { waitUntil() {} }), ej = await ext.json();
  assert.equal(ext.status, 403); assert.match(ej.error, /Origin\/Referer kosong/);
  const fake = await E.default.fetch(new Request("https://w.test/api/proxy/cctv/balitower-m/263", { headers: { "x-internal-worker-key": "tebakan" } }), env, { waitUntil() {} }); assert.equal(fake.status, 403);
  const hdr = H.internalHeaders(); assert.equal(hdr.origin, "https://id.bukukas.app"); assert.equal(hdr.referer, "https://id.bukukas.app/"); assert.ok(hdr["x-internal-worker-key"].length > 30);
  const ok = await H.proxyGet({ ...env, ALLOW_ORIGIN: "https://app.test" }, "/api/proxy/cctv/balitower-m/263"); assert.equal(ok.status, 200); assert.match(await ok.text(), /^#EXTM3U/);
  const noOrigins = await H.proxyGet({}, "/api/proxy/cctv/balitower-m/263"); assert.notEqual(noOrigins.status, 403);        // bahkan tanpa ALLOW_ORIGIN, jalur internal tidak diblokir appCheck
});
test("perekam cron (recStep) mengambil 4 segmen lewat proxy internal TANPA HTTP 403 (Origin/Referer kosong) dan menyimpannya ke R2", async () => {
  const store = new Map(), AUDIO = { put: async (k, v) => { store.set(k, new Uint8Array(v)); } };
  globalThis.fetch = async (url) => { url = String(url);
    if (/balitower-m\/263$/.test(url)) return new Response("#EXTM3U\n" + [1, 2, 3, 4, 5, 6].map((i) => "#EXTINF:2,\nseg" + i + ".ts").join("\n") + "\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    if (/seg\d\.ts/.test(url)) return new Response(new Uint8Array([+url.match(/seg(\d)/)[1], 1, 2, 3]), { headers: { "content-type": "video/mp2t" } });
    return new Response("?", { status: 404 }); };
  const rec = H.newRec("u:ayah", "bt1", 1); const r = await H.recStep({ ...env, AUDIO }, { id: "bt1" }, rec, { first: true });
  assert.equal(r.reason, null); assert.equal(rec.kind, "ts"); assert.equal(rec.n, 4); assert.equal(store.size, 4); assert.ok(![...store.keys()].some((k) => !k.endsWith(".ts")));
  assert.equal(rec.lastReason, undefined);
});
test("balitower-m 502/504: 1x ulang jeda 800 ms dengan UA berganti + Referer /cctv; sukses di percobaan kedua tanpa menampilkan galat", async () => {
  log = []; let n = 0, t0 = 0; globalThis.fetch = async (url, init) => { rec(url, init); url = String(url);
    if (url.endsWith("/balitower-m/778")) { n++; if (n === 1) { t0 = Date.now(); return new Response("bad gateway", { status: 502 }); } return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } }); }
    return new Response("?", { status: 404 }); };
  const r = await call("/api/proxy/cctv/balitower-m/778"); assert.equal(r.status, 200); assert.match(await r.text(), /^#EXTM3U/);
  const ups = log.filter((l) => l.url.endsWith("/balitower-m/778")); assert.equal(ups.length, 2); assert.ok(Date.now() - t0 >= 700);
  assert.notEqual(ups[0].h.get("user-agent"), ups[1].h.get("user-agent")); assert.equal(ups[1].h.get("referer"), "https://atcsindonesia.com/cctv");
});
test("balitower-m tetap 502 setelah ulang -> resolusi ulang dari direktori /api/cctv/jakarta/balitower-m sebelum galat dikembalikan (code origin_error + upstreamStatus 502)", async () => {
  log = []; globalThis.fetch = async (url, init) => { rec(url, init); url = String(url);
    if (url.includes("/api/cctv/jakarta/balitower-m")) return Response.json({ data: [{ id: 779, url: "https://cctv.balitower.co.id/Rawa-Sari-001/index.m3u8" }] });
    if (url === "https://cctv.balitower.co.id/Rawa-Sari-001/index.m3u8") return new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    return new Response("bad gateway", { status: 502 }); };
  const ok = await call("/api/proxy/cctv/balitower-m/779"); assert.equal(ok.status, 200); assert.ok(log.some((l) => l.url.includes("/api/cctv/jakarta/balitower-m")));
  globalThis.fetch = async () => new Response("bad gateway", { status: 502 });
  const bad = await call("/api/proxy/cctv/balitower-m/780"), j = await bad.json(); assert.equal(bad.status, 502); assert.equal(j.code, "origin_error"); assert.equal(j.upstreamStatus, 502);
});
