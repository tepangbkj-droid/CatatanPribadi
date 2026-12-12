import test from "node:test"; import assert from "node:assert/strict"; import { resolve } from "node:path";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs";
const JSON_PATH = resolve(ROOT, "gps-worker/djka-stations.json");
const STUB_CCTV = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};const abs=r=>{try{return new URL(r,base).toString()}catch(e){return null}};
if(L.some(l=>l.startsWith("#EXT-X-STREAM-INF"))){const v=[];for(let i=0;i<L.length;i++){if(!L[i].startsWith("#EXT-X-STREAM-INF"))continue;const n=L.slice(i+1).find(l=>!l.startsWith("#"));if(n)v.push({bw:0,url:abs(n)})}return{kind:"master",variants:v}}
return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:abs(l)}))}}`;
const M = await loadSet({ "index.mjs": STUB_INDEX, "cctv.mjs": STUB_CCTV,
  "djka.mjs": ["gps-worker/djka.js", [['import DJKA from "./djka-stations.json";', `import { readFileSync } from "node:fs"; const DJKA = JSON.parse(readFileSync(${JSON.stringify(JSON_PATH)}, "utf8"));`], ['"./index.js"', '"./index.mjs"'], ['"./cctv.js"', '"./cctv.mjs"']]] }, "djka.mjs");
const { handleDjka, rewritePlaylist, DJKA_STATIONS, djkaClip, djkaSnapshotBurst, djkaValid, DJKA_CAMERAS, _resetSession, mergeCookies } = M;
const H = { appCheck: () => null, jsonRes: (o, st, env, req, extra) => new Response(JSON.stringify(o), { status: st, headers: { "content-type": "application/json", ...(extra || {}) } }) };
const GAMBIR_ID = "Peron 1/2", ID = "Manggarai-102", ORIGIN = "https://worker.test";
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

test("WAF 'Request Rejected' bertipe text/html dengan status 200: cookie diperbarui & diulang transparan (playlist dan snapshot)", async () => {
  let sess = 0, lists = 0, snaps = 0; globalThis.fetch = async (url) => { url = String(url);
    if (url.includes("/stream.html")) { sess++; return new Response("x", { headers: [["set-cookie", "TS01481f97abc=v" + sess + "; Path=/"]] }); }
    if (url.includes("stream.m3u8")) return ++lists === 1 ? new Response("<html><title>Request Rejected</title></html>", { status: 200, headers: { "content-type": "text/html" } }) : new Response("#EXTM3U\n#EXTINF:2,\ns.ts\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    if (url.includes("frame.jpeg")) return ++snaps === 1 ? new Response("<html>Request Rejected</html>", { status: 200, headers: { "content-type": "text/html" } }) : new Response(new Uint8Array([0xff, 0xd8, 9]), { headers: { "content-type": "image/jpeg" } });
    return new Response("?", { status: 404 }); };
  const before = sess;
  const a = await handleDjka(mkReq("/api/djka/hls?src=" + encodeURIComponent(GAMBIR_ID)), {}, null, H); assert.equal(a.status, 200); assert.match(await a.text(), /^#EXTM3U/);
  const b = await handleDjka(mkReq("/api/djka/snapshot?src=" + encodeURIComponent(GAMBIR_ID)), {}, null, H); assert.equal(b.status, 200); assert.equal(b.headers.get("content-type"), "image/jpeg");
  assert.ok(sess - before >= 1);
});
test("djkaValid: html pada 200 ditolak untuk playlist/gambar/segmen; 404 dilaporkan apa adanya", () => {
  assert.equal(djkaValid("playlist", 200, "text/html", "<html>", null), false); assert.equal(djkaValid("playlist", 200, "application/vnd.apple.mpegurl", "#EXTM3U\n", null), true);
  assert.equal(djkaValid("image", 200, "text/html", null, new Uint8Array([60, 104])), false); assert.equal(djkaValid("image", 200, "", null, new Uint8Array([0xff, 0xd8, 1])), true);
  assert.equal(djkaValid("binary", 200, "text/html", null, null), false); assert.equal(djkaValid("binary", 404, "text/html", null, null), true); assert.equal(djkaValid("binary", 403, "", null, null), false);
});
test("djkaClip: ambil 4 segmen terbaru dan gabungkan berurutan; burst snapshot mengembalikan 3 frame; katalog datar 20 kamera", async () => {
  const fetched = []; globalThis.fetch = async (url) => { url = String(url); fetched.push(url);
    if (url.includes("/stream.html")) return new Response("x", { headers: [["set-cookie", "TS01481f97abc=z; Path=/"]] });
    if (url.includes("stream.m3u8")) return new Response("#EXTM3U\n" + [1, 2, 3, 4, 5, 6].map((i) => "#EXTINF:2,\nseg" + i + ".ts").join("\n") + "\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
    if (/seg(\d)\.ts/.test(url)) return new Response(new Uint8Array([+url.match(/seg(\d)/)[1], 0, 0]), { headers: { "content-type": "video/mp2t" } });
    if (url.includes("frame.jpeg")) return new Response(new Uint8Array([0xff, 0xd8, 7]), { headers: { "content-type": "image/jpeg" } });
    return new Response("?", { status: 404 }); };
  const c = await djkaClip({}, GAMBIR_ID, { maxSegments: 4 }); assert.equal(c.segments, 4); assert.deepEqual([...c.bytes].filter((_, i) => i % 3 === 0), [3, 4, 5, 6]);
  assert.equal((await djkaSnapshotBurst({}, GAMBIR_ID, 3, 5)).length, 3); assert.equal(DJKA_CAMERAS.length, 20);
  assert.equal((await djkaClip({}, "bukan-id", {})).bytes, null);
});

test("HLS DJKA 403/502/html: cookie diperbarui TEPAT 1x, lalu balas 502 dengan header x-djka-fallback=snapshot dan payload fallback ke endpoint snapshot", async () => {
  for (const [stt, ct] of [[403, "text/html"], [502, "text/html"], [200, "text/html"]]) {
    let sess = 0, m3u8 = 0; globalThis.fetch = async (url) => { url = String(url);
      if (url.includes("/stream.html")) { sess++; return new Response("x", { headers: [["set-cookie", "TS01481f97abc=n" + sess + "; Path=/"]] }); }
      m3u8++; return new Response("<html><title>Request Rejected</title></html>", { status: stt, headers: { "content-type": ct } }); };
    M.__noop;
    const r = await handleDjka(mkReq("/api/djka/hls?src=" + encodeURIComponent(GAMBIR_ID)), {}, null, H), j = await r.json();
    assert.equal(r.status, 502); assert.equal(r.headers.get("x-djka-fallback"), "snapshot"); assert.equal(j.fallback.mode, "snapshot"); assert.match(j.fallback.snapshotUrl, /\/api\/djka\/snapshot\?src=/); assert.ok(j.code && j.reason);
    assert.equal(m3u8, 2); assert.ok(sess <= 2);                       // 1 permintaan awal + 1 ulang setelah cookie diperbarui; tidak lebih
  }
});

test("cookie sesi disimpan di Cache API 10 menit; dipakai ulang setelah memori kosong; soft-block (200 text/html) menghapus cache lalu mengambil cookie baru 1x", async () => {
  const store = new Map(); globalThis.caches = { default: { match: async (k) => store.has(k) ? store.get(k).clone() : undefined, put: async (k, r) => { store.set(k, r); }, delete: async (k) => store.delete(k) } };
  try {
    _resetSession(); if (globalThis.__kv) globalThis.__kv.clear(); let sess = 0, frames = 0, last = null;
    globalThis.fetch = async (url, init) => { url = String(url);
      if (url.includes("/stream.html")) { sess++; return new Response("x", { headers: [["set-cookie", "TS01481f97abc=s" + sess + "; Path=/"]] }); }
      if (url.includes("frame.jpeg")) { frames++; last = init.headers; return (sess < 2 && frames === 2) ? new Response("<html><title>Request Rejected</title></html>", { status: 200, headers: { "content-type": "text/html" } }) : new Response(new Uint8Array([0xff, 0xd8, 1]), { headers: { "content-type": "image/jpeg" } }); }
      return new Response("?", { status: 404 }); };
    const snap = () => handleDjka(mkReq("/api/djka/snapshot?src=" + ID), {}, null, H);
    assert.equal((await snap()).status, 200); assert.equal(sess, 1); const cached = store.get("https://djka-session.internal/cookie"); assert.ok(cached); assert.match(cached.headers.get("cache-control"), /max-age=600/);
    assert.equal(last.cookie, "TS01481f97abc=s1"); assert.equal(last.referer, "https://cctv-stasiun.kemenhub.go.id/stream.html?src=" + ID); assert.match(last["user-agent"], /Android.*Chrome/);
    _resetSession(); assert.equal((await snap()).status, 200);                       // memori kosong: cookie dari Cache API (tidak ambil stream.html lagi)... frame ke-2 = soft-block -> cache dihapus, cookie baru 1x
    assert.equal(sess, 2); assert.equal(last.cookie, "TS01481f97abc=s2"); assert.match(store.get("https://djka-session.internal/cookie").headers.get("cache-control"), /max-age=600/);
    assert.equal(mergeCookies("a=1; TS01=old", new Response("", { headers: [["set-cookie", "TS01=new; Path=/"]] })), "a=1; TS01=new");
  } finally { delete globalThis.caches; _resetSession(); }
});
test("snapshot DJKA gagal (soft-block berulang): galat JSON memuat code, upstreamStatus, reason dengan cuplikan judul 'Request Rejected'", async () => {
  _resetSession(); if (globalThis.__kv) globalThis.__kv.clear(); globalThis.fetch = async (url) => String(url).includes("/stream.html") ? new Response("x", { headers: [["set-cookie", "TS01481f97abc=z; Path=/"]] }) : new Response("<html><title>Request Rejected</title></html>", { status: 200, headers: { "content-type": "text/html" } });
  const r = await handleDjka(mkReq("/api/djka/snapshot?src=" + ID), {}, null, H), j = await r.json();
  assert.equal(r.status, 502); assert.equal(j.code, "html_block"); assert.equal(j.upstreamStatus, 200); assert.match(j.reason, /text\/html/); assert.match(j.reason, /Request Rejected/);
});
