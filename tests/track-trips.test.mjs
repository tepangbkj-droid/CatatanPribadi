import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY } from "./helpers/set.mjs";
const M = await loadSet({ "security.mjs": STUB_SECURITY, "track.mjs": ["gps-worker/track.js", [['"./security.js"', '"./security.mjs"']]] }, "track.mjs");
const { rideDistance } = M, T0 = 1_800_000_000_000, M_LAT = 111320;
const mk = (n, stepM, o = {}) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * 20000, lat: -6.2 + (i * stepM) / M_LAT, lng: 106.85, speedKmh: 30, sat: 12, ...o }));
test("jarak sesi dihitung walau acc=0 (tidak ada syarat acc di rideDistance); 30 titik x 100 m ~ 2.9 km", () => {
  const r = rideDistance(mk(30, 100)); assert.ok(r.distM > 2800 && r.distM < 3000, String(r.distM)); assert.ok(r.route.length >= 2);
});
test("titik dengan satelit < 5 dibuang", () => { assert.equal(rideDistance(mk(30, 100, { sat: 3 })).distM, 0); });
test("langkah < 15 m (geseran sinyal) tidak menambah jarak", () => { assert.equal(rideDistance(mk(30, 8, { speedKmh: 6 })).distM, 0); });
test("lompatan > 140 km/jam implikasi dibuang", () => {
  const p = mk(10, 100); p[5] = { ...p[5], lat: p[5].lat + 0.5 };   // ~55 km dalam 20 dtk
  const r = rideDistance(p); assert.ok(r.distM < 1200, String(r.distM));
});
test("tanpa data satelit (sumber lama) tetap diterima", () => { assert.ok(rideDistance(mk(20, 100, { sat: undefined })).distM > 1800); });
