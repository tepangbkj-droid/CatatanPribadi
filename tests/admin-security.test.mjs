import test from "node:test"; import assert from "node:assert/strict";
import * as C from "../gps-worker/admin-core.js";
test("hanya email admin", () => { assert.ok(C.isAdminEmail("Tebbyiliansyah29@gmail.com")); assert.ok(!C.isAdminEmail("lain@gmail.com")); });
test("TOTP RFC 6238, toleransi dan anti pakai ulang", async () => {
  const s = C.b32enc(new TextEncoder().encode("12345678901234567890"));
  assert.equal(await C.totp(s, 1), "287082");
  assert.equal(await C.verifyTotp(s, "287082", 59000), 1);
  assert.equal(await C.verifyTotp(s, "287082", 59000, 1), 0);
  assert.equal(await C.verifyTotp(s, "287082", 200000), 0);
});
test("vault token terikat sesi dan kedaluwarsa", async () => {
  const t = await C.makeToken("k", "a", 0);
  assert.ok(await C.checkToken("k", "a", t, 1)); assert.ok(!(await C.checkToken("k", "b", t, 1))); assert.ok(!(await C.checkToken("k", "a", t, 16 * 60000)));
});
test("saklar CCTV", async () => {
  const env = (v) => ({ DB: { prepare: () => ({ first: async () => v }) } });
  assert.equal(await C.cctvEnabled(env({ value: "0" })), false); assert.equal(await C.cctvEnabled(env(null)), true);
});
