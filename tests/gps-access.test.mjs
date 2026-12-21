import test from "node:test"; import assert from "node:assert/strict";
import { isAdminEmail } from "../gps-worker/admin-core.js";
const decide = (email, status) => (isAdminEmail(email) || status === "approved") ? { allowed: true } : { allowed: false, status: status || "pending" };
test("keputusan akses GPS", () => {
  assert.ok(decide("tebbyiliansyah29@gmail.com", "rejected").allowed); assert.ok(decide("a@b.c", "approved").allowed);
  assert.equal(decide("a@b.c", undefined).status, "pending"); assert.equal(decide("a@b.c", "rejected").allowed, false);
});
