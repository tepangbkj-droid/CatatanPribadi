import test from "node:test"; import assert from "node:assert/strict"; import { resolve } from "node:path"; import { readFileSync } from "node:fs";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs"; import { jpeg } from "./avi.test.mjs";
const DJKA = JSON.parse(readFileSync(resolve(ROOT, "gps-worker/djka-stations.json"), "utf8"));
const STUB_CCTV = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};
if(L.some(l=>l.startsWith("#EXT-X-STREAM-INF"))){const v=[];for(let i=0;i<L.length;i++){if(!L[i].startsWith("#EXT-X-STREAM-INF"))continue;const n=L.slice(i+1).find(l=>!l.startsWith("#"));if(n)v.push({bw:0,url:new URL(n,base).toString()})}return{kind:"master",variants:v}}
return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:new URL(l,base).toString()}))}}
export async function proximityClip(){return null} export async function readStoredClip(){return null} export async function deleteStoredClip(){}
export async function getAutoSwitch(e,w){return !(globalThis.__sw && globalThis.__sw[w]===false)}`;
globalThis.__tg = []; globalThis.__vid = []; globalThis.__photos = []; globalThis.__sw = {};
const M = await loadSet({
  "index.mjs": STUB_INDEX, "cctv.mjs": STUB_CCTV, "gpsfix.mjs": "export const HARD_REJECT=[]; export function smoothFix(){return null}",
  "geo.mjs": `export async function telegram(e,t,o){globalThis.__tg.push(t);return {ok:true}} export function telegramConfig(){return {missing:[],token:"t",ids:["1"]}}`,
  "tg-video.mjs": `export async function sendClipVideo(c,b,n,cap){globalThis.__vid.push({n,b:Array.from(b),cap});return {ok:true}} export async function sendPhotoBurst(c,f,cap){globalThis.__photos.push({n:f.length,cap,frames:f});return {ok:true,sent:1}}`,
  "streams.mjs": `export default { i: [], u: [] };`,
  "proxyhook.mjs": ["gps-worker/proxyhook.js", []], "avi.mjs": ["gps-worker/avi.js", []],
  "djka.mjs": ["gps-worker/djka.js", [['import DJKA from "./djka-stations.json";', `const DJKA = ${JSON.stringify(DJKA)};`], ['"./index.js"', '"./index.mjs"'], ['"./cctv.js"', '"./cctv.mjs"']]],
  "cctvrec.mjs": ["gps-worker/cctvrec.js", [['import GEO_STREAMS from "./cctv-streams.json";', 'import GEO_STREAMS from "./streams.mjs";'], ['"./proxyhook.js"', '"./proxyhook.mjs"'], ['"./cctv.js"', '"./cctv.mjs"'], ['"./djka.js"', '"./djka.mjs"'], ['"./avi.js"', '"./avi.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./geo.js"', '"./geo.mjs"']]],
  "cctv-near.mjs": ["gps-worker/cctv-near.js", [['import GEO from "./cctv-geo.json";', 'const GEO = { n: 0, i: [], t: [], la: [], ln: [] };'], ['"./geo.js"', '"./geo.mjs"'], ['"./cctv.js"', '"./cctv.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./gpsfix.js"', '"./gpsfix.mjs"'], ['"./djka.js"', '"./djka.mjs"'], ['"./cctvrec.js"', '"./cctvrec.mjs"']]],
}, "cctv-near.mjs");
const r2 = new Map(), AUDIO = {
  put: async (k, v) => { r2.set(k, new Uint8Array(v)); }, get: async (k) => r2.has(k) ? { arrayBuffer: async () => { const v = r2.get(k); return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); } } : null,
  list: async ({ prefix }) => ({ objects: [...r2.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }), delete: async (ks) => { for (const k of [].concat(ks)) r2.delete(k); } };
const kv = new Map(), env = { TIMEZONE: "7", AUDIO, DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { if (/SELECT v FROM kv/.test(sql)) { const v = kv.get(a[0]); return v ? { v } : null; } return null; }, run: async () => { if (/INSERT INTO kv/.test(sql)) kv.set(a[0], a[1]); } }) }) } };
const cam = DJKA.find((s) => s.slug === "gambir").cameras[0];
let mode = "hls", window_ = [1, 2, 3, 4, 5];
globalThis.fetch = async (url) => { url = String(url);
  if (url.includes("/stream.html")) return new Response("x", { headers: [["set-cookie", "TS01481f97a=1; Path=/"]] });
  if (mode === "hls" && url.includes("stream.m3u8")) return new Response("#EXTM3U\n" + window_.map((i) => "#EXTINF:2,\ns" + i + ".ts").join("\n") + "\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  if (mode === "hls" && /\/s(\d)\.ts/.test(url)) return new Response(new Uint8Array([+url.match(/s(\d)\.ts/)[1], 0, 0]), { headers: { "content-type": "video/mp2t" } });
  if (url.includes("frame.jpeg") && mode !== "dead") return new Response(jpeg(320, 180, 7), { headers: { "content-type": "image/jpeg" } });
  return new Response("<html>Request Rejected</html>", { status: mode === "dead" ? 502 : 403, headers: { "content-type": "text/html" } }); };
let T0 = Date.now() - 170000; const ent = (o) => ({ entityId: "u:ayah", kind: "family", name: "Ayah", lat: cam.lat, lng: cam.lng, acc: 8, at: T0, ...o });
const reset = () => { T0 = Date.now() - 170000; r2.clear(); kv.clear(); globalThis.__tg.length = 0; globalThis.__vid.length = 0; globalThis.__photos.length = 0; globalThis.__sw = {}; };

test("sesi HLS: masuk radius merekam 4 segmen, update GPS menambah segmen BARU saja, menjauh -> gabungan urut dikirim sebagai video, R2 bersih", async () => {
  reset(); mode = "hls"; window_ = [1, 2, 3, 4, 5];
  const a = await M.cctvProximityTick(env, ent());
  assert.ok(a.near[0].djka); assert.equal(a.near[0].rec, "ts"); assert.equal(a.near[0].n, 4); assert.equal(globalThis.__vid.length, 0);
  assert.ok(globalThis.__tg.some((t) => /merekam otomatis/.test(t)));
  window_ = [3, 4, 5, 6, 7, 8];
  const b = await M.cctvProximityTick(env, ent({ at: T0 + 50000, lat: cam.lat + 5 / 111320 }));
  assert.equal(b.near.find((n) => n.append).n, 7);                                              // 4 + 3 segmen baru (6,7,8); tidak ada duplikat
  const c = await M.cctvProximityTick(env, ent({ at: T0 + 100000, lat: cam.lat + 0.01 }));
  assert.equal(c.gone.length, 2); assert.ok(c.gone.every((g) => g.clip)); assert.equal(globalThis.__vid.length, 2);                // 2 kamera peron = 2 video
  const v = globalThis.__vid[0]; assert.match(v.n, /^cctv_djka-.*_\d+$/); assert.deepEqual(v.b.filter((_, i) => i % 3 === 0), [2, 3, 4, 5, 6, 7, 8]);
  assert.match(v.cap, /Rekaman CCTV/); assert.match(v.cap, /Ayah/); assert.match(v.cap, /masuk .* keluar/); assert.match(v.cap, /7 segmen/);
  assert.equal(r2.size, 0);
});
test("HLS ditolak WAF (403/html/404/526) -> fallback 5 snapshot JPEG (jeda 1,5 dtk) dikirim sebagai album sendMediaGroup; R2 bersih", async () => {
  reset(); mode = "snap";
  const a = await M.cctvProximityTick(env, ent({ entityId: "m:motor", kind: "vehicle", name: "Motor" }));
  assert.equal(a.near[0].rec, "jpg"); assert.equal(a.near[0].n, 5);
  const c = await M.cctvProximityTick(env, ent({ entityId: "m:motor", kind: "vehicle", name: "Motor", at: T0 + 60000, lat: cam.lat + 0.01 }));
  assert.ok(c.gone.every((g) => g.clip)); assert.equal(globalThis.__photos.length, 2);
  const v = globalThis.__photos[0]; assert.equal(v.n, 5); assert.match(v.cap, /Motor/); assert.match(v.cap, /5 snapshot/); assert.equal(v.frames[0][0], 0xff); assert.equal(r2.size, 0);
});
test("kamera sama sekali tidak memberi video/gambar: kabar gagal TANPA kalimat 'hanya siaran langsung'", async () => {
  reset(); mode = "dead";
  await M.cctvProximityTick(env, ent({ entityId: "u:ibu", name: "Ibu" }));
  await M.cctvProximityTick(env, ent({ entityId: "u:ibu", name: "Ibu", at: T0 + 60000, lat: cam.lat + 0.01 }));
  const all = globalThis.__tg.join("\n"); assert.match(all, /gagal setelah 1x ulang/); assert.match(all, /50\d|40\d/); assert.doesNotMatch(all, /hanya siaran langsung|rekaman tidak tersedia/i); assert.equal(globalThis.__vid.length + globalThis.__photos.length, 0);       // kode HTTP spesifik ikut dilaporkan
});
test("radius: jalan/ATCS 60 m, stasiun DJKA 150 m; cooldown 10 menit per (subjek, kamera)", async () => {
  reset(); mode = "hls"; window_ = [1, 2, 3, 4, 5];
  assert.equal(M.camerasNear(null, { lat: cam.lat + 100 / 111320, lng: cam.lng }, 60, 150).some((c) => c.djka), true);
  assert.equal(M.camerasNear(null, { lat: cam.lat + 100 / 111320, lng: cam.lng }, 60, 0).length, 0);
  await M.cctvProximityTick(env, ent({ entityId: "u:x" })); await M.cctvProximityTick(env, ent({ entityId: "u:x", at: T0 + 60000, lat: cam.lat + 0.01 }));
  const again = await M.cctvProximityTick(env, ent({ entityId: "u:x", at: T0 + 150000 })); assert.ok((again.near || []).every((n) => n.id === "djka:Peron 5/6"));        // dua kamera yang baru direkam tidak diulang (< 10 menit); kamera ke-3 baru kebagian giliran       // < 10 menit
});

test("sakelar auto_cctv_capture_motor / _family dihormati (OFF = tidak merekam & tidak mengirim); ON lagi = merekam", async () => {
  reset(); mode = "hls"; window_ = [1, 2, 3, 4, 5];
  globalThis.__sw = { motor: false };
  const off = await M.cctvProximityTick(env, ent({ entityId: "m:m2", kind: "vehicle", name: "Motor" })); assert.equal((off.near || []).length, 0); assert.equal(r2.size, 0);
  const fam = await M.cctvProximityTick(env, ent({ entityId: "u:f2", name: "Keluarga" })); assert.ok(fam.near.length >= 1);            // sakelar keluarga masih ON
  globalThis.__sw = { family: false };
  const famOff = await M.cctvProximityTick(env, ent({ entityId: "u:f3", name: "Keluarga" })); assert.equal((famOff.near || []).length, 0);
});
