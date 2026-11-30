import assert from "node:assert/strict";
import test from "node:test";
import type { ProductMediaAsset } from "../src/domain/product-media-ingestion.js";
import { hasCurrentVerifiedRights } from "../src/domain/product-media-publication-rights.js";

const verifiedAsset = (): ProductMediaAsset => ({
  id: "asset-1",
  productId: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
  kind: "image",
  bucket: "product-media",
  storageBackend: "supabase",
  objectKey: "products/product-1/image.jpg",
  mimeType: "image/jpeg",
  byteSize: 1024,
  sha256: "a".repeat(64),
  sourceUrl: "https://media.example/image.jpg",
  sourcePublisher: "Openverse publisher",
  sourceProvider: "openverse",
  rightsStatus: "verified",
  rightsBasis: "license",
  rightsEvidenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  rightsVerifiedAt: new Date().toISOString(),
  identityStatus: "verified",
  identityReviewedBy: "admin-1",
  identityReviewedAt: new Date().toISOString(),
  identityReviewReason: "Visual identity checked against product listing.",
  createdAt: new Date().toISOString()
});

test("allows product publication only when rights and audited product identity are both verified", () => {
  assert.equal(hasCurrentVerifiedRights(verifiedAsset()), true);
});

test("blocks licensed media while product identity is pending or not required", () => {
  for (const identityStatus of ["pending", "not_required", "rejected"] as const) {
    const asset = verifiedAsset();
    asset.identityStatus = identityStatus;
    assert.equal(hasCurrentVerifiedRights(asset), false, identityStatus);
  }
});

test("blocks identity marked verified without complete human audit fields", () => {
  const missingReviewer = verifiedAsset();
  missingReviewer.identityReviewedBy = null;
  assert.equal(hasCurrentVerifiedRights(missingReviewer), false);

  const missingTimestamp = verifiedAsset();
  missingTimestamp.identityReviewedAt = null;
  assert.equal(hasCurrentVerifiedRights(missingTimestamp), false);

  const missingReason = verifiedAsset();
  missingReason.identityReviewReason = null;
  assert.equal(hasCurrentVerifiedRights(missingReason), false);
});

test("blocks product identity approval when rights evidence is not verified", () => {
  const asset = verifiedAsset();
  asset.rightsStatus = "unverified";
  assert.equal(hasCurrentVerifiedRights(asset), false);
});
