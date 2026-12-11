import test from "node:test"; import assert from "node:assert/strict";
import { loadSet } from "./helpers/set.mjs";
const A = await loadSet({ "avi.mjs": ["gps-worker/avi.js", []] }, "avi.mjs"), { muxMjpegAvi, jpegSize } = A;
export const jpeg = (w, h, tag = 0) => Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, tag, tag, 0xff, 0xd9]);
const rd = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24 >>> 0), fcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

test("jpegSize membaca lebar/tinggi dari SOF; bukan JPEG = null", () => {
  assert.deepEqual(jpegSize(jpeg(640, 360)), { w: 640, h: 360 }); assert.equal(jpegSize(Uint8Array.from([1, 2, 3, 4, 5])), null);
});
test("muxMjpegAvi: RIFF/AVI valid, jumlah frame, MJPG, idx1 menunjuk tepat ke tiap frame (termasuk frame berukuran ganjil)", () => {
  const frames = [jpeg(320, 180, 1), jpeg(320, 180, 2), jpeg(320, 180, 3), jpeg(320, 180, 4), jpeg(320, 180, 5), jpeg(320, 180, 6)];
  const r = muxMjpegAvi(frames, { fps: 2.5 }), b = r.bytes;
  assert.equal(fcc(b, 0), "RIFF"); assert.equal(fcc(b, 8), "AVI "); assert.equal(rd(b, 4) + 8, b.length);
  assert.equal(r.frames, 6); assert.equal(r.width, 320); assert.equal(r.height, 180);
  let s = ""; for (let i = 0; i < b.length - 3; i++) s += String.fromCharCode(b[i]); assert.ok(s.includes("MJPG")); assert.ok(s.includes("avih") && s.includes("strh") && s.includes("strf") && s.includes("movi") && s.includes("idx1"));
  const movi = s.indexOf("movi"), idx = s.indexOf("idx1"), n = rd(b, idx + 4) / 16; assert.equal(n, 6);
  for (let k = 0; k < n; k++) { const e = idx + 8 + 16 * k, off = rd(b, e + 8), size = rd(b, e + 12), pos = movi + off; assert.equal(fcc(b, pos), "00dc"); assert.equal(rd(b, pos + 4), size); assert.equal(b[pos + 8], 0xff); assert.equal(b[pos + 9], 0xd8); assert.equal(b[pos + 8 + size - 1], 0xd9); }
});
test("muxMjpegAvi: frame bukan JPEG / beda ukuran dibuang; tanpa frame sah = null; fps pecahan 2.5 -> durasi", () => {
  const r = muxMjpegAvi([jpeg(320, 180), Uint8Array.from([1, 2, 3]), jpeg(640, 360), jpeg(320, 180), jpeg(320, 180)], { fps: 2.5 });
  assert.equal(r.frames, 3); assert.equal(muxMjpegAvi([Uint8Array.from([1, 2])], {}), null); assert.equal(muxMjpegAvi([], {}), null);
  assert.equal(muxMjpegAvi(Array.from({ length: 10 }, (_, i) => jpeg(320, 180, i)), { fps: 2.5 }).durationSec, 4);
});
