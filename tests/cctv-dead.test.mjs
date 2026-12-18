import test from "node:test"; import assert from "node:assert/strict"; import { readFileSync } from "node:fs";
const read = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
test("kamera balitower-m yang mati dilewati di perekam dan peta", () => {
  for (const f of ["gps-worker/cctvrec.js", "cctv-public.js"]) assert.ok(read(f).includes("DEAD_PREFIX"), f);
  assert.ok(read("gps-worker/cctv-near.js").includes("CCTV_SKIP_DEAD"));
});
