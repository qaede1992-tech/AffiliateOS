import assert from "node:assert/strict";
import test from "node:test";
import type { MediaAsset } from "../../src/domain/media-asset.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../../src/domain/product-media-ingestion.js";
import { assertProductMediaProvenanceForPublication } from "../../src/domain/product-media-publication-rights.js";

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
  rightsEvidenceUrl: "https://publisher.example.test/permission",
  rightsVerifiedAt: "2020-01-01T00:00:00.000Z",
  identityStatus: "verified",
  createdAt: "2026-11-02T00:00:00.000Z"
};

const repository = (...assets: ProductMediaAsset[]): ProductMediaAssetRepository => ({
  async findByProductAndHash() { return undefined; },
  async listByProduct(id) { return assets.filter((asset) => asset.productId === id); },
  async listByProducts(ids) { return assets.filter((asset) => ids.includes(asset.productId)); },
  async save(asset) { return asset; }
});

test("allows product-scoped media when the exact stored object is persisted, regardless of rights status", async () => {
  await assert.doesNotReject(assertProductMediaProvenanceForPublication([media], [productId], repository(verified)));
});

test("blocks product media when its provenance repository is unavailable", async () => {
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId]),
    /repository is unavailable/
  );
});

test("does not use unverified, revoked, or incomplete rights evidence as a publication gate", async () => {
  for (const asset of [
    { ...verified, rightsStatus: "unverified" as const },
    { ...verified, rightsStatus: "revoked" as const },
    { ...verified, rightsEvidenceUrl: "http://publisher.example.test/permission" },
    { ...verified, sourcePublisher: "   " },
    { ...verified, rightsVerifiedAt: "not-a-date" },
    { ...verified, rightsVerifiedAt: new Date(Date.now() + 60_000).toISOString() },
    { ...verified, rightsEvidenceUrl: "https://reviewer:secret@publisher.example.test/permission" }
  ]) {
    await assert.doesNotReject(assertProductMediaProvenanceForPublication([media], [productId], repository(asset)));
  }
});

test("keeps explicit pending or rejected product identity decisions as publication blockers", async () => {
  for (const asset of [
    { ...verified, identityStatus: "not_required" as const },
    { ...verified, identityStatus: "pending" as const },
    { ...verified, identityStatus: "rejected" as const }
  ]) {
    await assert.rejects(
      assertProductMediaProvenanceForPublication([media], [productId], repository(asset)),
      /identity is not verified/
    );
  }
});

test("requires audited identity approval for AI-edited product image derivatives", async () => {
  const generated = {
    ...verified,
    kind: "image" as const,
    mimeType: "image/jpeg" as const,
    objectKey: `products/${productId}/image.jpg`,
    sourceUrl: "generated:openai-image-edit:source-asset",
    sourceProvider: "openai",
    identityStatus: "not_required" as const
  };
  const generatedMedia = {
    ...media,
    kind: "image" as const,
    mimeType: "image/jpeg",
    reference: `affiliate-media/products/${productId}/image.jpg`
  };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([generatedMedia], [productId], repository(generated)),
    /identity is not verified/
  );
  await assert.doesNotReject(assertProductMediaProvenanceForPublication([generatedMedia], [productId], repository({
    ...generated,
    identityStatus: "verified",
    identityReviewedBy: "admin-1",
    identityReviewedAt: "2026-12-01T00:00:00.000Z",
    identityReviewReason: "Confirmed product identity"
  })));
});

test("blocks missing, duplicate, and unlinked product media records", async () => {
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository()),
    /provenance is missing or ambiguous/
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], ["55555555-5555-4555-8555-555555555555"], repository(verified)),
    /not linked/
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository(verified, verified)),
    /provenance is missing or ambiguous/
  );
});

test("allows a registered external product URL when rights remain unverified", async () => {
  const external = { ...media, source: "url" as const, reference: verified.sourceUrl };
  const unverified = { ...verified, rightsStatus: "unverified" as const };
  await assert.doesNotReject(assertProductMediaProvenanceForPublication([external], [productId], repository(unverified)));
});

test("blocks unregistered external media on product-linked promotional content", async () => {
  const external = { ...media, source: "url" as const, reference: "https://cdn.example.test/legacy-video.mp4" };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([external], [productId], repository()),
    /provenance is missing or ambiguous/
  );
});

test("blocks content-scoped uploads on product-linked promotional content", async () => {
  const contentOwned = { ...media, reference: "affiliate-media/content/11111111-1111-4111-8111-111111111111/video.mp4" };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([contentOwned], [productId], repository()),
    /cannot publish untracked content-scoped media/
  );
});

test("blocks unknown storage namespaces on product-linked promotional content", async () => {
  const legacy = { ...media, reference: "affiliate-media/legacy/video.mp4" };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([legacy], [productId], repository()),
    /cannot publish untracked content-scoped media/
  );
});

test("preserves legacy external and content-scoped media for non-product organic content", async () => {
  const external = { ...media, source: "url" as const, reference: "https://cdn.example.test/legacy-video.mp4" };
  const contentOwned = { ...media, reference: "affiliate-media/content/11111111-1111-4111-8111-111111111111/video.mp4" };
  await assert.doesNotReject(assertProductMediaProvenanceForPublication([external, contentOwned], []));
});
