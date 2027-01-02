import test from "node:test";
import assert from "node:assert/strict";
import { ProductImageGenerationError, ProductImageGenerationService } from "../src/domain/product-image-generation.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../src/domain/product-media-ingestion.js";
import { hasVerifiedProductIdentity } from "../src/domain/product-media-publication-rights.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";

const productId = "11111111-1111-4111-8111-111111111111";
const referenceId = "22222222-2222-4222-8222-222222222222";
const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XioAAAAASUVORK5CYII=", "base64"));

const identitySnapshot = { version: 1 as const, productName: "Reference product", externalProductId: "external-reference", brand: null, model: null, sku: null, variant: null };
const makeReference = (overrides: Partial<ProductMediaAsset> = {}): ProductMediaAsset => ({
  id: referenceId,
  productId,
  kind: "image",
  bucket: "local-volume",
  storageBackend: "local_volume",
  objectKey: `${referenceId}.png`,
  mimeType: "image/png",
  byteSize: png.byteLength,
  width: 1,
  height: 1,
  durationMs: null,
  hasAudio: null,
  sha256: "a".repeat(64),
  sourceUrl: "user-upload://reference",
  sourcePublisher: "user",
  sourceProvider: "user_upload",
  rightsStatus: "verified",
  rightsBasis: "user_owned",
  rightsEvidenceUrl: "https://evidence.example/ownership",
  rightsVerifiedAt: new Date(Date.now() - 1000).toISOString(),
  identityStatus: "verified",
  identityReviewedBy: "test-reviewer",
  identityReviewedAt: "2026-11-03T00:00:00.000Z",
  identityReviewReason: "Fixture product identity checked against the linked listing.",
  productIdentitySnapshot: identitySnapshot,
  productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
  createdAt: new Date().toISOString(),
  ...overrides
});

const makeHarness = (reference = makeReference()) => {
  const saved: ProductMediaAsset[] = [];
  let providerCalls = 0;
  const assets: ProductMediaAssetRepository = {
    async findByProductAndHash(_id, hash) { return saved.find((asset) => asset.sha256 === hash); },
    async listByProduct() { return [reference, ...saved]; },
    async getCurrentProductIdentitySnapshot() {
      return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) };
    },
    async save(asset) { saved.push(asset); return asset; }
  };
  const storage = {
    bucketName: "local-volume",
    async download() { return png; },
    async upload(input: { key: string; bytes: Uint8Array; contentType: string }) {
      assert.equal(input.contentType, "image/png");
      return { backend: "local_volume", bucket: "local-volume", key: input.key };
    },
    async remove() {}
  };
  const service = new ProductImageGenerationService(
    { async findById() { return { id: productId }; } },
    assets,
    storage,
    {
      apiKey: "test-key",
      fetchImpl: async (url, init) => {
        providerCalls++;
        assert.equal(url, "https://api.openai.com/v1/images/edits");
        assert.equal(init?.method, "POST");
        const form = init?.body as FormData;
        assert.equal(form.get("model"), "gpt-image-2");
        assert.match(String(form.get("prompt")), /PRODUCT IDENTITY IS THE HIGHEST PRIORITY/);
        assert.equal(form.get("n"), "1");
        return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from(png).toString("base64") }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
    }
  );
  return { service, saved, get providerCalls() { return providerCalls; } };
};

test("AI product image editing does not require rights metadata verification when product identity is current", async () => {
  const harness = makeHarness(makeReference({ rightsStatus: "revoked", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null }));
  const result = await harness.service.generate({ productId, referenceAssetId: referenceId, style: "studio" });
  assert.equal(result.generated, true);
  assert.equal(result.asset?.identityStatus, "pending");
  assert.equal(result.asset?.rightsStatus, "unverified");
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.saved.length, 1);
});

test("AI product image editing still rejects a stale identity snapshot regardless of rights metadata", async () => {
  const harness = makeHarness(makeReference({
    rightsStatus: "revoked",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    productIdentitySnapshotHash: "f".repeat(64)
  }));
  await assert.rejects(
    () => harness.service.generate({ productId, referenceAssetId: referenceId, style: "studio" }),
    (error: unknown) => error instanceof ProductImageGenerationError && error.code === "REFERENCE_NOT_ELIGIBLE"
  );
  assert.equal(harness.providerCalls, 0);
  assert.equal(harness.saved.length, 0);
});

test("AI product image editing stores output as unverified and records reference provenance", async () => {
  const harness = makeHarness();
  const result = await harness.service.generate({ productId, referenceAssetId: referenceId, style: "lifestyle" });
  assert.equal(result.generated, true);
  assert.equal(result.asset?.kind, "image");
  assert.equal(result.asset?.mimeType, "image/png");
  assert.equal(result.asset?.rightsStatus, "unverified");
  assert.equal(result.asset?.rightsBasis, null);
  assert.equal(result.asset?.identityStatus, "pending");
  assert.equal(result.asset?.storageBackend, "local_volume");
  assert.equal(result.asset?.bucket, "local-volume");
  assert.equal(result.asset?.sourceProvider, "openai");
  assert.equal(result.asset?.sourceUrl, `generated:openai-image-edit:${referenceId}`);
  assert.match(result.asset?.sourceTitle ?? "", new RegExp(referenceId));
  assert.equal(harness.providerCalls, 1);
  assert.equal(harness.saved.length, 1);
});

test("AI product image editing rejects a reference asset from another product", async () => {
  const harness = makeHarness(makeReference({ productId: "33333333-3333-4333-8333-333333333333" }));
  await assert.rejects(
    () => harness.service.generate({ productId, referenceAssetId: referenceId, style: "minimal" }),
    (error: unknown) => error instanceof ProductImageGenerationError && error.code === "REFERENCE_NOT_FOUND"
  );
  assert.equal(harness.providerCalls, 0);
});

test("AI-generated derivatives remain blocked until audited identity approval", () => {
  const generated = makeReference({
    sourceUrl: `generated:openai-image-edit:${referenceId}`,
    sourceProvider: "openai",
    sourcePublisher: "AffiliateOS AI",
    rightsStatus: "revoked",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    identityStatus: "pending"
  });
  assert.equal(hasVerifiedProductIdentity(generated), false);
  assert.equal(generated.identityStatus, "pending");
});

test("AI product image requires explicit identity verification before publication", () => {
  const generated = makeReference({
    sourceUrl: `generated:openai-image-edit:${referenceId}`,
    sourceProvider: "openai",
    sourcePublisher: "AffiliateOS AI",
    rightsStatus: "revoked",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    identityStatus: "verified",
    identityReviewedBy: "admin-1",
    identityReviewedAt: new Date(Date.now() - 500).toISOString(),
    identityReviewReason: "Bentuk, warna, logo, dan kemasan cocok dengan foto referensi."
  });
  assert.equal(hasVerifiedProductIdentity(generated), true);
});
