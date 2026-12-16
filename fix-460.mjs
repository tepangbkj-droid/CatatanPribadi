// Edit kecil pada file besar di repo (aman diulang). Berhenti bila jangkar tidak ditemukan.
import { readFileSync as r, writeFileSync as w } from "node:fs";
function edit(f, name, done, find, rep) {
  const s = r(f, "utf8");
  if (done && s.includes(done)) return;
  if (!(typeof find === "string" ? s.includes(find) : find.test(s))) throw new Error(`${f}: "${name}" tidak ditemukan`);
  w(f, s.replace(find, rep));
}
const E = "gps-worker/entry.js";
edit(E, "impor", "import { cctvEnabled, canCctv }", 'import { cctvEnabled } from "./admin-core.js";', 'import { cctvEnabled, canCctv } from "./admin-core.js";');
edit(E, "flags", "canAccessCctv", /if \(path === "\/api\/app-flags"\) return [^\n]*/, 'if (path === "/api/app-flags") { const on = await cctvEnabled(env); return jsonRes({ canAccessCctv: on, cctvPublicEnabled: on }, 200, env, req); }');
edit(E, "gerbang CCTV", "!(await canCctv(env, req))", /if \(req\.method === "GET" && (.*?) && !\(await cctvEnabled\(env\)\)\) return [^\n]*/, (_, re) => `if (req.method === "GET" && ${re} && !(await canCctv(env, req))) return jsonRes({ ok: false }, 403, env, req);`);
edit("index.html", "CCTV layar SOS", "if(window.__noCctv) return;", /function sosShowNearCctv\([^)]*\)\s*\{/, (m) => m + " if(window.__noCctv) return;");
const bump = (v) => (_, a, x, y, z) => `${a}${v || `${x}.${y}.${+z + 1}`}'`;
if (!r("index.html", "utf8").includes("APP_VERSION = '4.6.0'")) {
  edit("index.html", "versi", null, /(APP_VERSION\s*=\s*')(\d+)\.(\d+)\.(\d+)'/, bump("4.6.0"));
  edit("sw.js", "versi", null, /(const VERSION = ')(\d+)\.(\d+)\.(\d+)'/, bump("4.6.0"));
  edit("motor/sw.js", "versi", null, /(const VERSION = ')(\d+)\.(\d+)\.(\d+)'/, bump());
}
