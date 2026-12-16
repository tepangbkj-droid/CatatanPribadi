import test from "node:test"; import assert from "node:assert/strict";
import { canCctv } from "../gps-worker/admin-core.js";
const env = (flag, grant) => ({ DB: { prepare: (q) => ({ first: async () => q.includes("key IN") ? { value: flag } : grant, bind() { return this; } }) } });
const req = { headers: new Headers() };
test("publik mati: non-admin ditolak, admin berizin tetap bisa", async () => {
  assert.equal(await canCctv(env("0", null), req), false);
  assert.equal(await canCctv(env("0", { 1: 1 }), req), true);
  assert.equal(await canCctv(env("1", null), req), true);
});
