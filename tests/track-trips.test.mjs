import test from "node:test"; import assert from "node:assert/strict";
import { loadSet, STUB_SECURITY } from "./helpers/set.mjs";
const M = await loadSet({ "security.mjs": STUB_SECURITY, "track.mjs": ["gps-worker/track.js", [['"./security.js"', '"./security.mjs"']]] }, "track.mjs");
const { rideDistance } = M, T0 = 1_800_000_000_000, M_LAT = 111320;
const mk = (n, stepM, o = {}) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * 20000, lat: -6.2 + (i * stepM) / M_LAT, lng: 106.85, speedKmh: 30, sat: 12, ...o }));
test("jarak sesi dihitung walau acc=0 (tidak ada syarat acc di rideDistance); 30 titik x 100 m ~ 2.9 km", () => {
  const r = rideDistance(mk(30, 100)); assert.ok(r.distM > 2800 && r.distM < 3000, String(r.distM)); assert.ok(r.route.length >= 2);
});
test("titik dengan satelit < 5 dibuang", () => { assert.equal(rideDistance(mk(30, 100, { sat: 3 })).distM, 0); });
test("merayap di kemacetan (6 km/jam, 5 m per titik) TETAP terakumulasi lewat titik jangkar (dulu hilang semua)", () => {
  const r = rideDistance(mk(40, 5, { speedKmh: 6 })); assert.ok(r.distM > 170 && r.distM <= 196, String(r.distM));
});
test("diam / drift: wander < 25 m pada kecepatan 0-2 km/jam tidak menambah jarak", () => {
  const p = Array.from({ length: 60 }, (_, i) => ({ t: T0 + i * 10000, lat: -6.2 + ((i % 2 ? 6 : -6)) / M_LAT, lng: 106.85 + ((i % 3) - 1) * 5 / 111320, speedKmh: i % 4 === 0 ? 2 : 0, sat: 10 }));
  assert.equal(rideDistance(p).distM, 0);
});
test("kecepatan terlapor > 140 km/jam dibuang; GPS jump > 500 m dalam < 5 dtk dibuang", () => {
  const a = mk(10, 100); a[4] = { ...a[4], speedKmh: 190 }; const ra = rideDistance(a); assert.ok(ra.distM < 1000 && ra.distM > 700, String(ra.distM));
  const b = mk(10, 100).map((q, i) => ({ ...q, t: T0 + i * 2000 })); b[5] = { ...b[5], lat: b[5].lat + 0.006 };      // ~670 m dalam 2 dtk
  const rb = rideDistance(b); assert.ok(rb.distM < 1200, String(rb.distM));
});
test("titik tidak berurutan (t lebih lama) tidak menambah jarak maupun membuat jarak mundur", () => {
  const a = mk(10, 100), b = a.slice(); b.splice(5, 0, { ...a[2], t: a[2].t + 1 }); b.sort((x, y) => x.t - y.t);
  assert.ok(Math.abs(rideDistance(b).distM - rideDistance(a).distM) < 300);
});
test("lompatan > 140 km/jam implikasi dibuang", () => {
  const p = mk(10, 100); p[5] = { ...p[5], lat: p[5].lat + 0.5 };   // ~55 km dalam 20 dtk
  const r = rideDistance(p); assert.ok(r.distM < 1200, String(r.distM));
});
test("tanpa data satelit (sumber lama) tetap diterima", () => { assert.ok(rideDistance(mk(20, 100, { sat: undefined })).distM > 1800); });
