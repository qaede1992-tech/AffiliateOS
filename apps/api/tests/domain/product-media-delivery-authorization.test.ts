import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { authorizeProductMediaDelivery } from "../../src/domain/product-media-delivery-authorization.js";
import { createProductMediaDeliveryToken } from "../../src/domain/product-media-delivery-token.js";
import { hashProductMediaIdentitySnapshot } from "../../src/domain/product-media-identity-snapshot.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../../src/domain/product-media-ingestion.js";
import type { PublicationDispatchReservation, PublicationDispatchReservationRepository } from "../../src/domain/publication-dispatch-reservation.js";

const assetId = "11111111-1111-4111-8111-111111111111";
const contentMediaId = "66666666-6666-4666-8666-666666666666";
const productId = "22222222-2222-4222-8222-222222222222";
const contentId = "33333333-3333-4333-8333-333333333333";
const reservationId = "44444444-4444-4444-8444-444444444444";
const key = "a1111111-1111-4111-8111-111111111111.jpg";
const bytes = new Uint8Array([1, 2, 3, 4]);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const identitySnapshot = { version: 1 as const, productName: "Example product", externalProductId: "SP-123", brand: "Example", model: null, sku: null, variant: null };
const identitySnapshotHash = hashProductMediaIdentitySnapshot(identitySnapshot);
const config = { signingKey: "test-signing-key-that-is-at-least-32-bytes", maximumLifetimeSeconds: 300 };

const asset = (): ProductMediaAsset => ({
  id: assetId, productId, kind: "image", bucket: "local-volume", storageBackend: "local_volume",
  objectKey: key, mimeType: "image/jpeg", byteSize: bytes.byteLength, sha256,
  sourceUrl: "https://media.example/image.jpg", sourcePublisher: "Example publisher",
  rightsStatus: "verified", rightsBasis: "license", rightsEvidenceUrl: "https://media.example/license",
  rightsVerifiedAt: new Date(Date.now() - 1000).toISOString(), identityStatus: "verified",
  identityReviewedBy: "admin-1", identityReviewedAt: new Date(Date.now() - 1000).toISOString(),
  identityReviewReason: "Visual product model and distinguishing details match the selected Shopee listing.",
  productIdentitySnapshot: identitySnapshot, productIdentitySnapshotHash: identitySnapshotHash,
  createdAt: new Date().toISOString()
});

const productMediaSnapshot = (row: ProductMediaAsset) => ({
  id: row.id, productId: row.productId, bucket: row.bucket, objectKey: row.objectKey,
  mimeType: row.mimeType, byteSize: row.byteSize, sha256: row.sha256, sourceUrl: row.sourceUrl,
  sourcePublisher: row.sourcePublisher ?? null, sourceProvider: row.sourceProvider ?? null,
  sourceCandidateId: row.sourceCandidateId ?? null, productIdentitySnapshotHash: row.productIdentitySnapshotHash ?? null
});

const reservation = (state: PublicationDispatchReservation["state"] = "dispatching"): PublicationDispatchReservation => ({
  id: reservationId, jobId: "55555555-5555-4555-8555-555555555555", contentId,
  provider: "instagram-graph", state, idempotencyKey: "test-idempotency",
  snapshot: { mediaAssetIds: [contentMediaId], mediaIntegrity: { productMediaAssets: [productMediaSnapshot(asset())] } }, snapshotHash: "a".repeat(64),
  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
});

function token() {
  return createProductMediaDeliveryToken({
    assetId, productId, contentId, reservationId, sha256,
    expiresAt: Math.floor(Date.now() / 1000) + 120
  }, config);
}

function dependencies(assetRow = asset(), reservationRow = reservation(), currentIdentityHash = assetRow.productIdentitySnapshotHash!) {
  const assets = {
    findById: async (id: string) => id === assetId ? assetRow : undefined,
    getCurrentProductIdentitySnapshot: async () => ({ snapshot: identitySnapshot, hash: currentIdentityHash })
  } as ProductMediaAssetRepository;
  const reservations = { findById: async (id: string) => id === reservationId ? reservationRow : undefined } as PublicationDispatchReservationRepository;
  return { assets, reservations };
}

describe("reservation-bound product media delivery authorization", () => {
  it("returns bytes only for the exact active Instagram reservation and matching hash", async () => {
    const deps = dependencies();
    const result = await authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async (objectKey) => { assert.equal(objectKey, key); return bytes; }
    });
    assert.equal(result.asset.id, assetId);
    assert.deepEqual(result.bytes, bytes);
  });

  it("rejects reservations that have moved beyond provider delivery", async () => {
    const deps = dependencies(asset(), reservation("published"));
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /reservation is not active/);
  });

  it("allows the provider to fetch media after accepting the container while the signed token remains valid", async () => {
    const deps = dependencies(asset(), reservation("accepted"));
    const result = await authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    });
    assert.deepEqual(result.bytes, bytes);
  });

  it("rejects an asset whose product identity has not been independently reviewed", async () => {
    const pending = { ...asset(), identityStatus: "pending" as const, identityReviewedBy: null, identityReviewedAt: null, identityReviewReason: null };
    const deps = dependencies(pending);
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /not authorized/);
  });

  it("allows delivery when rights are unverified or revoked and product identity remains verified", async () => {
    for (const rightsStatus of ["unverified", "revoked"] as const) {
      const candidate = { ...asset(), rightsStatus };
      const deps = dependencies(candidate);
      const result = await authorizeProductMediaDelivery({
        token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
        readLocal: async () => bytes
      });
      assert.deepEqual(result.bytes, bytes);
    }
  });

  it("rejects delivery when the current product identity changed after dispatch", async () => {
    const deps = dependencies(asset(), reservation(), "b".repeat(64));
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /product identity is no longer current/);
  });

  it("rejects a reservation that captured a different product identity snapshot", async () => {
    const staleReservation = reservation();
    const integrity = staleReservation.snapshot.mediaIntegrity as { productMediaAssets: Array<Record<string, unknown>> };
    integrity.productMediaAssets[0] = { ...integrity.productMediaAssets[0], productIdentitySnapshotHash: "c".repeat(64) };
    const deps = dependencies(asset(), staleReservation);
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /reservation is not active/);
  });

  it("rejects changed file bytes even when the reservation and token are valid", async () => {
    const deps = dependencies();
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => new Uint8Array([9, 9, 9])
    }), /integrity verification failed/);
  });

  it("rejects changed object identity even when the asset ID and token still match", async () => {
    const changed = { ...asset(), objectKey: "products/other-product/replaced.jpg" };
    const deps = dependencies(changed, reservation());
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /reservation is not active/);
  });

  it("rejects assets not present in the immutable reservation snapshot", async () => {
    const row = { ...reservation(), snapshot: { mediaAssetIds: [contentMediaId], mediaIntegrity: { productMediaAssets: [] } } };
    const deps = dependencies(asset(), row);
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: token(), tokenConfig: config, ...deps, maximumBytes: 1024,
      readLocal: async () => bytes
    }), /reservation is not active/);
  });
});
