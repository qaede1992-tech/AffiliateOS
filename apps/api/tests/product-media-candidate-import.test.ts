import assert from "node:assert/strict";
import test from "node:test";
import type { AffiliateOffer, Product } from "@affiliateos/shared";
import type { ProductMediaAsset } from "../src/domain/product-media-ingestion.js";
import type { ProductMediaCandidateRecord } from "../src/domain/product-media-candidate.js";
import { ProductMediaCandidateImportError, ProductMediaCandidateImportService } from "../src/domain/product-media-candidate-import.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";

const productId = "11111111-1111-4111-8111-111111111111";
const candidateId = "22222222-2222-4222-8222-222222222222";
const now = new Date("2026-11-04T03:00:00.000Z");

const product: Product = {
  id: productId, marketplaceId: "33333333-3333-4333-8333-333333333333",
  externalProductId: "item-1", name: "Sample product", priceCents: 1000,
  currency: "IDR", reviewCount: 10, soldCount: 20, productUrl: "https://shopee.co.id/product/1",
  status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString()
};

const productIdentitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };

const candidate: ProductMediaCandidateRecord = {
  id: candidateId, productId, provider: "wikimedia_commons", candidateHash: "a".repeat(64),
  query: "sample product", title: "Sample image", mediaKind: "image", imageUrl: "https://upload.wikimedia.org/sample.jpg", videoUrl: null,
  landingPageUrl: "https://commons.wikimedia.org/wiki/File:Sample.jpg", creator: "Creator",
  creatorUrl: "https://commons.wikimedia.org/wiki/User:Creator", license: "CC-BY-SA",
  licenseVersion: "4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
  sourcePublisher: "Wikimedia Commons", identityScore: 90, identityStatus: "strong_match",
  identityReasons: ["Product identity matches"], reviewStatus: "approved", rightsStatus: "unverified",
  reviewedBy: "admin-1", reviewedAt: now.toISOString(), reviewReason: "Identity reviewed against exact product listing.",
  reviewedProductIdentitySnapshot: productIdentitySnapshot,
  reviewedProductIdentitySnapshotHash: hashProductMediaIdentitySnapshot(productIdentitySnapshot),
  createdAt: now.toISOString(), updatedAt: now.toISOString()
};

const offer: AffiliateOffer = {
  id: "44444444-4444-4444-8444-444444444444", productId,
  affiliateAccountId: "55555555-5555-4555-8555-555555555555",
  availability: "in_stock", availabilityMetadata: {}, affiliateUrl: "https://affiliate.example/link",
  affiliateLinkStatus: "active", status: "active", createdAt: now.toISOString(), updatedAt: now.toISOString()
};

const asset: ProductMediaAsset = {
  id: "66666666-6666-4666-8666-666666666666", productId, kind: "image",
  bucket: "product-media", objectKey: `products/${productId}/sample.jpg`, mimeType: "image/jpeg",
  byteSize: 1024, width: 800, height: 600, sha256: "b".repeat(64),
  sourceUrl: candidate.imageUrl ?? "https://upload.wikimedia.org/sample.jpg", sourcePublisher: candidate.sourcePublisher,
  sourceProvider: candidate.provider, sourceCandidateId: candidate.id,
  sourceLandingPageUrl: candidate.landingPageUrl, sourceTitle: candidate.title,
  sourceQuery: candidate.query, sourceCreator: candidate.creator, sourceCreatorUrl: candidate.creatorUrl,
  sourceLicense: candidate.license, sourceLicenseVersion: candidate.licenseVersion,
  sourceLicenseUrl: candidate.licenseUrl, rightsStatus: "unverified", rightsBasis: null,
  rightsEvidenceUrl: null, rightsVerifiedAt: null, createdAt: now.toISOString()
};

function makeService(overrides: {
  candidate?: ProductMediaCandidateRecord;
  decision?: { selected: boolean; createdAt: string; outcome?: { offerId?: string; status: "completed" | "failed"; campaignId?: string } };
  affiliateOffer?: AffiliateOffer;
  existingAsset?: ProductMediaAsset;
  product?: Product;
  preMediaEvidence?: { id: string; cycleId: string; productId: string; marketplaceId: string; offerId?: string; eligible: boolean; score: number; policy: Record<string, unknown>; reasons: string[]; createdAt: string };
} = {}) {
  let ingestionCalls = 0;
  let identityReviewCalls = 0;
  let productLookups = 0;
  let offerLookups = 0;
  let ingestedCandidate: { kind: "image" | "video"; url: string } | undefined;
  let existing = overrides.existingAsset;
  const service = new ProductMediaCandidateImportService({
    candidates: { findById: async () => overrides.candidate ?? candidate } as never,
    assets: {
      findBySourceCandidateId: async () => existing,
      findByProductAndHash: async () => undefined,
      listByProduct: async () => [],
      save: async (value: ProductMediaAsset) => value,
      reviewIdentity: async (assetId: string, requestedProductId: string, review: { status: "verified" | "rejected"; actorId: string; actorRole: "admin"; reason: string; expectedProductIdentitySnapshotHash?: string }) => {
        if (!existing || requestedProductId !== productId || existing.id !== assetId) return undefined;
        assert.equal(review.expectedProductIdentitySnapshotHash, candidate.reviewedProductIdentitySnapshotHash);
        identityReviewCalls++;
        existing = {
          ...existing,
          identityStatus: review.status,
          identityReviewedBy: review.actorId,
          identityReviewedAt: now.toISOString(),
          identityReviewReason: review.reason,
          productIdentitySnapshot,
          productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(productIdentitySnapshot)
        };
        return existing;
      }
    },
    ingestion: {
      ingest: async (input: { candidates: Array<{ kind: "image" | "video"; url: string }> }) => {
        ingestionCalls++;
        ingestedCandidate = input.candidates[0];
        const importedAsset = { ...asset, kind: ingestedCandidate.kind, sourceUrl: ingestedCandidate.url };
        existing = importedAsset;
        return { stored: [importedAsset], skipped: [] };
      }
    } as never,
    preMediaEligibility: overrides.preMediaEvidence ? {
      listLatestByProduct: async () => [overrides.preMediaEvidence!]
    } : undefined,
    audits: {
      list: async () => [{
        auditId: "77777777-7777-4777-8777-777777777777",
        cycleId: "cycle-1", productId, marketplaceId: product.marketplaceId,
        selected: overrides.decision?.selected ?? true, score: 80, policy: {}, reasons: [],
        createdAt: overrides.decision?.createdAt ?? now.toISOString(),
        outcome: overrides.decision?.outcome ?? {
          offerId: offer.id, status: "completed", campaignId: "88888888-8888-4888-8888-888888888888",
          observedAt: now.toISOString()
        }
      }]
    },
    findProductById: async (requestedProductId: string) => {
      productLookups++;
      const currentProduct = overrides.product ?? product;
      return currentProduct.id === requestedProductId ? currentProduct : undefined;
    },
    findAffiliateOfferById: async (requestedOfferId: string) => {
      offerLookups++;
      const currentOffer = overrides.affiliateOffer ?? offer;
      return currentOffer.id === requestedOfferId ? currentOffer : undefined;
    },
    now: () => now
  });
  return { service, ingestionCalls: () => ingestionCalls, identityReviewCalls: () => identityReviewCalls, ingestedCandidate: () => ingestedCandidate, productLookups: () => productLookups, offerLookups: () => offerLookups };
}

test("imports only an approved candidate for a recently selected active product", async () => {
  const { service, ingestionCalls, identityReviewCalls, productLookups, offerLookups } = makeService();
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(productLookups(), 1, "candidate import should fetch only its product by id");
  assert.equal(offerLookups(), 1, "candidate import should fetch only the eligible offer by id");
  assert.equal(ingestionCalls(), 1);
  assert.equal(result.asset.sourceCandidateId, candidateId);
  assert.equal(result.asset.rightsStatus, "unverified");
  assert.equal(result.asset.identityStatus, "verified");
  assert.equal(result.asset.identityReviewedBy, "admin-1");
  assert.equal(result.asset.identityReviewReason, "Identity reviewed against exact product listing.");
  assert.equal(identityReviewCalls(), 1);
  assert.equal(result.alreadyImported, false);
});

test("imports an explicitly approved manual-review lead at score 46 without verifying rights", async () => {
  const manualCandidate = {
    ...candidate,
    identityScore: 46,
    identityStatus: "review_required" as const,
    reviewStatus: "approved" as const,
    rightsStatus: "unverified" as const
  };
  const { service, ingestionCalls } = makeService({ candidate: manualCandidate });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(ingestionCalls(), 1);
  assert.equal(result.asset.rightsStatus, "unverified");
});

test("does not import a manual-review lead below the score-40 floor", async () => {
  const manualCandidate = {
    ...candidate,
    identityScore: 39,
    identityStatus: "review_required" as const,
    reviewStatus: "approved" as const
  };
  const { service, ingestionCalls } = makeService({ candidate: manualCandidate });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "CANDIDATE_NOT_APPROVED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects a candidate that has not been approved", async () => {
  const { service, ingestionCalls } = makeService({ candidate: { ...candidate, reviewStatus: "pending" } });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "CANDIDATE_NOT_APPROVED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects products without a recent positive selection", async () => {
  const { service, ingestionCalls } = makeService({ decision: { selected: false, createdAt: now.toISOString() } });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects an inactive or unavailable affiliate offer", async () => {
  const { service, ingestionCalls } = makeService({ affiliateOffer: { ...offer, affiliateLinkStatus: "expired" } });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "AFFILIATE_OFFER_UNAVAILABLE");
  assert.equal(ingestionCalls(), 0);
});

test("returns an existing source-linked asset without downloading it again even when rights metadata is revoked", async () => {
  const { service, ingestionCalls, identityReviewCalls } = makeService({ existingAsset: { ...asset, rightsStatus: "revoked" } });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(result.alreadyImported, true);
  assert.equal(result.asset.id, asset.id);
  assert.equal(result.asset.identityStatus, "verified");
  assert.equal(result.asset.identityReviewedBy, "admin-1");
  assert.equal(identityReviewCalls(), 1);
  assert.equal(ingestionCalls(), 0);
});

test("does not overwrite an explicit product identity rejection when importing an approved candidate", async () => {
  const rejectedAsset = { ...asset, identityStatus: "rejected" as const };
  const { service, ingestionCalls, identityReviewCalls } = makeService({ existingAsset: rejectedAsset });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "MEDIA_ASSET_IDENTITY_REJECTED");
  assert.equal(identityReviewCalls(), 0);
  assert.equal(ingestionCalls(), 0);
});

test("imports approved candidates regardless of rights metadata, including revoked status", async () => {
  const { service, ingestionCalls } = makeService({ candidate: { ...candidate, rightsStatus: "revoked" } });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(ingestionCalls(), 1);
  assert.equal(result.asset.rightsStatus, "unverified");
  assert.equal(result.asset.identityStatus, "verified");
});

test("rejects a product that is no longer active", async () => {
  const { service, ingestionCalls } = makeService({ product: { ...product, status: "inactive" } });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_ELIGIBLE");
  assert.equal(ingestionCalls(), 0);
});

test("rejects an expired autonomous selection decision", async () => {
  const stale = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
  const { service, ingestionCalls } = makeService({ decision: { selected: true, createdAt: stale } });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects a selected decision whose execution outcome failed", async () => {
  const { service, ingestionCalls } = makeService({
    decision: { selected: true, createdAt: now.toISOString(), outcome: { offerId: offer.id, status: "failed" } }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects a selected decision without a completed campaign outcome", async () => {
  const { service, ingestionCalls } = makeService({
    decision: { selected: true, createdAt: now.toISOString(), outcome: { offerId: offer.id, status: "completed" } }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("requires the currently usable offer to match the completed autonomous outcome", async () => {
  const { service, ingestionCalls } = makeService({
    decision: { selected: true, createdAt: now.toISOString(), outcome: { offerId: "99999999-9999-4999-8999-999999999999", status: "completed", campaignId: "88888888-8888-4888-8888-888888888888" } }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "AFFILIATE_OFFER_UNAVAILABLE");
  assert.equal(ingestionCalls(), 0);
});

test("does not let an existing import bypass current product eligibility", async () => {
  const { service, ingestionCalls } = makeService({
    existingAsset: asset,
    product: { ...product, status: "inactive" }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_ELIGIBLE");
  assert.equal(ingestionCalls(), 0);
});

test("does not let an existing import bypass the recent successful selection requirement", async () => {
  const stale = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
  const { service, ingestionCalls } = makeService({
    existingAsset: asset,
    decision: { selected: true, createdAt: stale }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("returns an existing asset as reusable when rights metadata is revoked and identity is current", async () => {
  const revokedAsset = { ...asset, rightsStatus: "revoked" as const };
  const { service, ingestionCalls, identityReviewCalls } = makeService({ existingAsset: revokedAsset });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(result.alreadyImported, true);
  assert.equal(result.asset.rightsStatus, "revoked");
  assert.equal(result.asset.identityStatus, "verified");
  assert.equal(identityReviewCalls(), 1);
  assert.equal(ingestionCalls(), 0);
});

test("imports using fresh preliminary non-media eligibility without requiring a completed campaign", async () => {
  const { service, ingestionCalls } = makeService({
    decision: { selected: false, createdAt: now.toISOString() },
    preMediaEvidence: {
      id: "99999999-9999-4999-8999-999999999999",
      cycleId: "autonomous-execution:2026-11-04T03:00:00.000Z",
      productId,
      marketplaceId: product.marketplaceId,
      offerId: offer.id,
      eligible: true,
      score: 78,
      policy: { requirePublishableMedia: false, requirePublishableVideo: false, requireCommissionSignal: true },
      reasons: [],
      createdAt: now.toISOString()
    }
  });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(ingestionCalls(), 1);
  assert.equal(result.asset.rightsStatus, "unverified");
});

test("rejects preliminary eligibility evidence for a different marketplace", async () => {
  const { service, ingestionCalls } = makeService({
    preMediaEvidence: {
      id: "99999999-9999-4999-8999-999999999999",
      cycleId: "cycle-1",
      productId,
      marketplaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      offerId: offer.id,
      eligible: true,
      score: 78,
      policy: {},
      reasons: [],
      createdAt: now.toISOString()
    }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("rejects stale preliminary eligibility evidence", async () => {
  const stale = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
  const { service, ingestionCalls } = makeService({
    preMediaEvidence: {
      id: "99999999-9999-4999-8999-999999999999",
      cycleId: "cycle-1",
      productId,
      marketplaceId: product.marketplaceId,
      offerId: offer.id,
      eligible: true,
      score: 78,
      policy: {},
      reasons: [],
      createdAt: stale
    }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});

test("requires the currently usable affiliate offer to match preliminary eligibility evidence", async () => {
  const { service, ingestionCalls } = makeService({
    preMediaEvidence: {
      id: "99999999-9999-4999-8999-999999999999",
      cycleId: "cycle-1",
      productId,
      marketplaceId: product.marketplaceId,
      offerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      eligible: true,
      score: 78,
      policy: {},
      reasons: [],
      createdAt: now.toISOString()
    }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "AFFILIATE_OFFER_UNAVAILABLE");
  assert.equal(ingestionCalls(), 0);
});

test("rejects when the latest preliminary cycle rejected a product with older positive evidence", async () => {
  const { service, ingestionCalls } = makeService({
    preMediaEvidence: {
      id: "99999999-9999-4999-8999-999999999999",
      cycleId: "newer-cycle",
      productId,
      marketplaceId: product.marketplaceId,
      eligible: false,
      score: 42,
      policy: { minimumScore: 55 },
      reasons: ["Score below preliminary minimum"],
      createdAt: now.toISOString()
    }
  });
  await assert.rejects(() => service.importApprovedCandidate(productId, candidateId),
    (error: unknown) => error instanceof ProductMediaCandidateImportError && error.code === "PRODUCT_NOT_RECENTLY_SELECTED");
  assert.equal(ingestionCalls(), 0);
});


test("imports an approved video candidate using its video URL without verifying rights", async () => {
  const videoCandidate: ProductMediaCandidateRecord = {
    ...candidate,
    mediaKind: "video",
    imageUrl: null,
    videoUrl: "https://upload.wikimedia.org/sample.webm",
    title: "Sample video"
  };
  const { service, ingestionCalls, ingestedCandidate } = makeService({ candidate: videoCandidate });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(ingestionCalls(), 1);
  assert.equal(ingestedCandidate()?.kind, "video");
  assert.equal(ingestedCandidate()?.url, "https://upload.wikimedia.org/sample.webm");
  assert.equal(result.asset.kind, "video");
  assert.equal(result.asset.rightsStatus, "unverified");
});

test("re-reviews an already verified asset when its identity snapshot differs from the candidate approval", async () => {
  const priorSnapshot = { ...productIdentitySnapshot, productName: "A different product identity" };
  const mismatchedVerifiedAsset: ProductMediaAsset = {
    ...asset,
    identityStatus: "verified",
    identityReviewedBy: "admin-2",
    identityReviewedAt: now.toISOString(),
    identityReviewReason: "Previously reviewed against another product identity.",
    productIdentitySnapshot: priorSnapshot,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(priorSnapshot)
  };
  const { service, ingestionCalls, identityReviewCalls } = makeService({ existingAsset: mismatchedVerifiedAsset });
  const result = await service.importApprovedCandidate(productId, candidateId);
  assert.equal(result.alreadyImported, true);
  assert.equal(ingestionCalls(), 0, "an existing asset should be reused without downloading it again");
  assert.equal(identityReviewCalls(), 1, "a verified identity bound to another snapshot must be reviewed again");
  assert.equal(result.asset.identityStatus, "verified");
  assert.equal(result.asset.productIdentitySnapshotHash, candidate.reviewedProductIdentitySnapshotHash);
});
