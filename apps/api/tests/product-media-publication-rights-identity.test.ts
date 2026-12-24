import assert from "node:assert/strict";
import test from "node:test";
import type { ProductMediaAsset } from "../src/domain/product-media-ingestion.js";
import { hasCurrentVerifiedRights, hasShopeePublicListingAutoPublishEligibility, hasSnapshotBoundProductIdentity } from "../src/domain/product-media-publication-rights.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";

const identitySnapshot = { version: 1 as const, productName: "Demo product", externalProductId: "external-1", brand: null, model: null, sku: null, variant: null };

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
  productIdentitySnapshot: identitySnapshot,
  productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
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

  const invalidTimestamp = verifiedAsset();
  invalidTimestamp.identityReviewedAt = "not-a-date";
  assert.equal(hasCurrentVerifiedRights(invalidTimestamp), false);

  const futureTimestamp = verifiedAsset();
  futureTimestamp.identityReviewedAt = new Date(Date.now() + 60_000).toISOString();
  assert.equal(hasCurrentVerifiedRights(futureTimestamp), false);

  const missingSnapshot = verifiedAsset();
  missingSnapshot.productIdentitySnapshot = null;
  missingSnapshot.productIdentitySnapshotHash = null;
  assert.equal(hasCurrentVerifiedRights(missingSnapshot), true);
  assert.equal(hasSnapshotBoundProductIdentity(missingSnapshot), false);
});

test("blocks product identity approval when rights evidence is not verified", () => {
  const asset = verifiedAsset();
  asset.rightsStatus = "unverified";
  assert.equal(hasCurrentVerifiedRights(asset), false);
});


test("Shopee public listing eligibility requires valid page and CDN provenance plus audited current product identity", () => {
  const asset = verifiedAsset();
  asset.sourceProvider = "external_public_listing";
  asset.sourcePublisher = "Shopee Indonesia public product listing";
  asset.sourceUrl = "https://down-id.img.susercontent.com/file/product-image.jpg";
  asset.sourceLandingPageUrl = "https://shopee.co.id/product/123/456";
  asset.rightsStatus = "unverified";
  asset.rightsBasis = null;
  asset.rightsEvidenceUrl = null;
  asset.rightsVerifiedAt = null;

  assert.equal(hasShopeePublicListingAutoPublishEligibility(asset), true);
  assert.equal(asset.rightsStatus, "unverified", "the exception must not falsify legal rights verification");

  const spoofedPage = { ...asset, sourceLandingPageUrl: "https://shopee.co.id.attacker.example/product/1" };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(spoofedPage), false);

  const spoofedCdn = { ...asset, sourceUrl: "https://susercontent.com.attacker.example/file/image.jpg" };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(spoofedCdn), false);

  const insecurePage = { ...asset, sourceLandingPageUrl: "http://shopee.co.id/product/1" };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(insecurePage), false);

  const missingPublisher = { ...asset, sourcePublisher: null };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(missingPublisher), true, "publisher attribution is optional provenance, not an eligibility requirement");

  const missingSnapshot = { ...asset, productIdentitySnapshot: null, productIdentitySnapshotHash: null };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(missingSnapshot), false);

  const verifiedRights = { ...asset, rightsStatus: "verified" as const };
  assert.equal(hasShopeePublicListingAutoPublishEligibility(verifiedRights), true);
});
