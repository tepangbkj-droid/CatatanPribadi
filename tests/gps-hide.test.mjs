import test from "node:test"; import assert from "node:assert/strict"; import { gpsPublicEnabled } from "../gps-worker/admin-core.js";
const env = (v) => ({ DB: { prepare: () => ({ first: async () => v }) } });
test("saklar GPS kendaraan", async () => {
  assert.equal(await gpsPublicEnabled(env({ value: "0" })), false);
  assert.equal(await gpsPublicEnabled(env({ value: "1" })), true);
  assert.equal(await gpsPublicEnabled(env(null)), true);
});
