// Membuat gps-worker/cctv-geo.json dari cctv-data.json: HANYA id, nama, lat/lon kamera yang layak dipantau.
// Tanpa URL stream / token (itu tetap di cctv-data.json di sisi aplikasi). Jalankan ulang setiap cctv-data.json berubah:
//   node tools/build-cctv-geo.mjs
// Dibuang: koordinat perkiraan (f & 1), offline (s === '1'), tautan portal (k === 'p').
import { readFileSync, writeFileSync } from "node:fs";
const d = JSON.parse(readFileSync(new URL("../cctv-data.json", import.meta.url), "utf8"));
const out = { v: 1, i: [], t: [], la: [], ln: [] };
for (let x = 0; x < d.count; x++) {
  if ((d.f[x] & 1) !== 0 || String(d.s[x]) === "1" || d.k[x] === "p") continue;
  out.i.push(d.i[x]);
  out.t.push(String(d.t[x] || "").replace(/\s+/g, " ").trim().slice(0, 40));
  out.la.push(Math.round(d.la[x] * 1e5));       // derajat * 1e5 (~1 m)
  out.ln.push(Math.round(d.ln[x] * 1e5));
}
out.n = out.i.length;
const s = JSON.stringify(out);
writeFileSync(new URL("../gps-worker/cctv-geo.json", import.meta.url), s);
console.log(`cctv-geo.json: ${out.n} kamera, ${(s.length / 1024).toFixed(0)} KB`);

// cctv-streams.json: alamat stream HANYA untuk kamera di atas yang bisa direkam Worker (HLS .m3u8 publik atau rute proxy internal /api/proxy/cctv/...).
// Dibuang: URL ber-token / kedaluwarsa (token=, sig=, expires, jwt), jenis non-HLS (YouTube, MP4, ZoneMinder, embed). Dipakai gps-worker/cctvrec.js.
const keep = new Set(out.i), streams = { v: 1, i: [], u: [] };
for (let x = 0; x < d.count; x++) {
  if (!keep.has(d.i[x])) continue;
  const u = String(d.u[x] || ""), k = d.k[x];
  if ((k !== "h" && k !== "a") || !u) continue;
  if (/token=|[?&]t=|jwt|sig=|expires/i.test(u)) continue;
  if (!(u.startsWith("/api/proxy/cctv") || /^https?:\/\/[^?]+\.m3u8(\?|$)/i.test(u))) continue;
  streams.i.push(d.i[x]); streams.u.push(u);
}
streams.n = streams.i.length;
const ss = JSON.stringify(streams);
writeFileSync(new URL("../gps-worker/cctv-streams.json", import.meta.url), ss);
console.log(`cctv-streams.json: ${streams.n} stream, ${(ss.length / 1024).toFixed(0)} KB`);
