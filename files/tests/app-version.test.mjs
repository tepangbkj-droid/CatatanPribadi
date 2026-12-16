import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
test("versi index.html sama dengan sw.js", () => {
  assert.equal(read("index.html").match(/APP_VERSION\s*=\s*'([\d.]+)'/)[1], read("sw.js").match(/const VERSION = '([\d.]+)'/)[1]);
});
test("panel admin dimuat dan membaca status login yang sudah ada", () => {
  assert.ok(read("index.html").includes('src="admin-panel.js"')); assert.ok(read("admin-panel.js").includes("onAuth(window.__ckAuth)"));
});
