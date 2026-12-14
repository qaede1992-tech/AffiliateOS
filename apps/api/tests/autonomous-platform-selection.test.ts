import assert from "node:assert/strict";
import test from "node:test";
import { autonomousCycleRunSchema, autonomousPlatformsQuerySchema } from "../src/http/validation.js";

test("autonomous preview accepts an Instagram-only platform query", () => {
  assert.deepEqual(autonomousPlatformsQuerySchema.parse({ platforms: "instagram" }), {
    platforms: ["instagram"]
  });
});

test("autonomous preview accepts both supported platforms", () => {
  assert.deepEqual(autonomousPlatformsQuerySchema.parse({ platforms: "instagram,tiktok" }), {
    platforms: ["instagram", "tiktok"]
  });
});

test("autonomous platform selection rejects unsupported or empty platform values", () => {
  assert.throws(() => autonomousPlatformsQuerySchema.parse({ platforms: "facebook" }));
  assert.throws(() => autonomousPlatformsQuerySchema.parse({ platforms: "" }));
  assert.throws(() => autonomousCycleRunSchema.parse({ platforms: ["instagram", "facebook"] }));
});
