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
