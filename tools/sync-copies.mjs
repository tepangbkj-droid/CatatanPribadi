// Menyelaraskan salinan file turunan supaya tidak melenceng. Jalankan: node tools/sync-copies.mjs   (cek saja: --check)
//   traffic-layer.js        -> gps-worker/traffic-layer.js        (salinan identik)
//   gps-filter.js           -> gps-worker/gpsfilter.js            (versi ESM untuk Worker)
//   cctv-data.json          -> gps-worker/cctv-geo.json           (lewat tools/build-cctv-geo.mjs)
//   djka-stations.json      -> gps-worker/djka-stations.json      (salinan identik; katalog 20 CCTV Stasiun DJKA)
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
const root = new URL("../", import.meta.url), P = (f) => new URL(f, root);
const check = process.argv.includes("--check");
let bad = 0;
function put(dst, content, label) {
  const old = existsSync(P(dst)) ? readFileSync(P(dst), typeof content === "string" ? "utf8" : undefined) : null;
  const same = old !== null && (typeof content === "string" ? old === content : Buffer.compare(old, content) === 0);
  if (same) { console.log("sama   ", dst); return; }
  if (check) { console.log("BEDA   ", dst, label || ""); bad++; return; }
  writeFileSync(P(dst), content); console.log("ditulis", dst);
}
put("gps-worker/traffic-layer.js", readFileSync(P("traffic-layer.js"), "utf8"));
put("gps-worker/djka-stations.json", readFileSync(P("djka-stations.json")));
const gf = readFileSync(P("gps-filter.js"), "utf8").replace("})(window);", "})(globalThis);");
put("gps-worker/gpsfilter.js", "// DIHASILKAN dari gps-filter.js oleh tools/sync-copies.mjs. Jangan diedit langsung.\n" + gf + "\nexport const GpsFilter = globalThis.GpsFilter;\n");
if (!check) execFileSync(process.execPath, [new URL("./build-cctv-geo.mjs", import.meta.url).pathname], { stdio: "inherit" });
// native/www/index.html adalah halaman pembungkus APK (BUKAN salinan web): sengaja tidak disentuh.
if (check && bad) { console.error(bad + " berkas tidak sinkron. Jalankan: node tools/sync-copies.mjs"); process.exit(1); }
