import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY, STUB_INDEX } from "./helpers/set.mjs";
const sent = [], alerts = [];
globalThis.__sent = sent; globalThis.__alerts = alerts; globalThis.__trusted = null;
const M = await loadSet({
  "security.mjs": STUB_SECURITY, "index.mjs": STUB_INDEX,
  "geo.mjs": `export const telegram=async(e,t)=>{globalThis.__sent.push(t)}; export const telegramConfig=()=>({missing:[],ids:["1"],token:"t"}); export const railSnap=()=>null; export const nearestStation=()=>null;`,
  "fcm.mjs": `export const fcmReady=()=>false; export const broadcast=async()=>({})`,
  "iopgps.mjs": `export const familyFids=async()=>[]`, "bmkg.mjs": `export const weatherAt=async()=>null; export const rainWarning=()=>null`,
  "engine.mjs": `export const withEngine=async(e,s)=>s; export const trustedNear=async()=>globalThis.__trusted||{ok:false}`,
  "track.mjs": `export async function tripTotals(){return null}`, "theftguard.mjs": `export async function theftGuardTick(){}`,
  "smart.mjs": ["gps-worker/smart.js", [['"./track.js"', '"./track.mjs"'], ['"./theftguard.js"', '"./theftguard.mjs"'], ['"./security.js"', '"./security.mjs"'], ['"./index.js"', '"./index.mjs"'], ['"./geo.js"', '"./geo.mjs"'], ['"./fcm.js"', '"./fcm.mjs"'], ['"./iopgps.js"', '"./iopgps.mjs"'], ['"./bmkg.js"', '"./bmkg.mjs"'], ['"./engine.js"', '"./engine.mjs"']]],
}, "smart.mjs");
const env = { DB: {} }, kv = globalThis.__kv, realNow = Date.now; let clock = 1_800_000_000_000; Date.now = () => clock;
const base = { lat: -6.187719, lng: 106.873627 };
const pos = (dm, o = {}) => ({ online: true, lat: base.lat + dm / 111320, lng: base.lng, satellites: 13, voltageV: 12.4, engineRunning: false, engineSince: 0, gpsMs: clock, serverMs: clock, ...o });
const tow = () => sent.some((t) => /DIANGKUT/.test(t)) || (globalThis.__alerts || []).length > 0;
test("anchor basi ~19 km + mesin HIDUP (ACC mati, charging) => anchor dibuang, tanpa alarm 'DIANGKUT'", async () => {
  await kv.set("smart_guard", JSON.stringify({ armed: true, anchor: { lat: base.lat + 0.174, lng: base.lng, at: clock - 3600e3 }, offSince: clock - 3600e3 }));
  await M.guardTick(env, pos(0, { engineRunning: true, engineSince: clock - 60000 }));
  const g = JSON.parse(kv.get("smart_guard")); assert.equal(g.armed, false); assert.equal(g.anchor, null); assert.ok(!sent.some((t) => /DIANGKUT/.test(t)));
});
test("anchor lebih tua dari saat mesin terakhir menyala => dibuang & parkir ulang (tanpa alarm 19 km)", async () => {
  await kv.set("smart_guard", JSON.stringify({ armed: true, anchor: { lat: base.lat + 0.174, lng: base.lng, at: clock - 7200e3 }, offSince: clock - 7200e3 }));
  await M.guardTick(env, pos(0, { engineRunning: false, engineSince: clock - 600e3 }));
  const g = JSON.parse(kv.get("smart_guard")); assert.ok(!g.anchor || Math.abs(g.anchor.lat - base.lat) < 1e-6); assert.ok(!sent.some((t) => /DIANGKUT/.test(t)));
});
test("digeser saat mesin mati, HP keluarga jauh: butuh 2 titik valid >= 35 dtk, lalu ALERT terkirim", async () => {
  sent.length = 0; await kv.set("smart_guard", JSON.stringify({ armed: true, anchor: { ...base, at: clock - 1000 }, offSince: clock - 600e3 }));
  clock += 60000; await M.guardTick(env, pos(120)); assert.ok(!sent.some((t) => /DIANGKUT/.test(t)), "titik pertama hanya kandidat");
  clock += 40000; await M.guardTick(env, pos(125)); assert.ok(sent.length >= 1, "titik kedua konsisten => alert (telegramLive/alertAll)");
});
test("lompatan tunggal 19 km dalam < 30 dtk ditolak", async () => {
  sent.length = 0; await kv.set("smart_guard", JSON.stringify({ armed: true, anchor: { ...base, at: clock - 1000 }, offSince: clock - 600e3, lastPos: { ...base, gpsMs: clock - 10000 } }));
  clock += 10000; await M.guardTick(env, pos(19000, { gpsMs: clock }));
  const g = JSON.parse(kv.get("smart_guard")); assert.equal(g.towCand ?? null, null); assert.equal(sent.length, 0);
});
test("digeser bareng HP Tebby/Shintya => aman, titik parkir ikut pindah, tanpa alert", async () => {
  sent.length = 0; globalThis.__trusted = { ok: true, who: "Tebby Iliansyah", distM: 15 };
  await kv.set("smart_guard", JSON.stringify({ armed: true, anchor: { ...base, at: clock - 1000 }, offSince: clock - 600e3 }));
  clock += 60000; await M.guardTick(env, pos(300));
  const g = JSON.parse(kv.get("smart_guard")); assert.ok(Math.abs(g.anchor.lat - (base.lat + 300 / 111320)) < 1e-6); assert.equal(g.anchor.follow, "Tebby Iliansyah"); assert.equal(sent.length, 0);
  globalThis.__trusted = null;
});
test.after(() => { Date.now = realNow; });
