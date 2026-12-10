import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY, STUB_INDEX } from "./helpers/set.mjs";
const T = await loadSet({ "security.mjs": STUB_SECURITY, "index.mjs": STUB_INDEX,
  "geo.mjs": "export async function telegram(){}", "sos.mjs": "export async function fanout(){}", "parkinglock.mjs": "export async function getLock(){return {on:false}}",
  "sosstate.mjs": "export async function getVehicleAck(){return {lastAckAt:0,ids:[]}}", "iopgps.mjs": "export async function familyFids(){return []}",
  "theftguard.mjs": ["gps-worker/theftguard.js", [['"./security.js"', '"./security.mjs"'], ['"./index.js"', '"./index.mjs"'], ['"./geo.js"', '"./geo.mjs"'], ['"./sos.js"', '"./sos.mjs"'], ['"./parkinglock.js"', '"./parkinglock.mjs"'], ['"./sosstate.js"', '"./sosstate.mjs"'], ['"./iopgps.js"', '"./iopgps.mjs"']]] }, "theftguard.mjs");
const { theftEvaluate } = T, M = 111320, now0 = 1_800_000_000_000;
const motor = (dN) => ({ lat: -6.2 + dN / M, lng: 106.85 }), mem = (name, dN, o = {}) => ({ key: "f:" + name, name, lat: -6.2 + dN / M, lng: 106.85, accuracy: 10, seenMs: now0, ...o });
const ctx = (o = {}) => ({ eligible: true, engineOn: false, acked: false, now: now0, ...o });

test("theft: dekat keluarga lalu motor pergi 300 m, keluarga diam => SOS; update hanya bila terus menjauh & >= 2 menit", () => {
  let r = theftEvaluate(null, motor(0), [mem("Ayah", 20)], ctx()); assert.equal(r.action, null); assert.ok(r.state.near);
  r = theftEvaluate(r.state, motor(300), [mem("Ayah", 20)], ctx({ now: now0 + 60000 })); assert.equal(r.action, "alert"); assert.ok(r.dist >= 290);
  let s = r.state; r = theftEvaluate(s, motor(450), [mem("Ayah", 20)], ctx({ now: now0 + 90000 })); assert.equal(r.action, null);       // < 2 menit
  r = theftEvaluate(s, motor(305), [mem("Ayah", 20)], ctx({ now: now0 + 200000 })); assert.equal(r.action, null);                         // tidak terus menjauh
  r = theftEvaluate(s, motor(450), [mem("Ayah", 20)], ctx({ now: now0 + 200000 })); assert.equal(r.action, "update");
});
test("theft: keluarga ikut bergerak bersama motor (<= 80 m) => AMAN, tanpa SOS", () => {
  let r = theftEvaluate(null, motor(0), [mem("Ibu", 10)], ctx());
  r = theftEvaluate(r.state, motor(400), [mem("Ibu", 410)], ctx({ now: now0 + 60000 })); assert.equal(r.action, null); assert.equal(r.state.active, null);
});
test("theft: HP anggota offline/basi tidak dihitung sebagai bukti; keluarga yang pergi (motor diam) tidak memicu", () => {
  let r = theftEvaluate(null, motor(0), [mem("Ayah", 10)], ctx());
  assert.equal(theftEvaluate(r.state, motor(300), [mem("Ayah", 20, { seenMs: now0 - 10 * 60000 })], ctx({ now: now0 + 60000 })).action, null);
  assert.equal(theftEvaluate(r.state, motor(0), [mem("Ayah", 500)], ctx({ now: now0 + 60000 })).action, null);          // motor tidak berpindah
});
test("theft: satu anggota jauh tapi anggota lain masih di sekitar motor => aman; mesin hidup melepas alarm; ack menahan update; kembali dekat = reset", () => {
  let r = theftEvaluate(null, motor(0), [mem("Ayah", 10), mem("Ibu", 5000)], ctx());
  assert.equal(theftEvaluate(r.state, motor(300), [mem("Ayah", 800), mem("Ibu", 330)], ctx({ now: now0 + 60000 })).action, null);   // Ibu ikut (<= 80 m dari motor)
  let a = theftEvaluate(r.state, motor(300), [mem("Ayah", 800), mem("Ibu", 5000)], ctx({ now: now0 + 60000 })); assert.equal(a.action, "alert");
  assert.equal(theftEvaluate(a.state, motor(900), [mem("Ayah", 800), mem("Ibu", 5000)], ctx({ now: now0 + 300000, acked: true })).action, null);
  assert.equal(theftEvaluate(a.state, motor(300), [mem("Ayah", 330)], ctx({ now: now0 + 200000 })).action, "reset");
  assert.equal(theftEvaluate(a.state, motor(300), [], ctx({ eligible: false, engineOn: true, now: now0 + 200000 })).action, "reset");
});

const G = await loadSet({ "gpsguard.mjs": ["gps-worker/gpsguard.js", []] }, "gpsguard.mjs"), { guardFix } = G;
const P = (dN, ms, o = {}) => ({ lat: -6.2 + dN / M, lng: 106.85, gpsMs: now0 + ms, satellites: 10, speed: 0, ...o });
test("gpsguard: 0,0 / satelit < 4 / waktu mundur ditolak", () => {
  const prev = P(0, 0);
  assert.equal(guardFix(prev, { lat: 0, lng: 0, gpsMs: now0 + 1000 }, false).action, "hold");
  assert.equal(guardFix(prev, P(5, 1000, { satellites: 3 }), false).reason, "few_sats");
  assert.equal(guardFix(prev, P(5, -5000), false).reason, "out_of_order");
});
test("gpsguard: spike (>140 km/jam atau >400 m < 5 dtk) ditahan; spike ke-3 berturut-turut diterima sebagai pindah nyata", () => {
  let prev = P(0, 0), g = guardFix(prev, P(1500, 20000), true); assert.equal(g.action, "hold"); assert.equal(g.reason, "spike");
  g = guardFix({ ...prev, spikeN: g.spikeN }, P(1500, 21000), true); assert.equal(g.action, "hold");
  g = guardFix({ ...prev, spikeN: g.spikeN }, P(1500, 22000), true); assert.equal(g.action, "accept"); assert.ok(g.relocated);
  assert.equal(guardFix(prev, P(450, 3000), true).reason, "spike");
});
test("gpsguard: parkir (mesin mati) < 15 m dikunci; saat melaju diperhalus EMA tanpa terpotong jauh", () => {
  const prev = P(0, 0), g = guardFix(prev, P(9, 10000), false); assert.equal(g.action, "pin"); assert.equal(g.lat, prev.lat);
  assert.equal(guardFix(prev, P(40, 10000), false).action, "accept");
  const m = guardFix(prev, P(100, 10000, { speed: 40 }), true); assert.ok(m.smoothed); assert.ok(m.lat > prev.lat + 60 / M && m.lat < prev.lat + 100 / M);
});

const F = await loadSet({ "gpsfilter.mjs": ["gps-worker/gpsfilter.js", []] }, "gpsfilter.mjs"), { GpsFilter } = F;
test("GpsFilter: sinyal kasar > 45 m setelah fix <= 25 m ditahan; lompatan > 400 m dalam < 5 dtk ditolak; satelit < 4 ditolak", () => {
  const f = GpsFilter.create({ defaultAcc: 12 }); const b = { lat: -6.2, lng: 106.85, ts: now0, acc: 8 };
  f.push(b); assert.equal(f.push({ ...b, ts: now0 + 10000, lat: -6.2 + 30 / M, acc: 60 }).rejected, "akurasi");
  assert.equal(f.push({ ...b, ts: now0 + 12000, lat: -6.2 + 600 / M, acc: 8 }).rejected, "lompatan");
  assert.equal(f.push({ ...b, ts: now0 + 30000, acc: 0, sats: 3 }).rejected, "akurasi");
});
