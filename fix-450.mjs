// Mengedit index.html & sw.js di repo (aman diulang). Gagal keras bila jangkar tidak ditemukan.
import { readFileSync as r, writeFileSync as w } from "node:fs";
const V = "4.5.0";
function edit(file, list) {
  let s = r(file, "utf8");
  for (const [name, done, find, rep] of list) {
    if (done && s.includes(done)) continue;
    if (!(typeof find === "string" ? s.includes(find) : find.test(s))) throw new Error(`${file}: jangkar "${name}" tidak ditemukan`);
    s = s.replace(find, rep);
  }
  w(file, s);
}
const EV = "window.__ckAuth={user:u, base:GPS_WORKER_URL||''}; window.dispatchEvent(new CustomEvent('ck-auth',{detail:window.__ckAuth})); ";
const hasEvent = r("index.html", "utf8").includes("new CustomEvent('ck-auth'");
edit("index.html", [
  ["versi", null, /APP_VERSION\s*=\s*'[\d.]+'/, `APP_VERSION = '${V}'`],
  ["auth", "window.__ckAuth=", hasEvent ? /window\.dispatchEvent\(new CustomEvent\('ck-auth'.*?\}\)\); / : /onIdTokenChanged\(auth, async \(u\)=>\{ /, (m) => hasEvent ? EV : m + EV],
  ["skrip admin", 'src="admin-panel.js"', '<script src="cctv-public.js"></script>', '<script src="cctv-public.js"></script>\n<script src="admin-panel.js"></script>'],
  ["skrip simulasi", 'src="sim-panel.js"', '<script src="admin-panel.js"></script>', '<script src="sim-panel.js"></script>\n<script src="admin-panel.js"></script>'],
  ["slot admin", 'id="adminVaultSlot"', /id="btnAdminLogout">[^<]*<\/button>\s*<\/div>/, (m) => m + '\n      <div id="adminVaultSlot"></div>'],
  ["cek pembaruan", "reg.update(); // manual", "if(manual) showToast(`Kamu sudah", "if(manual){ const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); // manual\n    }\n    if(manual) showToast(`Kamu sudah"],
  ["langsung perbarui", "if(manual) await applyUpdate();", "showUpdateBanner(m[1]);\n", "showUpdateBanner(m[1]);\n      if(manual) await applyUpdate();\n"],
]);
edit("sw.js", [
  ["versi", null, /const VERSION = '[\d.]+'/, `const VERSION = '${V}'`],
  ["nama cache", null, /const CACHE_NAME = '[^']+' \+ VERSION/, "const CACHE_NAME = 'catatanpribadi-v' + VERSION"],
  ["hapus cache lama", "/^(buku-kas-shell-|catatanpribadi-)/", "k.startsWith('buku-kas-shell-') &&", "/^(buku-kas-shell-|catatanpribadi-)/.test(k) &&"],
  ["shell admin", "'./admin-panel.js'", "'./cctv-public.js', ", "'./cctv-public.js', './admin-panel.js', "],
  ["shell simulasi", "'./sim-panel.js'", "'./admin-panel.js', ", "'./admin-panel.js', './sim-panel.js', "],
]);
console.log("index.html & sw.js -> v" + V);
