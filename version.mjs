import { readFileSync as r, writeFileSync as w } from "node:fs";
for (const [f, re] of [["index.html", /(APP_VERSION\s*=\s*')[\d.]+'/], ["sw.js", /(const VERSION = ')[\d.]+'/], ["motor/sw.js", /(const VERSION = ')[\d.]+'/]]) {
  const s = r(f, "utf8"); if (!re.test(s)) throw new Error(f + ": versi tidak ditemukan");
  w(f, s.replace(re, "$14.6.2'"));
}
