import assert from "node:assert/strict";
import test from "node:test";
import type { MediaAsset } from "../../src/domain/media-asset.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../../src/domain/product-media-ingestion.js";
import { assertProductMediaProvenanceForPublication } from "../../src/domain/product-media-publication-rights.js";
import { buildProductMediaIdentitySnapshot, hashProductMediaIdentitySnapshot } from "../../src/domain/product-media-identity-snapshot.js";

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
const identitySnapshot = {
  version: 1 as const,
  productName: "Test product",
  externalProductId: "TOP006",
  brand: null,
  model: "TOP006",
  sku: null,
  variant: null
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
  identityReviewedBy: "test-reviewer",
  identityReviewedAt: "2026-11-03T00:00:00.000Z",
  identityReviewReason: "Fixture product identity checked against the linked listing.",
  productIdentitySnapshot: identitySnapshot,
  productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
  createdAt: "2026-11-02T00:00:00.000Z"
};

const repository = (...assets: ProductMediaAsset[]): ProductMediaAssetRepository => ({
  async findByProductAndHash() { return undefined; },
  async listByProduct(id) { return assets.filter((asset) => asset.productId === id); },
  async listByProducts(ids) { return assets.filter((asset) => ids.includes(asset.productId)); },
  async getCurrentProductIdentitySnapshot(id) {
    const asset = assets.find((item) => item.productId === id);
    if (!asset?.productIdentitySnapshot || !asset.productIdentitySnapshotHash) return undefined;
    return { snapshot: asset.productIdentitySnapshot, hash: asset.productIdentitySnapshotHash };
  },
  async save(asset) { return asset; }
});

test("allows product-scoped media only when product identity and current usage rights are verified", async () => {
  await assert.doesNotReject(assertProductMediaProvenanceForPublication([media], [productId], repository(verified)));
});

test("blocks product media with invalid or incomplete identity review evidence", async () => {
  const invalidIdentityAssets: ProductMediaAsset[] = [
    { ...verified, identityStatus: "pending" },
    { ...verified, identityStatus: "not_required" },
    { ...verified, identityStatus: "rejected" },
    { ...verified, identityReviewedBy: "   " },
    { ...verified, identityReviewedAt: "not-a-date" },
    { ...verified, identityReviewedAt: new Date(Date.now() + 60_000).toISOString() },
    { ...verified, identityReviewReason: "looks similar" },
    { ...verified, productIdentitySnapshot: null, productIdentitySnapshotHash: null },
    { ...verified, productIdentitySnapshotHash: "f".repeat(64) }
  ];
  for (const asset of invalidIdentityAssets) {
    await assert.rejects(
      assertProductMediaProvenanceForPublication([media], [productId], repository(asset)),
      /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
    );
  }
});


test("keeps media identity stable when only commercial product signals change", () => {
  const identity = {
    productName: "Wireless Earbuds X",
    externalProductId: "TOP006",
    discoverySignals: {
      productIdentity: { brand: "Acme", model: "X", sku: "AC-X", variant: "Black" },
      priceCents: 125000,
      stock: 42,
      commissionRateBps: 850,
      soldCount: 1200
    }
  };
  const original = buildProductMediaIdentitySnapshot(identity);
  const commercialUpdate = buildProductMediaIdentitySnapshot({
    ...identity,
    discoverySignals: {
      productIdentity: { brand: "Acme", model: "X", sku: "AC-X", variant: "Black" },
      priceCents: 99000,
      stock: 0,
      commissionRateBps: 1200,
      soldCount: 1800
    }
  });

  assert.equal(
    hashProductMediaIdentitySnapshot(commercialUpdate),
    hashProductMediaIdentitySnapshot(original),
    "price, stock, commission and performance metrics must not invalidate product identity review"
  );

  const changedVariant = buildProductMediaIdentitySnapshot({
    ...identity,
    discoverySignals: {
      ...identity.discoverySignals,
      productIdentity: { brand: "Acme", model: "X", sku: "AC-X", variant: "White" }
    }
  });
  assert.notEqual(
    hashProductMediaIdentitySnapshot(changedVariant),
    hashProductMediaIdentitySnapshot(original),
    "a real product-identity change must invalidate the reviewed snapshot"
  );
});

test("uses a canonical hash regardless of JSON object key order", async () => {
  const reordered = {
    variant: null,
    sku: null,
    model: "TOP006",
    brand: null,
    externalProductId: "TOP006",
    productName: "Test product",
    version: 1 as const
  };
  assert.equal(hashProductMediaIdentitySnapshot(reordered), hashProductMediaIdentitySnapshot(identitySnapshot));
});

test("batch identity lookup rejects an asset whose stored snapshot does not match its hash", async () => {
  const tampered = {
    ...verified,
    productIdentitySnapshot: { ...identitySnapshot, variant: "tampered after review" }
  };
  const batchRepository = {
    ...repository(tampered),
    async getCurrentProductIdentitySnapshots() {
      return [{ productId, snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }];
    }
  } as ProductMediaAssetRepository;
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], batchRepository),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
  );
});

test("blocks product media when the current product identity differs from the reviewed snapshot", async () => {
  const staleRepository = {
    ...repository(verified),
    async getCurrentProductIdentitySnapshot() {
      const changed = { ...identitySnapshot, variant: "different variant" };
      return { snapshot: changed, hash: hashProductMediaIdentitySnapshot(changed) };
    }
  } as ProductMediaAssetRepository;
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], staleRepository),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
  );
});

test("blocks product media when the rights repository is unavailable", async () => {
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId]),
    /repository is unavailable/
  );
});

test("requires current verified rights and rejects revoked or invalid evidence", async () => {
  for (const asset of [
    { ...verified, rightsStatus: "unverified" as const },
    { ...verified, rightsStatus: "revoked" as const },
    { ...verified, rightsEvidenceUrl: "http://publisher.example.test/permission" },
    { ...verified, sourcePublisher: "   " },
    { ...verified, rightsVerifiedAt: "not-a-date" },
    { ...verified, rightsVerifiedAt: new Date(Date.now() + 60_000).toISOString() },
    { ...verified, rightsEvidenceUrl: "https://reviewer:secret@publisher.example.test/permission" }
  ]) {
    await assert.rejects(
      assertProductMediaProvenanceForPublication([media], [productId], repository(asset)),
      /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
    );
  }
});

test("Shopee public-page discovery never bypasses current media-use rights", async () => {
  const scraped: ProductMediaAsset = {
    ...verified,
    sourceUrl: "https://down-id.img.susercontent.com/file/product-media.jpg",
    sourceProvider: "shopee-public-page",
    sourceLandingPageUrl: "https://shopee.co.id/product/123/456",
    sourcePublisher: "Shopee Indonesia public product listing",
    rightsStatus: "unverified",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null
  };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository(scraped)),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository(scraped), {
      allowShopeePublicPageMediaWithUnverifiedRights: true
    }),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
  );

  const authorizedScraped = {
    ...scraped,
    rightsStatus: "verified" as const,
    rightsBasis: "explicit_permission" as const,
    rightsEvidenceUrl: "https://publisher.example.test/permission",
    rightsVerifiedAt: "2026-11-03T00:00:00.000Z"
  };
  await assert.doesNotReject(
    assertProductMediaProvenanceForPublication([media], [productId], repository(authorizedScraped))
  );
  assert.equal(authorizedScraped.rightsStatus, "verified");
});

test("blocks missing, duplicate, and unlinked product media records", async () => {
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository()),
    /product media provenance is missing or ambiguous/i
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], ["55555555-5555-4555-8555-555555555555"], repository(verified)),
    /not linked/
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([media], [productId], repository(verified, verified)),
    /product media provenance is missing or ambiguous/i
  );
});

test("blocks a registered external product URL when usage rights are unverified", async () => {
  const external = { ...media, source: "url" as const, reference: verified.sourceUrl };
  const unverified = { ...verified, rightsStatus: "unverified" as const };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([external], [productId], repository(unverified)),
    /publication/i
  );
});

test("blocks unregistered external media on product-linked promotional content", async () => {
  const external = { ...media, source: "url" as const, reference: "https://cdn.example.test/legacy-video.mp4" };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([external], [productId], repository()),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
  );
});

test("allows opaque local-volume media when it maps to the linked product and has verified identity", async () => {
  const localAsset: ProductMediaAsset = {
    ...verified,
    bucket: "local-volume",
    storageBackend: "local_volume",
    objectKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp4"
  };
  const localMedia = { ...media, reference: `local-volume/${localAsset.objectKey}` };
  await assert.doesNotReject(
    assertProductMediaProvenanceForPublication([localMedia], [productId], repository(localAsset))
  );
});

test("blocks opaque local-volume media when it belongs to another product or identity is not verified", async () => {
  const localAsset: ProductMediaAsset = {
    ...verified,
    bucket: "local-volume",
    storageBackend: "local_volume",
    objectKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.mp4"
  };
  const localMedia = { ...media, reference: `local-volume/${localAsset.objectKey}` };
  await assert.rejects(
    assertProductMediaProvenanceForPublication([localMedia], [productId], repository({
      ...localAsset, rightsStatus: "unverified"
    })),
    /publication/i
  );
  await assert.rejects(
    assertProductMediaProvenanceForPublication([localMedia], [productId], repository({
      ...localAsset, productId: "55555555-5555-4555-8555-555555555555"
    })),
    /product media provenance is missing or ambiguous, product identity is not verified, or source policy disallows publication/i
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
