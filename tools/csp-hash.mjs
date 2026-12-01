// Hitung ulang hash CSP untuk semua <script> inline di index.html.
//   node tools/csp-hash.mjs          -> tulis ulang meta CSP (hapus 'unsafe-inline' dari script-src)
//   node tools/csp-hash.mjs --check  -> hanya cek (exit 1 bila hash tidak cocok); cocok untuk CI
// WAJIB dijalankan setiap kali isi <script> inline di index.html berubah, kalau tidak skrip akan diblokir browser.
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const file = process.argv.find((a) => a.endsWith(".html")) || "index.html";
const check = process.argv.includes("--check");
let html = readFileSync(file, "utf8");
const hashes = [];
for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
  if (!m[1].trim()) continue;
  hashes.push("'sha256-" + createHash("sha256").update(m[1], "utf8").digest("base64") + "'");
}
const re = /(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/;
const mm = html.match(re);
if (!mm) { console.error("meta CSP tidak ditemukan"); process.exit(2); }
const next = mm[2].replace(/script-src([^;]*)/, (_, body) => {
  const keep = body.split(/\s+/).filter((t) => t && t !== "'unsafe-inline'" && !t.startsWith("'sha256-"));
  return "script-src " + keep.concat([...new Set(hashes)]).join(" ");
});
if (check) { if (next !== mm[2]) { console.error("CSP hash KEDALUWARSA: jalankan node tools/csp-hash.mjs"); process.exit(1); } console.log("CSP hash OK (" + hashes.length + " skrip inline)"); process.exit(0); }
html = html.replace(re, (_, a, _b, c) => a + next + c);
writeFileSync(file, html);
console.log("CSP diperbarui: " + hashes.length + " skrip inline di-hash; 'unsafe-inline' dihapus dari script-src");
