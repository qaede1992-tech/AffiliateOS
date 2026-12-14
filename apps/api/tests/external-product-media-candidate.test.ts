import assert from "node:assert/strict";
import test from "node:test";
import type { Product } from "@affiliateos/shared";
import type { ProductMediaCandidateRecord, ProductMediaCandidateRepository } from "../src/domain/product-media-candidate.js";
import { ExternalProductMediaCandidateError, ExternalProductMediaCandidateService } from "../src/domain/external-product-media-candidate.js";

const product = {
  id: "33333333-3333-4333-8333-333333333333",
  status: "active",
  name: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
  category: "Kitchen",
  productUrl: "https://shopee.co.id/product/1087682735/23059146337",
  discoverySignals: { productIdentity: { brand: "GSM" } }
} as unknown as Product;

const input = {
  mediaKind: "image" as const,
  mediaUrl: "https://down-id.img.susercontent.com/file/public-image",
  landingPageUrl: "https://shopee.co.id/GSM-Crisper-Tray-i.1087682735.29266113579",
  title: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
  galleryIndex: 2
};

function makeService(options: { product?: Product; save?: (records: ProductMediaCandidateRecord[]) => Promise<ProductMediaCandidateRecord[]> } = {}) {
  let saved: ProductMediaCandidateRecord[] = [];
  const repository = {
    async saveMany(records: ProductMediaCandidateRecord[]) {
      saved = records;
      return options.save ? options.save(records) : records;
    }
  } as ProductMediaCandidateRepository;
  const service = new ExternalProductMediaCandidateService(
    { async findById() { return options.product ?? product; } },
    repository,
    () => new Date("2026-12-08T00:00:00.000Z")
  );
  return { service, saved: () => saved };
}

test("registers an external Shopee listing as a pending unverified candidate without fetching media", async () => {
  const { service, saved } = makeService();
  const result = await service.register(product.id, input);
  assert.equal(saved().length, 1);
  assert.equal(result.candidate.provider, "external_public_listing");
  assert.equal(result.candidate.reviewStatus, "pending");
  assert.equal(result.candidate.rightsStatus, "unverified");
  assert.equal(result.candidate.mediaKind, "image");
  assert.equal(result.candidate.videoUrl, null);
  assert.deepEqual(result.candidate.sourceMetadata, { marketplace: "shopee", sellerId: "1087682735", itemId: "29266113579", modelId: null, galleryIndex: 2 });
  assert.equal(result.candidate.identityStatus === "rejected", false);
});

test("accepts a same-seller related Shopee listing only as a manual-review lead", async () => {
  const { service, saved } = makeService();
  const result = await service.register(product.id, {
    ...input,
    landingPageUrl: "https://shopee.co.id/GSM-Peniris-Minyak-Cooper-Crisper-Tray-i.1087682735.29266113579",
    title: "GSM Peniris Minyak Cooper Crisper Tray Fika / Peniris makanan Gorengan"
  });
  assert.equal(saved().length, 1);
  assert.equal(result.candidate.identityStatus, "review_required");
  assert.equal(result.candidate.reviewStatus, "pending");
  assert.equal(result.candidate.rightsStatus, "unverified");
  assert.ok(result.candidate.identityReasons.some((reason) => reason.includes("Seller ID sumber sama dengan seller produk")));
  assert.ok(result.candidate.identityReasons.some((reason) => reason.includes("Kemiripan visual 50–70%")));
});

test("extracts seller provenance from both Shopee product path and listing slug formats", async () => {
  const { service } = makeService();
  const pathResult = await service.register(product.id, { ...input, landingPageUrl: "https://shopee.co.id/product/1087682735/29266113579" });
  assert.ok(pathResult.candidate.identityReasons.some((reason) => reason.includes("Seller ID sumber sama dengan seller produk")));
  const slugResult = await service.register(product.id, input);
  assert.ok(slugResult.candidate.identityReasons.some((reason) => reason.includes("Seller ID sumber sama dengan seller produk")));
});

test("extracts Shopee model id from the source URL without treating it as target item identity", async () => {
  const { service } = makeService();
  const result = await service.register(product.id, { ...input, landingPageUrl: "https://shopee.co.id/item-i.1087682735.29266113579?extraParams=%7B%22display_model_id%22%3A431535459369%7D" });
  assert.deepEqual(result.candidate.sourceMetadata, { marketplace: "shopee", sellerId: "1087682735", itemId: "29266113579", modelId: "431535459369", galleryIndex: 2 });
  assert.notEqual(result.candidate.sourceMetadata?.itemId, "23059146337");
});

test("admits unrelated Shopee listing titles as manual visual-review leads", async () => {
  const { service, saved } = makeService();
  const result = await service.register(product.id, { ...input, title: "Wireless Bluetooth Earbuds" });
  assert.equal(saved().length, 1);
  assert.equal(result.candidate.identityStatus, "review_required");
  assert.equal(result.candidate.identityScore, 0);
  assert.equal(result.candidate.reviewStatus, "pending");
  assert.equal(result.candidate.rightsStatus, "unverified");
  assert.ok(result.candidate.identityReasons.some((reason) => reason.includes("bukan skor visual")));
});

test("rejects non-Shopee landing pages and non-public media URLs", async () => {
  const { service, saved } = makeService();
  await assert.rejects(
    () => service.register(product.id, { ...input, landingPageUrl: "https://example.com/item" }),
    (error: unknown) => error instanceof ExternalProductMediaCandidateError && error.code === "INVALID_SOURCE_URL"
  );
  await assert.rejects(
    () => service.register(product.id, { ...input, mediaUrl: "https://127.0.0.1/private" }),
    (error: unknown) => error instanceof ExternalProductMediaCandidateError && error.code === "INVALID_SOURCE_URL"
  );
  assert.equal(saved().length, 0);
});

test("does not accept an inactive product or a non-Shopee product", async () => {
  const inactive = makeService({ product: { ...product, status: "inactive" } as Product });
  await assert.rejects(() => inactive.service.register(product.id, input),
    (error: unknown) => error instanceof ExternalProductMediaCandidateError && error.code === "PRODUCT_INACTIVE");
  const other = makeService({ product: { ...product, productUrl: "https://example.com/item" } as Product });
  await assert.rejects(() => other.service.register(product.id, input),
    (error: unknown) => error instanceof ExternalProductMediaCandidateError && error.code === "NOT_SHOPEE_PRODUCT");
});

test("preserves a stable discovery candidate ID across retries", async () => {
  const { service, saved } = makeService();
  const candidateId = "8f5c3d2a-6b1e-4a9c-8d7e-1234567890ab";
  const first = await service.register(product.id, { ...input, candidateId });
  const second = await service.register(product.id, { ...input, candidateId });
  assert.equal(first.candidate.id, candidateId);
  assert.equal(second.candidate.id, candidateId);
  assert.equal(saved().length, 1);
});

test("rejects malformed externally supplied candidate IDs", async () => {
  const { service, saved } = makeService();
  await assert.rejects(
    () => service.register(product.id, { ...input, candidateId: "not-a-uuid" }),
    (error: unknown) => error instanceof ExternalProductMediaCandidateError && error.code === "INVALID_SOURCE_URL"
  );
  assert.equal(saved().length, 0);
});
