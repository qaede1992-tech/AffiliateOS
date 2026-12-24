import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalProductMediaStorage } from "../src/domain/local-product-media-storage.js";
import { authorizeProductMediaDelivery } from "../src/domain/product-media-delivery-authorization.js";
import { createProductMediaDeliveryToken } from "../src/domain/product-media-delivery-token.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../src/domain/product-media-ingestion.js";
import type { PublicationDispatchReservation, PublicationDispatchReservationRepository } from "../src/domain/publication-dispatch-reservation.js";

const productId = "225b1671-ee54-4bcb-ac32-e2bc0198c123";
const contentId = "325b1671-ee54-4bcb-ac32-e2bc0198c123";
const reservationId = "425b1671-ee54-4bcb-ac32-e2bc0198c123";
const assetId = "525b1671-ee54-4bcb-ac32-e2bc0198c123";
const signingKey = "test-product-media-delivery-signing-key";
const identitySnapshot = {
  version: 1 as const,
  productName: "Demo product",
  externalProductId: "shopee-product-123",
  brand: "Demo",
  model: null,
  sku: null,
  variant: null
};
const identityHash = hashProductMediaIdentitySnapshot(identitySnapshot);
const imageBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

async function createDeliveryFixture() {
  const directory = await mkdtemp(join(tmpdir(), "affiliateos-media-delivery-"));
  const storage = new LocalProductMediaStorage({
    rootDirectory: directory,
    maxImageBytes: 1024,
    maxVideoBytes: 2048
  });
  const stored = await storage.upload({ bytes: imageBytes, contentType: "image/jpeg" });
  const now = new Date().toISOString();
  const asset: ProductMediaAsset = {
    id: assetId,
    productId,
    kind: "image",
    bucket: stored.bucket,
    storageBackend: "local_volume",
    objectKey: stored.key,
    mimeType: "image/jpeg",
    byteSize: stored.byteSize,
    sha256: stored.sha256,
    sourceUrl: "https://down-id.img.susercontent.com/file/demo.jpg",
    sourcePublisher: "Shopee public product listing",
    sourceProvider: "shopee-public-page",
    rightsStatus: "verified",
    rightsBasis: "explicit_permission",
    rightsEvidenceUrl: "https://publisher.example.test/permission",
    rightsVerifiedAt: now,
    identityStatus: "verified",
    identityReviewedBy: "admin-1",
    identityReviewedAt: now,
    identityReviewReason: "Confirmed that this media depicts the selected product.",
    productIdentitySnapshot: identitySnapshot,
    productIdentitySnapshotHash: identityHash,
    deletionStatus: "active",
    createdAt: now
  };
  const reservation: PublicationDispatchReservation = {
    id: reservationId,
    jobId: "625b1671-ee54-4bcb-ac32-e2bc0198c123",
    contentId,
    provider: "instagram-graph",
    state: "dispatching",
    idempotencyKey: "content:demo-product",
    snapshot: {
      mediaIntegrity: {
        productMediaAssets: [{
          id: asset.id,
          productId: asset.productId,
          bucket: asset.bucket,
          objectKey: asset.objectKey,
          mimeType: asset.mimeType,
          byteSize: asset.byteSize,
          sha256: asset.sha256,
          sourceUrl: asset.sourceUrl,
          sourcePublisher: asset.sourcePublisher,
          sourceProvider: asset.sourceProvider,
          sourceCandidateId: null,
          productIdentitySnapshotHash: asset.productIdentitySnapshotHash
        }]
      }
    },
    snapshotHash: "immutable-snapshot-hash",
    createdAt: now,
    updatedAt: now
  };
  const assets = {
    findById: async (id: string) => id === asset.id ? asset : undefined,
    getCurrentProductIdentitySnapshot: async (id: string) =>
      id === productId ? { snapshot: identitySnapshot, hash: identityHash } : undefined
  } as unknown as ProductMediaAssetRepository;
  const reservations = {
    findById: async (id: string) => id === reservation.id ? reservation : undefined
  } as unknown as PublicationDispatchReservationRepository;
  const token = createProductMediaDeliveryToken({
    assetId,
    productId,
    contentId,
    reservationId,
    sha256: stored.sha256,
    expiresAt: Math.floor(Date.now() / 1000) + 300
  }, { signingKey, maximumLifetimeSeconds: 300 });

  return {
    directory,
    storage,
    asset,
    reservation,
    assets,
    reservations,
    token
  };
}

test("reservation-bound delivery reads persistent local media when product identity is verified regardless of rights metadata", async () => {
  const fixture = await createDeliveryFixture();
  try {
    const delivered = await authorizeProductMediaDelivery({
      token: fixture.token,
      tokenConfig: { signingKey, maximumLifetimeSeconds: 300 },
      assets: fixture.assets,
      reservations: fixture.reservations,
      readLocal: (key, maxBytes) => fixture.storage.download(key, maxBytes),
      maximumBytes: 1024
    });

    assert.equal(delivered.asset.id, assetId);
    assert.equal(delivered.asset.rightsStatus, "verified");
    assert.deepEqual(delivered.bytes, imageBytes);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});


test("reservation-bound delivery allows unverified or revoked rights when product identity is verified", async () => {
  for (const rightsStatus of ["unverified", "revoked"] as const) {
    const fixture = await createDeliveryFixture();
    let readAttempts = 0;
    try {
      fixture.asset.rightsStatus = rightsStatus;
      const delivered = await authorizeProductMediaDelivery({
        token: fixture.token,
        tokenConfig: { signingKey, maximumLifetimeSeconds: 300 },
        assets: fixture.assets,
        reservations: fixture.reservations,
        readLocal: async (key, maxBytes) => {
          readAttempts += 1;
          return fixture.storage.download(key, maxBytes);
        },
        maximumBytes: 1024
      });
      assert.deepEqual(delivered.bytes, imageBytes);
      assert.equal(readAttempts, 1);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }
});

test("reservation-bound delivery does not require rights evidence", async () => {
  const fixture = await createDeliveryFixture();
  let readAttempts = 0;
  try {
    fixture.asset.rightsEvidenceUrl = null;
    const delivered = await authorizeProductMediaDelivery({
      token: fixture.token,
      tokenConfig: { signingKey, maximumLifetimeSeconds: 300 },
      assets: fixture.assets,
      reservations: fixture.reservations,
      readLocal: async (key, maxBytes) => {
        readAttempts += 1;
        return fixture.storage.download(key, maxBytes);
      },
      maximumBytes: 1024
    });
    assert.deepEqual(delivered.bytes, imageBytes);
    assert.equal(readAttempts, 1);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("reservation-bound delivery rejects a dispatch that is no longer active before reading bytes", async () => {
  const fixture = await createDeliveryFixture();
  let readAttempts = 0;
  try {
    fixture.reservation.state = "failed";
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: fixture.token,
      tokenConfig: { signingKey, maximumLifetimeSeconds: 300 },
      assets: fixture.assets,
      reservations: fixture.reservations,
      readLocal: async (key, maxBytes) => {
        readAttempts += 1;
        return fixture.storage.download(key, maxBytes);
      },
      maximumBytes: 1024
    }), /reservation is not active/i);
    assert.equal(readAttempts, 0);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

test("reservation-bound delivery rejects bytes whose hash differs from the persisted asset", async () => {
  const fixture = await createDeliveryFixture();
  try {
    await assert.rejects(() => authorizeProductMediaDelivery({
      token: fixture.token,
      tokenConfig: { signingKey, maximumLifetimeSeconds: 300 },
      assets: fixture.assets,
      reservations: fixture.reservations,
      readLocal: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 0x00]),
      maximumBytes: 1024
    }), /integrity verification failed/i);
  } finally {
    await rm(fixture.directory, { recursive: true, force: true });
  }
});
