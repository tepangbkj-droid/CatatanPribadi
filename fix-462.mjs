import { readFileSync as r, writeFileSync as w } from "node:fs";
function edit(f, done, find, rep) {
  const s = r(f, "utf8");
  if (s.includes(done)) return;
  if (!(typeof find === "string" ? s.includes(find) : find.test(s))) throw new Error(`${f}: jangkar untuk "${done}" tidak ditemukan`);
  w(f, s.replace(find, rep));
}
const RU = "https://maps.mail.ru/osm/tools/overpass/api/interpreter";
// lampu merah tidak boleh ikut terblokir saat CCTV publik dimatikan
edit("gps-worker/entry.js", "cctv(?!-points)", "(cctv|djka|", "(cctv(?!-points)|djka|");
edit("gps-worker/entry.js", RU, '"https://overpass.private.coffee/api/interpreter",', `"https://overpass.private.coffee/api/interpreter",\n  "${RU}",`);
edit("index.html", "https://maps.mail.ru ", "https://overpass.private.coffee ", "https://overpass.private.coffee https://maps.mail.ru ");
edit("index.html", RU, /(const OVP_URLS = \[[^\]]*)\]/, `$1, '${RU}']`);
edit("index.html", "OVP_LS_TTL = 24*60*60*1000", "OVP_LS_TTL = 2*60*60*1000", "OVP_LS_TTL = 24*60*60*1000");
edit("index.html", "if(window.__noCctv) return; /*cam*/", /function mkDrawCctv\([^)]*\)\s*\{/, (m) => m + " if(window.__noCctv) return; /*cam*/");
// Balitower 403: jangan ulangi 5 menit, tampilkan tautan portal resmi
edit("cctv-public.js", "cam.blocked", "if (cam.resolved) return Promise.resolve(cam.resolved);", "if (cam.resolved) return Promise.resolve(cam.resolved);\n    if (cam.blocked && cam.blocked.until > Date.now()) return Promise.resolve(cam.blocked.r);");
edit("cctv-public.js", "cam.blocked = {", "else r.reason = (cam.relPath || hostOf(cam.streamUrl)) + ' → ' + r.reason;", "else { r.reason = (cam.relPath || hostOf(cam.streamUrl)) + ' → ' + r.reason; if (/403/.test(r.reason)) cam.blocked = { until: Date.now() + 300000, r: r }; }");
edit("cctv-public.js", "cpvPortal(stage", /function message\(stage, title, hint, spinner\)\s*\{/, (m) => `function cpvPortal(stage, text) {
    if (!/403|tidak dapat|memblokir|ditolak/i.test(text) || stage.querySelector('.cpv-portal')) return;
    var a = document.createElement('a'); a.className = 'cpv-portal'; a.href = 'https://jakcctv.jakarta.go.id'; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = 'Buka portal resmi JakCCTV';
    a.style.cssText = 'position:absolute;left:50%;bottom:10px;transform:translateX(-50%);z-index:5;padding:8px 14px;border-radius:99px;background:#2563eb;color:#fff;white-space:nowrap';
    stage.appendChild(a);
  }
  ${m} setTimeout(function () { cpvPortal(stage, title + ' ' + hint); }, 0);`);
