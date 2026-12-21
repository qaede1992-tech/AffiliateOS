import assert from "node:assert/strict";
import test from "node:test";
import type { MediaAsset } from "../../src/domain/media-asset.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../../src/domain/product-media-ingestion.js";
import { assertProductMediaRightsForPublication } from "../../src/domain/product-media-publication-rights.js";

const productId = "33333333-3333-4333-8333-333333333333";
const media: MediaAsset = {
  id: "22222222-2222-4222-8222-222222222222",
  contentId: "11111111-1111-4111-8111-111111111111",
  kind: "video",
  source: "object-storage",
  reference: `affiliate-media/products/${productId}/video.mp4`,
  mimeType: "video/mp4",
  byteSize: 123,
  createdAt: "2026-11-02T00:00:00.000Z",
  updatedAt: "2026-11-02T00:00:00.000Z"
};
const verified: ProductMediaAsset = {
  id: "44444444-4444-4444-8444-444444444444",
  productId,
  kind: "video",
  bucket: "affiliate-media",
  objectKey: `products/${productId}/video.mp4`,
  mimeType: "video/mp4",
  byteSize: 123,
  sha256: "a".repeat(64),
  sourceUrl: "https://cdn.example.test/video.mp4",
  sourcePublisher: "Verified publisher",
  rightsStatus: "verified",
  rightsBasis: "explicit_permission",
  identityStatus: "verified",
  identityReviewedBy: "admin-1",
  identityReviewedAt: "2026-11-02T00:00:00.000Z",
  identityReviewReason: "Confirmed against the selected product listing.",
  rightsEvidenceUrl: "https://publisher.example.test/permission",
  rightsVerifiedAt: "2020-01-01T00:00:00.000Z",
  createdAt: "2026-11-02T00:00:00.000Z"
};

const repository = (...assets: ProductMediaAsset[]): ProductMediaAssetRepository => ({
  async findByProductAndHash() { return undefined; },
  async listByProduct(id) { return assets.filter((asset) => asset.productId === id); },
  async listByProducts(ids) { return assets.filter((asset) => ids.includes(asset.productId)); },
  async save(asset) { return asset; }
});

test("allows product-scoped media only when the exact stored object has verified identity and current usage rights", async () => {
  await assert.doesNotReject(assertProductMediaRightsForPublication([media], [productId], repository(verified)));
});

test("blocks product media when the provenance repository is unavailable", async () => {
  await assert.rejects(
    assertProductMediaRightsForPublication([media], [productId]),
    /provenance repository is unavailable/
  );
});

test("blocks missing, revoked, malformed, or unsupported usage-rights evidence", async () => {
  for (const asset of [
    { ...verified, rightsStatus: "unverified" as const, rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null },
    { ...verified, rightsStatus: "revoked" as const, rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null },
    { ...verified, rightsEvidenceUrl: "http://publisher.example.test/permission" },
    { ...verified, sourcePublisher: "   " },
    { ...verified, rightsVerifiedAt: "not-a-date" }
  ]) {
    await assert.rejects(
      assertProductMediaRightsForPublication([media], [productId], repository(asset)),
      /media-use authorization is missing or invalid/
    );
  }
});

test("blocks product media when identity is pending, rejected, or not required", async () => {
  for (const asset of [
    { ...verified, identityStatus: "pending" as const },
    { ...verified, identityStatus: "rejected" as const },
    { ...verified, identityStatus: "not_required" as const }
  ]) {
    await assert.rejects(
      assertProductMediaRightsForPublication([media], [productId], repository(asset)),
      /product identity is not verified/
    );
  }
});

test("requires a human audit for AI-edited product image derivatives", async () => {
  const derivative = {
    ...verified,
    sourceProvider: "openai",
    sourceUrl: "generated:openai-image-edit:job-1"
  };
  await assert.rejects(
    assertProductMediaRightsForPublication([media], [productId], repository({
      ...derivative, identityReviewedBy: null, identityReviewedAt: null, identityReviewReason: null
    })),
    /product identity is not verified/
  );
  await assert.doesNotReject(
    assertProductMediaRightsForPublication([media], [productId], repository(derivative))
  );
});

test("blocks missing, duplicate, and unlinked product media records", async () => {
  await assert.rejects(
    assertProductMediaRightsForPublication([media], [productId], repository()),
    /provenance is missing or ambiguous/
  );
  await assert.rejects(
    assertProductMediaRightsForPublication([media], ["55555555-5555-4555-8555-555555555555"], repository(verified)),
    /not linked/
  );
  await assert.rejects(
    assertProductMediaRightsForPublication([media], [productId], repository(verified, verified)),
    /provenance is missing or ambiguous/
  );
});

test("blocks registered external product media when usage rights are unverified", async () => {
  const external = { ...media, source: "url" as const, reference: verified.sourceUrl };
  const unverified = { ...verified, rightsStatus: "unverified" as const, rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null };
  await assert.rejects(
    assertProductMediaRightsForPublication([external], [productId], repository(unverified)),
    /media-use authorization is missing or invalid/
  );
});

test("blocks unregistered external media on product-linked promotional content", async () => {
  const external = { ...media, source: "url" as const, reference: "https://cdn.example.test/legacy-video.mp4" };
  await assert.rejects(
    assertProductMediaRightsForPublication([external], [productId], repository()),
    /provenance is missing or ambiguous/
  );
});

test("allows opaque local-volume media only when it maps to the linked product and has verified identity", async () => {
  const localAsset: ProductMediaAsset = {
    ...verified,
    bucket: "local-volume",
    storageBackend: "local_volume",
    objectKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp4"
  };
  const localMedia = { ...media, reference: `local-volume/${localAsset.objectKey}` };
  await assert.doesNotReject(
    assertProductMediaRightsForPublication([localMedia], [productId], repository(localAsset))
  );
});

test("blocks opaque local-volume media when identity is unverified or it belongs to another product", async () => {
  const localAsset: ProductMediaAsset = {
    ...verified,
    bucket: "local-volume",
    storageBackend: "local_volume",
    objectKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp4"
  };
  const localMedia = { ...media, reference: `local-volume/${localAsset.objectKey}` };
  await assert.rejects(
    assertProductMediaRightsForPublication([localMedia], [productId], repository({
      ...localAsset, identityStatus: "pending"
    })),
    /provenance is missing or ambiguous/
  );
  await assert.rejects(
    assertProductMediaRightsForPublication([localMedia], [productId], repository({
      ...localAsset, productId: "55555555-5555-4555-8555-555555555555"
    })),
    /provenance is missing or ambiguous/
  );
});

test("blocks content-scoped uploads on product-linked promotional content", async () => {
  const contentOwned = { ...media, reference: "affiliate-media/content/11111111-1111-4111-8111-111111111111/video.mp4" };
  await assert.rejects(
    assertProductMediaRightsForPublication([contentOwned], [productId], repository()),
    /cannot publish untracked content-scoped media/
  );
});

test("blocks unknown storage namespaces on product-linked promotional content", async () => {
  const legacy = { ...media, reference: "affiliate-media/legacy/video.mp4" };
  await assert.rejects(
    assertProductMediaRightsForPublication([legacy], [productId], repository()),
    /cannot publish untracked content-scoped media/
  );
});

test("preserves legacy external and content-scoped media for non-product organic content", async () => {
  const external = { ...media, source: "url" as const, reference: "https://cdn.example.test/legacy-video.mp4" };
  const contentOwned = { ...media, reference: "affiliate-media/content/11111111-1111-4111-8111-111111111111/video.mp4" };
  await assert.doesNotReject(assertProductMediaRightsForPublication([external, contentOwned], []));
});
