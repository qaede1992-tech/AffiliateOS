import assert from "node:assert/strict";
import test from "node:test";
import { AutonomousCycleService } from "../../src/domain/autonomous-cycle.js";

test("autonomous cycle creates draft-only content when no media passes publication readiness", async () => {
  const product = { id: "draft-product", marketplaceId: "shopee", name: "Draft Product", status: "active" } as any;
  const candidate = { product, offers: [{ id: "draft-offer", productId: product.id }] } as any;
  let capturedInput: any;
  const execution: any = {
    previewSelection: async () => ({
      selected: [{ product, offerId: "draft-offer", score: 80, reasons: [] }],
      rejected: [],
      audit: []
    }),
    runOnce: async (input: any) => {
      capturedInput = input;
      return { selected: [], rejected: [], audit: [], outcomes: [], recoveredRunCount: 0 };
    }
  };
  const mediaDiscovery: any = {
    getPublicationReadinessSnapshot: async () => ({
      publishableMediaProductIds: [],
      publishableVideoProductIds: [],
      storedVideoProductIds: ["draft-product"],
      mediaReadinessScores: { "draft-product": 0 }
    }),
    discover: async () => ({ candidatesFound: 0, stored: [], skipped: [] }),
    listPublishableMediaProductIds: async () => [],
    listPublishableVideoProductIds: async () => []
  };
  const service = new AutonomousCycleService(
    { listCandidates: async () => [candidate] } as any,
    execution,
    undefined,
    undefined,
    undefined,
    undefined,
    mediaDiscovery
  );

  const result = await service.runOnce({
    platforms: ["tiktok"],
    policy: { minimumScore: 60, minimumDataConfidence: 35 }
  });

  assert.ok(result);
  assert.equal(capturedInput.draftOnly, true);
  assert.equal(capturedInput.policy.minimumScore, 55);
  assert.equal(capturedInput.policy.minimumDataConfidence, 25);
  assert.equal(capturedInput.publicationEnabled, false);
  assert.equal(capturedInput.scheduledAt, undefined);
  assert.equal(capturedInput.requirePublishableMedia, false);
  assert.equal(capturedInput.requirePublishableVideo, false);
  assert.deepEqual(capturedInput.publishableMediaProductIds, []);
  assert.deepEqual(capturedInput.publishableVideoProductIds, []);
});
