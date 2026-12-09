import test from "node:test"; import assert from "node:assert/strict"; import { resolve } from "node:path";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs";
const JSON_PATH = resolve(ROOT, "gps-worker/djka-stations.json");
const M = await loadSet({ "index.mjs": STUB_INDEX,
  "djka.mjs": ["gps-worker/djka.js", [['import DJKA from "./djka-stations.json";', `import { readFileSync } from "node:fs"; const DJKA = JSON.parse(readFileSync(${JSON.stringify(JSON_PATH)}, "utf8"));`], ['"./index.js"', '"./index.mjs"']]] }, "djka.mjs");
const { handleDjka, rewritePlaylist, DJKA_STATIONS } = M;
const H = { appCheck: () => null, jsonRes: (o, st, env, req, extra) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json", ...(extra || {}) } }) };
const ID = "Manggarai-102", ORIGIN = "https://worker.test";
const mkReq = (path) => new Request(ORIGIN + path, { headers: { origin: "https://app.test" } });

test("katalog: 7 stasiun, 20 kamera, semua stream di host DJKA", () => {
  assert.equal(DJKA_STATIONS.length, 7); assert.equal(DJKA_STATIONS.reduce((n, s) => n + s.cameras.length, 0), 20);
  for (const s of DJKA_STATIONS) for (const c of s.cameras) assert.ok(c.hls_url.startsWith("https://cctv-stasiun.kemenhub.go.id/"));
});
test("rewritePlaylist: segmen relatif/absolut dan URI= ditulis ulang lewat Worker; host asing dibiarkan", () => {
  const base = "https://cctv-stasiun.kemenhub.go.id/api/stream.m3u8?src=" + ID;
  const out = rewritePlaylist(`#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin?k=1"\n#EXTINF:2.0,\nseg1.ts?x=1\nhttps://cctv-stasiun.kemenhub.go.id/api/seg2.ts\nhttps://evil.example/seg3.ts\n`, base, ORIGIN, ID);
  assert.match(out, /\/api\/djka\/hls\?src=Manggarai-102&u=%2Fapi%2Fseg1\.ts%3Fx%3D1/); assert.match(out, /URI="https:\/\/worker\.test\/api\/djka\/hls\?src=Manggarai-102&u=%2Fapi%2Fkey\.bin%3Fk%3D1"/);
  assert.match(out, /u=%2Fapi%2Fseg2\.ts/); assert.match(out, /^https:\/\/evil\.example\/seg3\.ts$/m);
});
test("HLS: ambil cookie sesi dari stream.html, kirim Cookie+Referer, cookie dipakai ulang (tidak ambil lagi), CORS *", async () => {
  const calls = []; globalThis.fetch = async (url, init) => { url = String(url); calls.push({ url, h: init.headers });
    if (url.includes("/stream.html")) return new Response("<html>", { status: 200, headers: [["set-cookie", "TS01481f97abc=tok123; Path=/; HttpOnly"], ["content-type", "text/html"]] });
    return new Response("#EXTM3U\n#EXTINF:2,\nseg9.ts\n", { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } }); };
  const r1 = await handleDjka(mkReq("/api/djka/hls?src=" + ID), {}, null, H), t1 = await r1.text();
  assert.equal(r1.status, 200); assert.equal(r1.headers.get("access-control-allow-origin"), "*"); assert.match(t1, /u=%2Fapi%2Fseg9\.ts/);
  const m3 = calls.find((c) => c.url.includes("stream.m3u8")); assert.equal(m3.h.cookie, "TS01481f97abc=tok123"); assert.equal(m3.h.referer, "https://cctv-stasiun.kemenhub.go.id/stream.html?src=" + ID);
  await handleDjka(mkReq("/api/djka/hls?src=" + ID + "&u=%2Fapi%2Fseg9.ts"), {}, null, H);
  assert.equal(calls.filter((c) => c.url.includes("/stream.html")).length, 1);
});
test("ditolak WAF (403): cookie diperbarui sekali lalu diulang; snapshot diteruskan sebagai gambar", async () => {
  let n = 0, sess = 0; globalThis.fetch = async (url) => { url = String(url);
    if (url.includes("/stream.html")) { sess++; return new Response("x", { headers: [["set-cookie", "TS01481f97abc=new" + sess + "; Path=/"]] }); }
    if (++n === 1) return new Response("blocked", { status: 403 });
    return new Response(new Uint8Array([0xff, 0xd8, 1, 2]), { status: 200, headers: { "content-type": "image/jpeg" } }); };
  M.__reset?.();
  const r = await handleDjka(mkReq("/api/djka/snapshot?src=Tanah-Abang-102"), {}, null, H);
  assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/jpeg"); assert.ok(sess >= 1);
});
test("keamanan: id tak dikenal = 404; u bukan path (//host, http://) = 400; method POST = 405", async () => {
  globalThis.fetch = async () => { throw new Error("tidak boleh fetch"); };
  assert.equal((await handleDjka(mkReq("/api/djka/hls?src=../../etc"), {}, null, H)).status, 404);
  assert.equal((await handleDjka(mkReq("/api/djka/hls?src=" + ID + "&u=%2F%2Fevil.com%2Fx"), {}, null, H)).status, 400);
  assert.equal((await handleDjka(mkReq("/api/djka/hls?src=" + ID + "&u=http%3A%2F%2Fevil.com"), {}, null, H)).status, 400);
  assert.equal((await handleDjka(new Request(ORIGIN + "/api/djka/hls?src=" + ID, { method: "POST" }), {}, null, H)).status, 405);
});
