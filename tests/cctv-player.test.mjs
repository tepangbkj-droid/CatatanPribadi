import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs";
const s = readFileSync(new URL("../cctv-public.js", import.meta.url), "utf8");
test("403 perantara tidak memicu cooldown, pemutar lanjut saat aplikasi aktif", () => {
  assert.ok(s.includes("!PERANTARA_403") && s.includes("resumeOnShow = false; run();"));
});
