import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY, STUB_INDEX } from "./helpers/set.mjs";
const M = await loadSet({ "security.mjs": STUB_SECURITY, "index.mjs": STUB_INDEX, "engine.mjs": ["gps-worker/engine.js", [['"./security.js"', '"./security.mjs"'], ['"./index.js"', '"./index.mjs"']]] }, "engine.mjs");
const { engineEval, engineLabel, trustedFromRows, isTrustedName } = M;
const T0 = 1_800_000_000_000;
const st = (o) => ({ online: true, acc: false, voltageV: 14.1, ageSec: 10, lastSeenMs: T0, ...o });
test("kasus lapangan: ACC mati + Aki 14.1 V segar => mesin HIDUP, dan label jujur", () => {
  const r = engineEval(null, st({}), T0); assert.equal(r.next.running, true); assert.equal(r.transition, "on"); assert.equal(r.next.reason, "charging");
  assert.equal(r.next.engineSince, T0);          // cap waktu telemetri => sessionId deterministik
  assert.equal(engineLabel(st({}), { running: true }), "ACC Mati · Charging 14.1 V");
});
test("ACC=1 menyalakan mesin walau tegangan tak terbaca", () => assert.equal(engineEval(null, st({ acc: true, voltageV: null }), T0).next.running, true));
test("tegangan 13.5 V tapi data > 90 dtk (masih <= 180) TIDAK menyalakan", () => assert.equal(engineEval(null, st({ ageSec: 120 }), T0).next.running, false));
test("histeresis mati: tetap hidup sampai acc!==1 dan < 12.8 V bertahan >= 60 dtk", () => {
  let r = engineEval(null, st({}), T0); let p = r.next;
  r = engineEval(p, st({ voltageV: 12.5 }), T0 + 1000); assert.equal(r.next.running, true); assert.equal(r.next.reason, "off_pending"); p = r.next;
  r = engineEval(p, st({ voltageV: 12.4 }), T0 + 30_000); assert.equal(r.next.running, true); p = r.next;
  r = engineEval(p, st({ voltageV: 12.4 }), T0 + 61_100); assert.equal(r.next.running, false); assert.equal(r.transition, "off"); assert.equal(r.endedAt, T0 + 1000);
});
test("idle/Stop&Start: tegangan turun sebentar lalu pulih => tidak mati (kandidat dibatalkan)", () => {
  let p = engineEval(null, st({}), T0).next;
  p = engineEval(p, st({ voltageV: 12.0 }), T0 + 5000).next; assert.ok(p.engineOffCandidateSince > 0);
  const r = engineEval(p, st({ voltageV: 13.0 }), T0 + 40_000); assert.equal(r.next.running, true); assert.equal(r.next.engineOffCandidateSince, 0);   // 12.9-13.4 = pita tahan
});
test("pita tahan 12.8-13.2 V tidak menyalakan mesin yang mati", () => assert.equal(engineEval(null, st({ voltageV: 13.1 }), T0).next.running, false));
test("telemetri basi/offline: tidak menebak, status ditahan, ditutup setelah 15 menit", () => {
  let p = engineEval(null, st({}), T0).next;
  let r = engineEval(p, { online: false, ageSec: 400 }, T0 + 5 * 60000); assert.equal(r.next.running, true); assert.equal(r.next.reason, "stale_hold");
  r = engineEval(p, { online: false, ageSec: 2000 }, T0 + 16 * 60000); assert.equal(r.next.running, false); assert.equal(r.transition, "off"); assert.equal(r.next.reason, "stale_timeout");
  assert.equal(engineEval(null, { online: false }, T0).next.running, false);       // offline tanpa riwayat: tidak pernah menebak hidup
});
test("naik KRL/LRT saat motor diam: tegangan 12.6 V, ACC mati => engineRunning tetap false", () => assert.equal(engineEval(null, st({ voltageV: 12.6, ageSec: 5 }), T0).next.running, false));
test("pendamping tepercaya: allowlist, umur <= 120 dtk, akurasi <= 60 m, jarak <= 120 m", () => {
  const list = ["tebby iliansyah", "shintya choerunisa"], now = T0, base = { lat: -6.1877, lng: 106.8736 };
  const row = (o) => ({ name: "Tebby Iliansyah", lat: base.lat + 0.0005, lng: base.lng, accuracy: 20, last_seen_at: now - 30_000, ...o });
  assert.equal(trustedFromRows([row({})], base.lat, base.lng, now, list).ok, true);
  assert.equal(trustedFromRows([row({ name: "Orang Lain" })], base.lat, base.lng, now, list).ok, false);
  assert.equal(trustedFromRows([row({ last_seen_at: now - 200_000 })], base.lat, base.lng, now, list).ok, false);
  assert.equal(trustedFromRows([row({ accuracy: 90 })], base.lat, base.lng, now, list).ok, false);
  assert.equal(trustedFromRows([row({ accuracy: null })], base.lat, base.lng, now, list).ok, false);
  assert.equal(trustedFromRows([row({ lat: base.lat + 0.005 })], base.lat, base.lng, now, list).ok, false);          // ~550 m
  assert.ok(isTrustedName("Shintya Choerunisa", list));
});
