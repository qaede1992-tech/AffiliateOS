import assert from "node:assert/strict";
import test from "node:test";
import { DrizzleProductMediaAssetRepository } from "../src/db/product-media-asset-repository.js";
import { mediaAssets, productMediaAssets, publicationDispatchReservations } from "../src/db/schema.js";
import { ProductMediaDeletionBlockedError } from "../src/domain/product-media-ingestion.js";

const assetId = "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001";
const productId = "462d1fd3-46d4-4832-a812-0b538ebd8144";

const makeAsset = (overrides: Record<string, unknown> = {}) => ({
  id: assetId,
  productId,
  kind: "image",
  bucket: "affiliate-media",
  storageBackend: "supabase",
  objectKey: "products/462d1fd3-46d4-4832-a812-0b538ebd8144/asset.jpg",
  mimeType: "image/jpeg",
  byteSize: 128,
  sha256: "d".repeat(64),
  sourceUrl: "https://cdn.example.com/product.jpg",
  sourcePublisher: "Publisher Example",
  rightsStatus: "unverified",
  rightsBasis: null,
  rightsEvidenceUrl: null,
  rightsVerifiedAt: null,
  deletionStatus: "active",
  deletedAt: null,
  deletedBy: null,
  deletionReason: null,
  storageCleanupAttempts: 0,
  storageCleanupNextAttemptAt: null,
  storageCleanupLeaseUntil: null,
  storageCleanupLastError: null,
  storageCleanupCompletedAt: null,
  createdAt: "2026-11-27T00:00:00.000Z",
  ...overrides
});

const makeFixture = (options: {
  attached?: boolean;
  activeReservation?: boolean;
  initialAsset?: ReturnType<typeof makeAsset>;
  hideNonActiveAssets?: boolean;
} = {}) => {
  let currentAsset = structuredClone(options.initialAsset ?? makeAsset());
  const audits: Array<Record<string, unknown>> = [];
  let updateCount = 0;

  const tx = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: () => {
            const rows = table === productMediaAssets
              ? [structuredClone(currentAsset)]
              : table === mediaAssets && options.attached
                ? [{ id: "content-media-1" }]
                : table === publicationDispatchReservations && options.activeReservation
                  ? [{ id: "reservation-1" }]
                  : [];
            const visibleRows = table === productMediaAssets
              && options.hideNonActiveAssets
              && currentAsset.deletionStatus !== "active"
              ? []
              : rows;
            const query = Promise.resolve(visibleRows) as Promise<unknown[]> & { for: (_mode?: string) => Promise<unknown[]> };
            query.for = async (_mode?: string) => visibleRows;
            return query;
          }
        })
      })
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            updateCount += 1;
            currentAsset = { ...currentAsset, ...values };
            return [structuredClone(currentAsset)];
          }
        })
      })
    }),
    insert: () => ({
      values: async (row: Record<string, unknown>) => { audits.push(structuredClone(row)); }
    })
  };

  const db = {
    transaction: async (work: (executor: typeof tx) => Promise<unknown>) => work(tx)
  };
  return {
    repository: new DrizzleProductMediaAssetRepository(db as never),
    snapshot: () => ({ asset: structuredClone(currentAsset), audits: structuredClone(audits), updateCount })
  };
};

const command = {
  actorId: "admin-1",
  actorRole: "admin" as const,
  reason: "Duplicate media asset confirmed by administrator."
};


test("identity reviews reject assets that are pending cleanup, cleanup failed, or deleted", async () => {
  for (const deletionStatus of ["pending_cleanup", "cleanup_failed", "deleted"] as const) {
    const fixture = makeFixture({
      initialAsset: makeAsset({ deletionStatus }),
      hideNonActiveAssets: true
    });
    const result = await fixture.repository.reviewIdentity(assetId, productId, {
      actorId: "admin-1",
      actorRole: "admin",
      status: "verified",
      reason: "Identity review must not mutate a non-active asset."
    });
    const snapshot = fixture.snapshot();

    assert.equal(result, undefined, `expected ${deletionStatus} asset to be unavailable for identity review`);
    assert.equal(snapshot.asset.identityStatus, undefined);
    assert.equal(snapshot.updateCount, 0);
    assert.equal(snapshot.audits.length, 0);
  }
});

test("rights reviews reject assets that are pending cleanup, cleanup failed, or deleted", async () => {
  for (const deletionStatus of ["pending_cleanup", "cleanup_failed", "deleted"] as const) {
    const fixture = makeFixture({
      initialAsset: makeAsset({ deletionStatus }),
      hideNonActiveAssets: true
    });
    const result = await fixture.repository.reviewRights(assetId, productId, {
      actorId: "admin-1",
      actorRole: "admin",
      status: "revoked",
      reason: "Rights review must not mutate a non-active asset."
    });
    const snapshot = fixture.snapshot();

    assert.equal(result, undefined, `expected ${deletionStatus} asset to be unavailable for rights review`);
    assert.equal(snapshot.asset.rightsStatus, "unverified");
    assert.equal(snapshot.updateCount, 0);
    assert.equal(snapshot.audits.length, 0);
  }
});

test("requests deletion atomically tombstone the asset and append an audit snapshot", async () => {
  const fixture = makeFixture();
  const result = await fixture.repository.requestDeletion(assetId, productId, command);
  const snapshot = fixture.snapshot();

  assert.equal(result?.deletionStatus, "pending_cleanup");
  assert.equal(result?.deletedBy, "admin-1");
  assert.equal(result?.deletionReason, command.reason);
  assert.ok(result?.storageCleanupNextAttemptAt);
  assert.equal(snapshot.audits.length, 1);
  assert.equal(snapshot.audits[0]?.assetId, assetId);
  assert.equal(snapshot.audits[0]?.productId, productId);
  assert.equal(snapshot.audits[0]?.actorId, "admin-1");
  assert.equal(snapshot.audits[0]?.storageBackend, "supabase");
  assert.equal(snapshot.audits[0]?.objectKey, "products/462d1fd3-46d4-4832-a812-0b538ebd8144/asset.jpg");
});

test("blocks deletion while the asset is attached to content", async () => {
  const fixture = makeFixture({ attached: true });
  await assert.rejects(
    () => fixture.repository.requestDeletion(assetId, productId, command),
    (error: unknown) => error instanceof ProductMediaDeletionBlockedError && error.code === "ASSET_ATTACHED_TO_CONTENT"
  );
  const snapshot = fixture.snapshot();
  assert.equal(snapshot.asset.deletionStatus, "active");
  assert.equal(snapshot.updateCount, 0);
  assert.equal(snapshot.audits.length, 0);
});

test("blocks deletion while an active publication reservation references the asset", async () => {
  const fixture = makeFixture({ activeReservation: true });
  await assert.rejects(
    () => fixture.repository.requestDeletion(assetId, productId, command),
    (error: unknown) => error instanceof ProductMediaDeletionBlockedError && error.code === "ACTIVE_PUBLICATION_RESERVATION"
  );
  const snapshot = fixture.snapshot();
  assert.equal(snapshot.asset.deletionStatus, "active");
  assert.equal(snapshot.updateCount, 0);
  assert.equal(snapshot.audits.length, 0);
});

test("repeated deletion requests are idempotent and do not append duplicate request audits", async () => {
  const alreadyDeleted = makeAsset({
    deletionStatus: "pending_cleanup",
    deletedAt: "2026-11-28T00:00:00.000Z",
    deletedBy: "admin-1",
    deletionReason: command.reason,
    storageCleanupNextAttemptAt: "2026-11-28T00:00:00.000Z"
  });
  const fixture = makeFixture({ initialAsset: alreadyDeleted });
  const result = await fixture.repository.requestDeletion(assetId, productId, command);
  const snapshot = fixture.snapshot();

  assert.equal(result?.deletionStatus, "pending_cleanup");
  assert.equal(snapshot.updateCount, 0);
  assert.equal(snapshot.audits.length, 0);
});
