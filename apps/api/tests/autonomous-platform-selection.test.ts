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

test("cycle run can include completed opportunities and target only selected product IDs", () => {
  assert.deepEqual(
    autonomousCycleRunSchema.parse({
      platforms: ["instagram"],
      includeCompletedOpportunities: true,
      productIds: ["0b463014-d506-45e6-99b9-2ec8eaa1f7f6"],
      idempotencyNamespace: "autonomous-cycle:1996525"
    }),
    {
      platforms: ["instagram"],
      productIds: ["0b463014-d506-45e6-99b9-2ec8eaa1f7f6"],
      idempotencyNamespace: "autonomous-cycle:1996525",
      excludeCompletedOpportunities: false
    }
  );
});

test("autonomous platform selection rejects unsupported or empty platform values", () => {
  assert.throws(() => autonomousPlatformsQuerySchema.parse({ platforms: "facebook" }));
  assert.throws(() => autonomousPlatformsQuerySchema.parse({ platforms: "" }));
  assert.throws(() => autonomousCycleRunSchema.parse({ platforms: ["instagram", "facebook"] }));
});


test("autonomous preview can explicitly include completed opportunities for diagnostics", () => {
  assert.deepEqual(autonomousPlatformsQuerySchema.parse({
    platforms: "instagram",
    includeCompletedOpportunities: "true"
  }), {
    platforms: ["instagram"],
    excludeCompletedOpportunities: false
  });
});

test("autonomous preview excludes completed opportunities by default", () => {
  assert.deepEqual(autonomousPlatformsQuerySchema.parse({ platforms: "instagram" }), {
    platforms: ["instagram"]
  });
});

test("autonomous preview can explicitly retain completed-opportunity exclusion", () => {
  assert.deepEqual(autonomousPlatformsQuerySchema.parse({
    platforms: "instagram",
    includeCompletedOpportunities: "false"
  }), {
    platforms: ["instagram"],
    excludeCompletedOpportunities: true
  });
});
