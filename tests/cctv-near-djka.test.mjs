import test from "node:test"; import assert from "node:assert/strict"; import { resolve } from "node:path"; import { readFileSync } from "node:fs";
import { loadSet, STUB_INDEX } from "./helpers/set.mjs"; import { ROOT } from "./helpers/load.mjs";
const JSON_PATH = resolve(ROOT, "gps-worker/djka-stations.json"), DJKA = JSON.parse(readFileSync(JSON_PATH, "utf8"));
const STUB_CCTV = `export function parseM3u8(text, base){const L=String(text||"").split(/\\r?\\n/).map(s=>s.trim()).filter(Boolean);if(!L.length||!L[0].startsWith("#EXTM3U"))return{kind:"invalid"};return{kind:"media",segments:L.filter(l=>!l.startsWith("#")).map(l=>({url:new URL(l,base).toString()}))}}
export async function proximityClip(){return null} export async function readStoredClip(){return null} export async function deleteStoredClip(){}`;
globalThis.__tg = []; globalThis.__clips = []; globalThis.__photos = [];
const M = await loadSet({
  "index.mjs": STUB_INDEX, "cctv.mjs": STUB_CCTV, "gpsfix.mjs": "export const HARD_REJECT=[]; export function smoothFix(){return null}",
  "geo.mjs": `export async function telegram(e,t,o){globalThis.__tg.push(t);return {ok:true}} export function telegramConfig(){return {missing:[],token:"t",ids:["1"]}}`,
  "tg-video.mjs": `export async function sendClipVideo(c,b,n,cap){globalThis.__clips.push({n,len:b.length,cap});return {ok:true}} export async function sendPhotoBurst(c,f,cap){globalThis.__photos.push({n:f.length,cap});return {ok:true}}`,
  "djka.mjs": ["gps-worker/djka.js", [['import DJKA from "./djka-stations.json";', `const DJKA = ${JSON.stringify(DJKA)};`], ['"./index.js"', '"./index.mjs"'], ['"./cctv.js"', '"./cctv.mjs"']]],
  "cctv-near.mjs": ["gps-worker/cctv-near.js", [['import GEO from "./cctv-geo.json";', 'const GEO = { n: 0, i: [], t: [], la: [], ln: [] };'], ['"./geo.js"', '"./geo.mjs"'], ['"./cctv.js"', '"./cctv.mjs"'], ['"./tg-video.js"', '"./tg-video.mjs"'], ['"./gpsfix.js"', '"./gpsfix.mjs"'], ['"./djka.js"', '"./djka.mjs"']]],
}, "cctv-near.mjs");
const kv = new Map(), env = { TIMEZONE: "7", DB: { prepare: (sql) => ({ bind: (...a) => ({ first: async () => { if (/SELECT v FROM kv/.test(sql)) { const v = kv.get(a[0]); return v ? { v } : null; } return null; }, run: async () => { if (/INSERT INTO kv/.test(sql)) kv.set(a[0], a[1]); } }) }) } };
const cam = DJKA.find((s) => s.slug === "gambir").cameras[0];
globalThis.fetch = async (url) => { url = String(url);
  if (url.includes("/stream.html")) return new Response("x", { headers: [["set-cookie", "TS01481f97a=1; Path=/"]] });
  if (url.includes("stream.m3u8")) return new Response("#EXTM3U\n" + [1, 2, 3, 4, 5].map((i) => "#EXTINF:2,\ns" + i + ".ts").join("\n") + "\n", { headers: { "content-type": "application/vnd.apple.mpegurl" } });
  if (/\/s\d\.ts/.test(url)) return new Response(new Uint8Array(1000), { headers: { "content-type": "video/mp2t" } });
  if (url.includes("frame.jpeg")) return new Response(new Uint8Array([0xff, 0xd8, 1]), { headers: { "content-type": "image/jpeg" } });
  return new Response("?", { status: 404 }); };
const ent = (o) => ({ entityId: "u:ayah", kind: "family", name: "Ayah", lat: cam.lat, lng: cam.lng, acc: 8, at: Date.now(), ...o });

test("keluarga masuk radius 150 m peron DJKA: notifikasi + klip 4 segmen dikirim sebagai video; cooldown 10 menit per kamera", async () => {
  const r = await M.cctvProximityTick(env, ent());
  assert.ok(r.near && r.near.length >= 1 && r.near[0].djka); assert.equal(globalThis.__clips.length, 1); assert.match(globalThis.__clips[0].cap, /4 segmen/); assert.match(globalThis.__clips[0].cap, /Ayah/);
  assert.ok(globalThis.__tg.some((t) => /dekat CCTV/.test(t)));
  const r2 = await M.cctvProximityTick(env, ent({ at: Date.now() + 70000 })); assert.equal((r2.near || []).length, 0); assert.equal(globalThis.__clips.length, 1);
});
test("jauh dari stasiun (> 150 m) tidak memicu; klip gagal -> cadangan 3 snapshot", async () => {
  assert.equal(((await M.cctvProximityTick(env, ent({ entityId: "u:ibu", lat: cam.lat + 0.01 }))).near || []).length, 0);
  const real = globalThis.fetch; globalThis.fetch = async (url) => String(url).includes(".ts") ? new Response("no", { status: 404 }) : real(url);
  globalThis.__clips.length = 0;
  const r = await M.cctvProximityTick(env, ent({ entityId: "m:motor", kind: "vehicle", name: "Motor", at: Date.now() + 5000 }));
  assert.equal(r.near[0].rec, "snapshot"); assert.equal(globalThis.__photos[0].n, 3); assert.equal(globalThis.__clips.length, 0);
});
test("jarak 60 m untuk CCTV jalan: radius bawaan 60, DJKA 150 (konstanta)", () => {
  const near = M.camerasNear(null, { lat: cam.lat + 100 / 111320, lng: cam.lng }, 60, 150); assert.ok(near.some((c) => c.djka));
  assert.equal(M.camerasNear(null, { lat: cam.lat + 100 / 111320, lng: cam.lng }, 60, 0).length, 0);
});
