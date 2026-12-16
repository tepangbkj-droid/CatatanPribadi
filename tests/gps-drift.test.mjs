import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY } from "./helpers/set.mjs";
const M = await loadSet({ "security.mjs": STUB_SECURITY, "track.mjs": ["gps-worker/track.js", [['"./security.js"', '"./security.mjs"']]] }, "track.mjs");
const T0 = 1_800_000_000_000, D = 111320;
const mk = (n, stepM, speedKmh, dtS = 20) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * dtS * 1000, lat: -6.2 + (i * stepM) / D, lng: 106.85, speedKmh, sat: 8 }));
test("parkir: drift 60 m pada 1 km/jam = 0 m", () => {
  const p = mk(200, 0, 1).map((q, i) => ({ ...q, lat: q.lat + (i % 2) * 60 / D }));
  assert.equal(M.rideDistance(p).distM, 0);
});
test("bolak-balik < 15 m saat bergerak = 0 m", () => {
  const p = mk(60, 0, 10).map((q, i) => ({ ...q, lat: q.lat + (i % 2) * 12 / D }));
  assert.equal(M.rideDistance(p).distM, 0);
});
test("jeda paket > 120 dtk tidak menambah jarak", () => { assert.equal(M.rideDistance(mk(10, 500, 30, 180)).distM, 0); });
