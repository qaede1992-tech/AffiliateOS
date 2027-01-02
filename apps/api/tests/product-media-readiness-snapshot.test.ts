import assert from "node:assert/strict";
import test from "node:test";
import { ProductMediaDiscoveryRunner } from "../src/domain/product-media-discovery-runner.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";

test("publication readiness snapshot derives all gates from one batch asset read", async () => {
  let batchReads = 0;
  const identitySnapshot = { version: 1 as const, productName: "Product 1", externalProductId: "external-1", brand: null, model: null, sku: null, variant: null };
  const identitySnapshot2 = { version: 1 as const, productName: "Product 2", externalProductId: "external-2", brand: null, model: null, sku: null, variant: null };
  const verifiedVideo = {
    id: "asset-video", productId: "product-1", kind: "video", bucket: "private-media",
    objectKey: "products/product-1/video.mp4", mimeType: "video/mp4", byteSize: 1024,
    sha256: "a".repeat(64), sourceUrl: "https://media.example/video.mp4", sourcePublisher: "Publisher",
    rightsStatus: "verified", rightsBasis: "explicit_permission",
    rightsEvidenceUrl: "https://publisher.example/permission", rightsVerifiedAt: new Date().toISOString(),
    identityStatus: "verified", identityReviewedBy: "test-reviewer",
    identityReviewedAt: new Date().toISOString(),
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    productIdentitySnapshot: identitySnapshot,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
    createdAt: new Date().toISOString()
  };
  const unverifiedImage = {
    id: "asset-image", productId: "product-2", kind: "image", bucket: "private-media",
    objectKey: "products/product-2/image.jpg", mimeType: "image/jpeg", byteSize: 512,
    sha256: "b".repeat(64), sourceUrl: "https://media.example/image.jpg", sourcePublisher: "Publisher",
    rightsStatus: "unverified", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
    identityStatus: "verified", identityReviewedBy: "test-reviewer",
    identityReviewedAt: new Date().toISOString(),
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    productIdentitySnapshot: identitySnapshot2,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot2),
    createdAt: new Date().toISOString()
  };
  const assets = {
    async listByProducts(ids: string[]) {
      batchReads += 1;
      assert.deepEqual(ids, ["product-1", "product-2"]);
      return [verifiedVideo, unverifiedImage] as never;
    },
    async listByProduct() { throw new Error("per-product fallback should not run"); },
    async getCurrentProductIdentitySnapshots(ids: string[]) {
      assert.deepEqual(ids, ["product-1", "product-2"]);
      return [
        { productId: "product-1", snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) },
        { productId: "product-2", snapshot: identitySnapshot2, hash: hashProductMediaIdentitySnapshot(identitySnapshot2) }
      ];
    }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "private-media" } as never,
    assets as never,
    {} as never
  );

  const snapshot = await runner.getPublicationReadinessSnapshot(
    ["product-1", "product-2", "product-1"],
    ["instagram"]
  );

  assert.equal(batchReads, 1);
  assert.deepEqual(snapshot.publishableMediaProductIds, ["product-1", "product-2"]);
  assert.deepEqual(snapshot.publishableVideoProductIds, ["product-1"]);
  assert.deepEqual(snapshot.storedVideoProductIds, ["product-1"]);
  assert.ok(snapshot.mediaReadinessScores["product-1"] > 0);
  assert.ok(snapshot.mediaReadinessScores["product-2"] > 0);
});
