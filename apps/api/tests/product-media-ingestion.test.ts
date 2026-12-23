import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { ProductMediaIngestionService } from "../src/domain/product-media-ingestion.js";
import { DrizzleProductMediaAssetRepository } from "../src/db/product-media-asset-repository.js";

const productId = "462d1fd3-46d4-4832-a812-0b538ebd8144";

test("does not ingest media before non-media affiliate eligibility passes", async () => {
  let listed = 0;
  let fetched = 0;
  const storage = { upload: async () => { throw new Error("must not upload"); } } as never;
  const repository = {
    listByProduct: async () => { listed++; return []; },
    findByProductAndHash: async () => undefined,
    save: async () => { throw new Error("must not save"); }
  } as never;
  const fetcher = (async () => { fetched++; throw new Error("must not fetch"); }) as never;
  const service = new ProductMediaIngestionService(storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher);
  await assert.rejects(() => service.ingest({
    productId,
    nonMediaEligibilityPassed: false,
    candidates: [{ kind: "image", url: "https://cdn.example.com/image.png", source: "og" }]
  }), /must pass non-media affiliate eligibility/);
  assert.equal(listed, 0);
  assert.equal(fetched, 0);
});

test("returns an empty result without creating content when no media candidates exist", async () => {
  const repository = { listByProduct: async () => [], findByProductAndHash: async () => undefined, save: async (asset: unknown) => asset } as never;
  const storage = { upload: async () => { throw new Error("no upload expected"); } } as never;
  const service = new ProductMediaIngestionService(storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 });
  const result = await service.ingest({ productId, nonMediaEligibilityPassed: true, candidates: [] });
  assert.deepEqual(result, { stored: [], skipped: [] });
});

test("ingests a valid product video without requiring a product image", async () => {
  // Minimal structurally valid ISO-BMFF: an ftyp box followed by a non-empty mdat box.
  const bytes = Uint8Array.from([
    0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
    0, 0, 0, 9, 0x6d, 0x64, 0x61, 0x74, 1
  ]);
  const uploads: Array<{ key: string; contentType: string }> = [];
  const saved: Array<Record<string, unknown>> = [];
  const storage = {
    upload: async (input: { key: string; contentType: string }) => {
      uploads.push({ key: input.key, contentType: input.contentType });
      return { bucket: "affiliate-media", key: input.key };
    },
    remove: async () => {}
  } as never;
  const repository = {
    listByProduct: async () => [],
    findByProductAndHash: async () => undefined,
    save: async (asset: Record<string, unknown>) => { saved.push(asset); return asset; }
  } as never;
  const fetcher = (async () => ({ status: 200, headers: {}, url: "https://cdn.example.com/product.mp4", bytes })) as never;
  const service = new ProductMediaIngestionService(
    storage,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "video",
      url: "https://cdn.example.com/product.mp4",
      source: "og",
      importProvenance: {
        provider: "shopee-affiliate-csv",
        sourceReference: "export-2026-11-24.csv",
        importedAt: "2026-11-24T02:00:00.000Z"
      }
    }]
  });

  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.kind, "video");
  assert.equal(result.stored[0]?.mimeType, "video/mp4");
  assert.equal(result.skipped.length, 0);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]?.contentType, "video/mp4");
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.rightsStatus, "unverified");
  assert.equal(saved[0]?.rightsBasis, null);
  assert.equal(saved[0]?.rightsEvidenceUrl, null);
  assert.equal(saved[0]?.sourceImportProvider, "shopee-affiliate-csv");
  assert.equal(saved[0]?.sourceImportReference, "export-2026-11-24.csv");
  assert.equal(saved[0]?.sourceImportedAt, "2026-11-24T02:00:00.000Z");
});


test("concurrent duplicate ingestion cannot remove the object stored by the winning insert", async () => {
  const bytes = Uint8Array.from([
    0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
    0, 0, 0, 9, 0x6d, 0x64, 0x61, 0x74, 1
  ]);
  const uploads: string[] = [];
  const removed: string[] = [];
  const saved: Array<Record<string, unknown>> = [];
  let findCount = 0;
  let releaseFinds!: () => void;
  const bothFinds = new Promise<void>((resolve) => { releaseFinds = resolve; });
  const storage = {
    upload: async (input: { key: string }) => {
      uploads.push(input.key);
      return { bucket: "affiliate-media", key: input.key };
    },
    remove: async (key: string) => { removed.push(key); }
  } as never;
  const repository = {
    listByProduct: async () => [],
    findByProductAndHash: async () => {
      findCount += 1;
      if (findCount === 2) releaseFinds();
      await bothFinds;
      return undefined;
    },
    save: async (asset: Record<string, unknown>) => {
      const existing = saved.find((item) => item.sha256 === asset.sha256);
      if (existing) return existing;
      saved.push(asset);
      return asset;
    }
  } as never;
  const fetcher = (async () => ({ status: 200, headers: {}, url: "https://cdn.example.com/product.mp4", bytes })) as never;
  const makeService = () => new ProductMediaIngestionService(
    storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher
  );
  const input = {
    productId, nonMediaEligibilityPassed: true,
    candidates: [{ kind: "video" as const, url: "https://cdn.example.com/product.mp4", source: "catalog" as const }]
  };

  const results = await Promise.all([makeService().ingest(input), makeService().ingest(input)]);
  assert.equal(results.filter((result) => result.stored.length === 1).length, 2);
  assert.equal(results[0]?.stored[0]?.objectKey, results[1]?.stored[0]?.objectKey);
  assert.equal(uploads.length, 2);
  assert.notEqual(uploads[0], uploads[1]);
  assert.equal(removed.length, 1);
  assert.notEqual(removed[0], saved[0]?.objectKey);
  assert.equal(saved.length, 1);
});


const reviewAsset = (overrides: Record<string, unknown> = {}) => ({
  id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
  productId,
  kind: "image",
  bucket: "affiliate-media",
  objectKey: `products/${productId}/asset.jpg`,
  mimeType: "image/jpeg",
  byteSize: 128,
  sha256: "d".repeat(64),
  sourceUrl: "https://cdn.example.com/product.jpg",
  sourcePublisher: null,
  rightsStatus: "unverified",
  rightsBasis: null,
  rightsEvidenceUrl: null,
  rightsVerifiedAt: null,
  createdAt: "2026-11-03T00:00:00.000Z",
  ...overrides
});

const makeRightsReviewRepository = (initial: ReturnType<typeof reviewAsset> | undefined, failAuditInsert = false, productMatches = true) => {
  let asset = initial ? structuredClone(initial) : undefined;
  const audits: Array<Record<string, unknown>> = [];
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({
            for: async () => asset && productMatches ? [structuredClone(asset)] : []
          })
        })
      })
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            if (!asset) return [];
            asset = { ...asset, ...values };
            return [structuredClone(asset)];
          }
        })
      })
    }),
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        if (failAuditInsert) throw new Error("injected audit insert failure");
        audits.push(structuredClone(row));
      }
    })
  };
  const db = {
    transaction: async (work: (executor: typeof tx) => Promise<unknown>) => {
      const beforeAsset = asset ? structuredClone(asset) : undefined;
      const beforeAuditCount = audits.length;
      try {
        return await work(tx);
      } catch (error) {
        asset = beforeAsset;
        audits.splice(beforeAuditCount);
        throw error;
      }
    }
  };
  return {
    repository: new DrizzleProductMediaAssetRepository(db as never),
    snapshot: () => ({ asset: asset ? structuredClone(asset) : undefined, audits: structuredClone(audits) })
  };
};

test("rights verification atomically updates the asset and appends one provenance audit", async () => {
  const fixture = makeRightsReviewRepository(reviewAsset({ sourcePublisher: "Product owner" }));
  const reviewed = await fixture.repository.reviewRights(reviewAsset().id, productId, {
    status: "verified",
    rightsBasis: "explicit_permission",
    rightsEvidenceUrl: "https://example.com/permission",
    sourcePublisher: "Product owner",
    actorId: "admin-42",
    actorRole: "admin",
    reason: "Written permission checked"
  });

  const snapshot = fixture.snapshot();
  assert.equal(reviewed?.rightsStatus, "verified");
  assert.equal(snapshot.asset?.rightsStatus, "verified");
  assert.equal(snapshot.audits.length, 1);
  assert.equal(snapshot.audits[0]?.actorId, "admin-42");
  assert.equal(snapshot.audits[0]?.actorRole, "admin");
  assert.equal(snapshot.audits[0]?.action, "verify");
  assert.equal(snapshot.audits[0]?.reason, "Written permission checked");
  assert.equal(snapshot.audits[0]?.previousRightsStatus, "unverified");
  assert.equal(snapshot.audits[0]?.newRightsStatus, "verified");
  assert.equal(snapshot.audits[0]?.rightsBasis, "explicit_permission");
  assert.equal(snapshot.audits[0]?.rightsEvidenceUrl, "https://example.com/permission");
  assert.equal(snapshot.audits[0]?.sourcePublisher, "Product owner");
});

test("audit insert failure rolls back the product media rights update", async () => {
  const original = reviewAsset({
    sourcePublisher: "Example Publisher",
    sourceLandingPageUrl: "https://example.com/product",
    sourceLicense: "CC BY 4.0",
    sourceLicenseUrl: "https://example.com/license"
  });
  const fixture = makeRightsReviewRepository(original, true);
  await assert.rejects(() => fixture.repository.reviewRights(original.id, productId, {
    status: "verified",
    rightsBasis: "license",
    rightsEvidenceUrl: "https://example.com/license",
    sourcePublisher: "Example Publisher",
    actorId: "admin-42",
    actorRole: "admin",
    reason: "Inspected the exact source license terms"
  }), /injected audit insert failure/);

  const snapshot = fixture.snapshot();
  assert.deepEqual(snapshot.asset, original);
  assert.equal(snapshot.audits.length, 0);
});

test("revoking rights preserves the original evidence and publisher in asset and audit snapshot", async () => {
  const original = reviewAsset({
    rightsStatus: "verified",
    rightsBasis: "license",
    rightsEvidenceUrl: "https://example.com/license",
    rightsVerifiedAt: "2026-11-02T12:00:00.000Z",
    sourcePublisher: "Licensed publisher"
  });
  const fixture = makeRightsReviewRepository(original);
  await fixture.repository.reviewRights(original.id, productId, {
    status: "revoked",
    actorId: "admin-77",
    actorRole: "admin",
    reason: "Permission withdrawn"
  });

  const snapshot = fixture.snapshot();
  assert.equal(snapshot.asset?.rightsStatus, "revoked");
  assert.equal(snapshot.asset?.rightsBasis, original.rightsBasis);
  assert.equal(snapshot.asset?.rightsEvidenceUrl, original.rightsEvidenceUrl);
  assert.equal(snapshot.asset?.rightsVerifiedAt, original.rightsVerifiedAt);
  assert.equal(snapshot.asset?.sourcePublisher, original.sourcePublisher);
  assert.equal(snapshot.audits.length, 1);
  assert.equal(snapshot.audits[0]?.action, "revoke");
  assert.equal(snapshot.audits[0]?.previousRightsStatus, "verified");
  assert.equal(snapshot.audits[0]?.newRightsStatus, "revoked");
  assert.equal(snapshot.audits[0]?.rightsBasis, original.rightsBasis);
  assert.equal(snapshot.audits[0]?.rightsEvidenceUrl, original.rightsEvidenceUrl);
  assert.equal(snapshot.audits[0]?.sourcePublisher, original.sourcePublisher);
});

test("a product mismatch leaves the media asset and rights audit untouched", async () => {
  const original = reviewAsset();
  const fixture = makeRightsReviewRepository(original, false, false);
  const reviewed = await fixture.repository.reviewRights(original.id, productId, {
    status: "verified",
    rightsBasis: "user_owned",
    actorId: "admin-42",
    actorRole: "admin",
    reason: "Mismatch probe"
  });
  assert.equal(reviewed, undefined);
  assert.deepEqual(fixture.snapshot(), { asset: original, audits: [] });
});

test("persists image dimensions extracted from downloaded PNG bytes", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const stored: Array<Record<string, unknown>> = [];
  const storage = {
    upload: async (input: { key: string; contentType: string }) => ({ bucket: "affiliate-media", key: input.key }),
    remove: async () => {}
  } as never;
  const repository = {
    findByProductAndHash: async () => undefined,
    save: async (asset: Record<string, unknown>) => { stored.push(asset); return asset; }
  } as never;
  const fetcher = (async () => ({ status: 200, headers: {}, url: "https://cdn.example.com/product.png", bytes: png })) as never;
  const service = new ProductMediaIngestionService(storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher);
  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{ kind: "image", url: "https://cdn.example.com/product.png", source: "catalog" }]
  });
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.width, 1);
  assert.equal(result.stored[0]?.height, 1);
  assert.equal(result.stored[0]?.durationMs, null);
  assert.equal(result.stored[0]?.hasAudio, null);
  assert.equal(stored.length, 1);
});


test("preserves reviewed catalog provenance without verifying publication rights", async () => {
  const bytes = Uint8Array.from([
    0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
    0, 0, 0, 9, 0x6d, 0x64, 0x61, 0x74, 1
  ]);
  const saved: Array<Record<string, unknown>> = [];
  const storage = {
    upload: async ({ key }: { key: string }) => ({ bucket: "affiliate-media", key }),
    remove: async () => {}
  } as never;
  const repository = {
    findByProductAndHash: async () => undefined,
    save: async (asset: Record<string, unknown>) => { saved.push(asset); return asset; }
  } as never;
  const fetcher = (async () => ({ status: 200, headers: {}, url: "https://upload.wikimedia.org/file.mp4", bytes })) as never;
  const service = new ProductMediaIngestionService(storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher);
  const result = await service.ingest({
    productId, nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "video", url: "https://upload.wikimedia.org/file.mp4", source: "catalog",
      provenance: {
        provider: "wikimedia_commons", candidateId: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
        landingPageUrl: "https://commons.wikimedia.org/wiki/File:Example.mp4",
        title: "Example product media", query: "example product",
        creator: "Creator Name", creatorUrl: "https://commons.wikimedia.org/wiki/User:Creator",
        license: "CC-BY-SA", licenseVersion: "4.0",
        licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
        sourcePublisher: "Wikimedia Commons"
      }
    }]
  });
  assert.equal(result.stored.length, 1);
  assert.equal(saved[0]?.sourceProvider, "wikimedia_commons");
  assert.equal(saved[0]?.sourceLandingPageUrl, "https://commons.wikimedia.org/wiki/File:Example.mp4");
  assert.equal(saved[0]?.sourceTitle, "Example product media");
  assert.equal(saved[0]?.sourceQuery, "example product");
  assert.equal(saved[0]?.sourceCreator, "Creator Name");
  assert.equal(saved[0]?.sourceCreatorUrl, "https://commons.wikimedia.org/wiki/User:Creator");
  assert.equal(saved[0]?.sourceLicense, "CC-BY-SA");
  assert.equal(saved[0]?.sourceLicenseVersion, "4.0");
  assert.equal(saved[0]?.sourceLicenseUrl, "https://creativecommons.org/licenses/by-sa/4.0/");
  assert.equal(saved[0]?.sourcePublisher, "Wikimedia Commons");
  assert.equal(saved[0]?.rightsStatus, "unverified");
  assert.equal(saved[0]?.rightsBasis, null);
  assert.equal(saved[0]?.rightsEvidenceUrl, null);
});

test("links candidate provenance to a matching existing unverified asset without duplicating storage", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const sha256 = createHash("sha256").update(png).digest("hex");
  const prior = {
    id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001", productId, kind: "image" as const,
    bucket: "affiliate-media", objectKey: `products/${productId}/existing.png`, mimeType: "image/png" as const,
    byteSize: png.byteLength, sha256, sourceUrl: "https://cdn.example.com/old-source.png", sourcePublisher: null,
    rightsStatus: "unverified" as const, rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
    createdAt: "2026-11-03T00:00:00.000Z"
  };
  let attached: Record<string, unknown> | undefined;
  const repository = {
    listByProduct: async () => [],
    findByProductAndHash: async () => prior,
    attachCandidateProvenance: async (_productId: string, _hash: string, sourceUrl: string, provenance: Record<string, unknown>) => {
      attached = { ...prior, sourceUrl, ...provenance, sourceProvider: provenance.provider, sourceCandidateId: provenance.candidateId,
        sourceLandingPageUrl: provenance.landingPageUrl, sourceTitle: provenance.title, sourceQuery: provenance.query,
        sourceCreator: provenance.creator, sourceCreatorUrl: provenance.creatorUrl, sourceLicense: provenance.license,
        sourceLicenseVersion: provenance.licenseVersion, sourceLicenseUrl: provenance.licenseUrl };
      return attached;
    },
    save: async () => { throw new Error("existing asset should not be saved again"); }
  } as never;
  const storage = { upload: async () => { throw new Error("existing asset should not be uploaded again"); } } as never;
  const fetcher = (async () => ({ status: 200, headers: {}, url: "https://cdn.example.com/candidate.png", bytes: png })) as never;
  const service = new ProductMediaIngestionService(storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher);
  const result = await service.ingest({
    productId, nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "image", url: "https://cdn.example.com/candidate.png", source: "catalog",
      provenance: {
        provider: "wikimedia_commons", candidateId: "22222222-2222-4222-8222-222222222222",
        landingPageUrl: "https://commons.wikimedia.org/wiki/File:sample.png", title: "Sample",
        query: "sample product", creator: "Creator", creatorUrl: null, license: "CC-BY-SA",
        licenseVersion: "4.0", licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
        sourcePublisher: "Wikimedia Commons"
      }
    }]
  });
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.id, prior.id);
  assert.equal(result.stored[0]?.sourceCandidateId, "22222222-2222-4222-8222-222222222222");
  assert.equal(result.stored[0]?.rightsStatus, "unverified");
  assert.equal(attached?.sourceUrl, "https://cdn.example.com/candidate.png");
});


test("reuses a previously ingested provider candidate without downloading or uploading it again", async () => {
  const existing = {
    id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
    productId,
    kind: "video" as const,
    bucket: "affiliate-media",
    objectKey: `products/${productId}/existing.mp4`,
    mimeType: "video/mp4" as const,
    byteSize: 256,
    sha256: "a".repeat(64),
    sourceUrl: "https://upload.wikimedia.org/existing.mp4",
    sourcePublisher: "Wikimedia Commons",
    sourceProvider: "wikimedia_commons",
    sourceCandidateId: "8f2d4c5a-6b7e-4f90-8a1b-2c3d4e5f6071",
    sourceLandingPageUrl: "https://commons.wikimedia.org/wiki/File:Existing.mp4",
    rightsStatus: "unverified" as const,
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    createdAt: "2026-11-11T00:00:00.000Z"
  };
  let candidateLookups = 0;
  let downloads = 0;
  let uploads = 0;
  const repository = {
    findBySourceCandidateId: async (candidateId: string) => {
      candidateLookups += 1;
      assert.equal(candidateId, "8f2d4c5a-6b7e-4f90-8a1b-2c3d4e5f6071");
      return existing;
    },
    findByProductAndHash: async () => undefined,
    save: async (asset: unknown) => asset
  } as never;
  const storage = {
    upload: async () => { uploads += 1; throw new Error("existing candidate must not upload"); }
  } as never;
  const fetcher = (async () => { downloads += 1; throw new Error("existing candidate must not download"); }) as never;
  const service = new ProductMediaIngestionService(
    storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "video",
      url: "https://upload.wikimedia.org/existing.mp4",
      source: "catalog",
      provenance: {
        provider: "wikimedia_commons",
        candidateId: "8f2d4c5a-6b7e-4f90-8a1b-2c3d4e5f6071",
        landingPageUrl: "https://commons.wikimedia.org/wiki/File:Existing.mp4",
        title: "Existing media",
        query: "existing product",
        creator: null,
        creatorUrl: null,
        license: null,
        licenseVersion: null,
        licenseUrl: null,
        sourcePublisher: "Wikimedia Commons"
      }
    }]
  });

  assert.deepEqual(result, { stored: [existing], skipped: [] });
  assert.equal(candidateLookups, 1);
  assert.equal(downloads, 0);
  assert.equal(uploads, 0);
});

test("does not reuse a provider candidate asset attached to a different product", async () => {
  const otherProductId = "0a7e5d6c-2f31-4b8a-9c10-123456789abc";
  const candidateId = "8f2d4c5a-6b7e-4f90-8a1b-2c3d4e5f6071";
  const url = "https://upload.wikimedia.org/existing.mp4";
  const existing = {
    id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
    productId: otherProductId
  } as never;
  let lookups = 0;
  let downloads = 0;
  let uploads = 0;
  const repository = {
    findBySourceCandidateId: async (id: string) => {
      lookups += 1;
      assert.equal(id, candidateId);
      return existing;
    },
    findByProductAndHash: async () => undefined,
    save: async () => { throw new Error("mismatched candidate must not be saved"); }
  } as never;
  const storage = {
    upload: async () => { uploads += 1; throw new Error("mismatched candidate must not upload"); }
  } as never;
  const fetcher = (async () => {
    downloads += 1;
    throw new Error("mismatched candidate must not be downloaded");
  }) as never;
  const service = new ProductMediaIngestionService(
    storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "video",
      url,
      source: "catalog",
      provenance: {
        provider: "wikimedia_commons",
        candidateId,
        landingPageUrl: "https://commons.wikimedia.org/wiki/File:Existing.mp4",
        title: "Existing media",
        query: "existing product",
        creator: null,
        creatorUrl: null,
        license: null,
        licenseVersion: null,
        licenseUrl: null,
        sourcePublisher: "Wikimedia Commons"
      }
    }]
  });

  assert.deepEqual(result, {
    stored: [],
    skipped: [{ url, reason: "candidate_asset_product_mismatch" }]
  });
  assert.equal(lookups, 1);
  assert.equal(downloads, 0);
  assert.equal(uploads, 0);
});


test("redacts database errors from persisted media ingestion skip reasons", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const marker = "private-media-ingestion-db-marker";
  const databaseError = new Error(`Failed query: INSERT INTO product_media_assets VALUES ($1); params: ${marker}`);
  databaseError.name = "DatabaseError";
  const removed: string[] = [];
  const storage = {
    upload: async (input: { key: string }) => ({ bucket: "affiliate-media", key: input.key }),
    remove: async (key: string) => { removed.push(key); }
  } as never;
  const repository = {
    listByProduct: async () => [],
    findByProductAndHash: async () => undefined,
    save: async () => { throw databaseError; }
  } as never;
  const fetcher = (async (url: string) => ({
    status: 200,
    headers: { "content-type": "image/png" },
    url,
    bytes: png
  })) as never;
  const service = new ProductMediaIngestionService(
    storage,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{ kind: "image", url: "https://cdn.example.com/image.png", source: "catalog" }]
  });
  const reasons = result.skipped.map((item) => item.reason).join("\\n");

  assert.equal(result.stored.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]?.reason, "Media ingestion failed (DatabaseError).");
  assert.doesNotMatch(reasons, /Failed query|params:|private-media-ingestion-db-marker/i);
  assert.equal(removed.length, 1);
});


test("reuses a previously ingested direct catalog URL without downloading or uploading again", async () => {
  const url = "https://cdn.example.com/direct-product-video.mp4";
  const existing = {
    id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
    productId,
    kind: "video" as const,
    bucket: "affiliate-media",
    objectKey: `products/${productId}/existing.mp4`,
    mimeType: "video/mp4" as const,
    byteSize: 256,
    sha256: "b".repeat(64),
    sourceUrl: url,
    sourcePublisher: null,
    rightsStatus: "unverified" as const,
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    createdAt: "2026-11-23T00:00:00.000Z"
  };
  let sourceLookups = 0;
  let downloads = 0;
  let uploads = 0;
  const repository = {
    findByProductAndSourceUrl: async (id: string, sourceUrl: string, kind: string) => {
      sourceLookups += 1;
      assert.equal(id, productId);
      assert.equal(sourceUrl, url);
      assert.equal(kind, "video");
      return existing;
    },
    findByProductAndHash: async () => undefined,
    save: async (asset: unknown) => asset
  } as never;
  const storage = {
    upload: async () => { uploads += 1; throw new Error("existing direct URL must not upload"); }
  } as never;
  const fetcher = (async () => { downloads += 1; throw new Error("existing direct URL must not download"); }) as never;
  const service = new ProductMediaIngestionService(
    storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{ kind: "video", url, source: "catalog" }]
  });

  assert.deepEqual(result, { stored: [existing], skipped: [] });
  assert.equal(sourceLookups, 1);
  assert.equal(downloads, 0);
  assert.equal(uploads, 0);
});


test("reuses an already stored Shopee CSV media URL without additional egress or storage writes", async () => {
  const url = "https://down-id.img.susercontent.com/file/shopee-product-image.jpg";
  const importedAt = "2026-12-20T10:30:00.000Z";
  const sourceReference = "shopee-affiliate-export-2026-12-20.csv";
  const existing = {
    id: "7f1c4c8d-7a2f-4e61-8b0d-1dcb3b48c001",
    productId,
    kind: "image" as const,
    bucket: "affiliate-media",
    objectKey: `products/${productId}/existing-image.png`,
    mimeType: "image/png" as const,
    byteSize: 256,
    sha256: "c".repeat(64),
    sourceUrl: url,
    sourceImportProvider: "shopee-affiliate-csv",
    sourceImportReference: sourceReference,
    sourceImportedAt: importedAt,
    sourcePublisher: "Shopee",
    rightsStatus: "unverified" as const,
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    createdAt: "2026-12-20T10:31:00.000Z"
  };
  let sourceLookups = 0;
  let downloads = 0;
  let uploads = 0;
  const repository = {
    findByProductAndSourceUrl: async (id: string, sourceUrl: string, kind: string) => {
      sourceLookups += 1;
      assert.equal(id, productId);
      assert.equal(sourceUrl, url);
      assert.equal(kind, "image");
      return existing;
    },
    findByProductAndHash: async () => undefined,
    save: async (asset: unknown) => asset
  } as never;
  const storage = {
    upload: async () => { uploads += 1; throw new Error("existing Shopee media must not upload again"); }
  } as never;
  const fetcher = (async () => {
    downloads += 1;
    throw new Error("existing Shopee media must not be downloaded again");
  }) as never;
  const service = new ProductMediaIngestionService(
    storage, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher
  );

  const result = await service.ingest({
    productId,
    nonMediaEligibilityPassed: true,
    candidates: [{
      kind: "image",
      url,
      source: "catalog",
      importProvenance: {
        provider: "shopee-affiliate-csv",
        sourceReference,
        importedAt
      }
    }]
  });

  assert.deepEqual(result, { stored: [existing], skipped: [] });
  assert.equal(sourceLookups, 1);
  assert.equal(downloads, 0, "reuse must not create additional source-network egress");
  assert.equal(uploads, 0, "reuse must not create another storage write");
  assert.equal(result.stored[0]?.sourceImportProvider, "shopee-affiliate-csv");
  assert.equal(result.stored[0]?.sourceImportReference, sourceReference);
  assert.equal(result.stored[0]?.sourceImportedAt, importedAt);
  assert.equal(result.stored[0]?.rightsStatus, "unverified", "re-use must not upgrade media rights");
});
