import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs";
const LAT = -6.2, LNG = 106.85, e5 = (v) => Math.round(v * 1e5);
// 3 kamera tepat di titik uji: rekamabel+sehat, rekamabel+mati (selalu 502), intranet (tanpa stream HLS: PA Jakarta Pusat)
const GEO = { n: 3, i: ["road-ok", "road-dead", "pa-jakarta-pusat-ruang-tunggu-sidang"], t: ["Jalan OK 001", "Jalan Mati 002", "CCTV RUANG TUNGGU SIDANG PA JAKARTA PUSAT"], la: [e5(LAT), e5(LAT), e5(LAT)], ln: [e5(LNG), e5(LNG), e5(LNG)] };
const parse = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:new URL(l,base).toString()}))}}
export async function proximityClip(){return null} export async function readStoredClip(){return null} export async function deleteStoredClip(){} export async function getAutoSwitch(){return true}`;
globalThis.__tg = []; globalThis.__vid = [];
const M = await loadSet({
  "index.mjs": STUB_INDEX, "cctv.mjs": parse, "gpsfix.mjs": "export const HARD_REJECT=[]; export function smoothFix(){return null}",
  "geo.mjs": `export async function telegram(e,t){globalThis.__tg.push(t);return{ok:true}} export function telegramConfig(){return{missing:[],token:"t",ids:["1"]}}`,
  "tg-video.mjs": `export async function sendClipVideo(c,b,n,cap){globalThis.__vid.push({n,cap});return{ok:true}} export async function sendPhotoBurst(){return{ok:true}}`,
  "streams.mjs": `export default { i: ["road-ok", "road-dead"], u: ["/api/proxy/cctv/x/ok", "/api/proxy/cctv/x/dead"] };`,
  "djka.mjs": `export const DJKA_CAMERAS = []; export async function djkaSegments(){return{segments:[],reason:"x"}} export async function djkaSnapshotBurst(){return[]} export function isDjkaId(){return false}`,
  "proxyhook.mjs": ["gps-worker/proxyhook.js", []],
  "cctvrec.mjs": ["gps-worker/cctvrec.js", [['import GEO_STREAMS from "./cctv-streams.json";', 'import GEO_STREAMS from "./streams.mjs";'], ['"./proxyhook.js"', '"./proxyhook.mjs"'], ['"./cctv.js"', '"./cctv.mjs"'], ['"./djka.js"', '"./djka.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./geo.js"', '"./geo.mjs"']]],
  "near.mjs": ["gps-worker/cctv-near.js", [['import GEO from "./cctv-geo.json";', `const GEO = ${JSON.stringify(GEO)};`], ['"./geo.js"', '"./geo.mjs"'], ['"./cctv.js"', '"./cctv.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./gpsfix.js"', '"./gpsfix.mjs"'], ['"./djka.js"', '"./djka.mjs"'], ['"./cctvrec.js"', '"./cctvrec.mjs"']]],
  "harness.mjs": `export * from "./near.mjs"; export { setProxyGet } from "./proxyhook.mjs";`,
}, "harness.mjs");
const r2 = new Map(), AUDIO = { put: async (k, v) => { r2.set(k, new Uint8Array(v)); }, get: async (k) => r2.has(k) ? { arrayBuffer: async () => { const v = r2.get(k); return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength); } } : null,
  list: async ({ prefix }) => ({ objects: [...r2.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }), delete: async (ks) => { for (const k of [].concat(ks)) r2.delete(k); } };
const kv = new Map(), env = { TIMEZONE: "7", AUDIO, DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { if (/SELECT v FROM kv/.test(sql)) { const v = kv.get(a[0]); return v ? { v } : null; } return null; }, run: async () => { if (/INSERT INTO kv/.test(sql)) kv.set(a[0], a[1]); } }) }) } };
const M3U8 = "#EXTM3U\n#EXTINF:2,\nhttps://cctv.internal/api/proxy/cctv/x/ok/s1.ts\n#EXTINF:2,\nhttps://cctv.internal/api/proxy/cctv/x/ok/s2.ts\n", calls = [];
M.setProxyGet(async (e, pq) => { calls.push(pq); return pq.includes("/x/ok") ? (pq.endsWith("/x/ok") ? new Response(M3U8, { headers: { "content-type": "application/vnd.apple.mpegurl" } }) : new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp2t" } }))
  : Response.json({ ok: false, code: "origin_error", upstreamStatus: 502, reason: "server kamera membalas HTTP 502" }, { status: 502 }); });
globalThis.fetch = async () => new Response("?", { status: 404 });
let T0; const ent = (id, o) => ({ entityId: id, kind: "family", name: "Ayah", lat: LAT, lng: LNG, acc: 8, at: T0, ...o });
const fresh = () => { T0 = Date.now() - 170000; calls.length = 0; globalThis.__tg.length = 0; globalThis.__vid.length = 0; r2.clear(); };

test("kamera intranet tanpa stream HLS (PA Jakarta Pusat) tidak memicu rekaman maupun pesan Telegram; kamera sehat tetap direkam", async () => {
  fresh(); const r = await M.cctvProximityTick(env, ent("u:a1"));
  const ids = r.near.map((n) => n.id); assert.ok(ids.includes("road-ok")); assert.ok(!ids.includes("pa-jakarta-pusat-ruang-tunggu-sidang"));
  assert.ok(!globalThis.__tg.join("\n").includes("PA JAKARTA PUSAT")); assert.ok(!calls.some((c) => /pa-jakarta/.test(c)));
});
test("kamera yang gagal direkam 2x beruntun masuk istirahat offline 6 jam (D1 kv cnear:off): tidak direkam lagi, tidak ada spam galat; kamera sehat menghapus catatan", async () => {
  fresh(); kv.clear(); M._resetNearMemo();
  await M.cctvProximityTick(env, ent("u:b1")); const off1 = JSON.parse(kv.get("cnear:off")); assert.equal(off1["road-dead"].fails, 1); assert.equal(off1["road-dead"].until, 0); assert.equal(off1["road-ok"], undefined);
  T0 = Date.now() - 170000; await M.cctvProximityTick(env, ent("u:b2", { name: "Ibu" }));                         // entitas lain, kamera yang sama gagal lagi
  const off2 = JSON.parse(kv.get("cnear:off")); assert.equal(off2["road-dead"].fails, 2); assert.ok(off2["road-dead"].until > Date.now() + 5 * 3600 * 1000);
  const before = calls.filter((c) => /dead/.test(c)).length; globalThis.__tg.length = 0;
  T0 = Date.now() - 170000; const r3 = await M.cctvProximityTick(env, ent("u:b3", { name: "Kakak" }));
  assert.ok(!(r3.near || []).some((n) => n.id === "road-dead")); assert.equal(calls.filter((c) => /dead/.test(c)).length, before);           // tidak disentuh lagi
  assert.ok(!globalThis.__tg.join("\n").includes("Jalan Mati 002"));
});
