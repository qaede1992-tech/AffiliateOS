import assert from "node:assert/strict";
import test from "node:test";
import type { Campaign, Content, Product } from "@affiliateos/shared";
import { ContentService } from "../src/domain/content.js";
import { InMemoryMediaAssetRepository, InMemoryRepository } from "../src/domain/repository.js";
import type { ProductMediaAssetRepository } from "../src/domain/product-media-ingestion.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";

const productId = "11111111-1111-4111-8111-111111111111";
const contentId = "22222222-2222-4222-8222-222222222222";
const manualAssetId = "33333333-3333-4333-8333-333333333333";

async function setup(options: { imageUrl?: string; videoUrl?: string; mediaAssetIds?: string[] } = {}) {
  const product: Product = {
    id: productId, marketplaceId: "44444444-4444-4444-8444-444444444444",
    externalProductId: "test-product", name: "Test product", priceCents: 1000,
    currency: "IDR", reviewCount: 0, soldCount: 0, productUrl: "https://shop.example/product",
    status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    ...(options.imageUrl === undefined ? {} : { imageUrl: options.imageUrl }),
    ...(options.videoUrl === undefined ? {} : { videoUrl: options.videoUrl })
  };
  const content: Content = {
    id: contentId, productId, platform: "instagram", contentType: "affiliate-promotion",
    status: "draft", mediaAssetIds: options.mediaAssetIds,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
  };
  const contents = new InMemoryRepository<Content>();
  const products = new InMemoryRepository<Product>();
  const campaigns = new InMemoryRepository<Campaign>();
  const mediaAssets = new InMemoryMediaAssetRepository();
  await contents.save(content);
  await products.save(product);
  const service = new ContentService(contents, campaigns, products, mediaAssets);
  return { service, contents, mediaAssets, product, content, contentId };
}

test("attaches a product image URL and reuses it on repeated selection", async () => {
  const { service, mediaAssets, contentId } = await setup({ imageUrl: "https://cdn.example.com/image.jpg" });
  const first = await service.attachProductMedia(contentId, ["image"]);
  const second = await service.attachProductMedia(contentId, ["image"]);
  assert.equal((await mediaAssets.listByContent(contentId)).length, 1);
  assert.deepEqual(first.attachedMediaAssetIds, second.attachedMediaAssetIds);
  assert.equal(second.content.mediaAssetIds?.length, 1);
});

test("attaches video URL without disturbing manually assigned media IDs", async () => {
  const { service, mediaAssets, contentId, contents, content } = await setup({
    videoUrl: "https://cdn.example.com/video.mp4", mediaAssetIds: [manualAssetId]
  });
  await mediaAssets.save({
    id: manualAssetId, contentId, kind: "image", source: "url",
    reference: "https://cdn.example.com/manual.jpg",
    createdAt: content.createdAt, updatedAt: content.updatedAt
  });
  const result = await service.attachProductMedia(contentId, ["video"]);
  assert.deepEqual(result.content.mediaAssetIds, [manualAssetId, result.attachedMediaAssetIds[0]]);
  assert.equal((await mediaAssets.listByContent(contentId)).length, 2);
  assert.equal((await contents.findById(contentId))?.mediaAssetIds?.length, 2);
});

test("rejects a selected product media kind when its URL is missing", async () => {
  const { service, mediaAssets, contentId } = await setup();
  await assert.rejects(
    service.attachProductMedia(contentId, ["image"]),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "PRODUCT_MEDIA_NOT_AVAILABLE")
  );
  assert.equal((await mediaAssets.listByContent(contentId)).length, 0);
});

test("does not partially attach image when a requested video URL is missing", async () => {
  const { service, mediaAssets, contentId } = await setup({ imageUrl: "https://cdn.example.com/image.jpg" });
  await assert.rejects(service.attachProductMedia(contentId, ["image", "video"]));
  assert.equal((await mediaAssets.listByContent(contentId)).length, 0);
});

test("attaches a changed product URL as a new asset without deleting the previous one", async () => {
  const { service, mediaAssets, product, contentId } = await setup({ imageUrl: "https://cdn.example.com/old.jpg" });
  const first = await service.attachProductMedia(contentId, ["image"]);
  const updatedProduct = { ...product, imageUrl: "https://cdn.example.com/new.jpg" };
  const products = new InMemoryRepository<Product>();
  await products.save(updatedProduct);
  const content = await service.get(contentId);
  const contents = new InMemoryRepository<Content>();
  await contents.save(content);
  const serviceWithExistingContent = new ContentService(contents, new InMemoryRepository<Campaign>(), products, mediaAssets);
  const second = await serviceWithExistingContent.attachProductMedia(contentId, ["image"]);
  assert.notDeepEqual(first.attachedMediaAssetIds, second.attachedMediaAssetIds);
  assert.equal((await mediaAssets.listByContent(contentId)).length, 2);
});

test("rejects an insecure product media URL", async () => {
  const { service, mediaAssets, contentId } = await setup({ imageUrl: "http://cdn.example/image.jpg" });
  await assert.rejects(
    service.attachProductMedia(contentId, ["image"]),
    (error: unknown) => Boolean(error && typeof error === "object" && "code" in error && error.code === "INVALID_PRODUCT_MEDIA_URL")
  );
  assert.equal((await mediaAssets.listByContent(contentId)).length, 0);
});

test("attaches active snapshot-matched stored product media even when rights metadata is unverified", async () => {
  const { contents, mediaAssets, contentId, product } = await setup();
  const snapshot = {
    version: 1 as const, productName: product.name, externalProductId: product.externalProductId,
    brand: null, model: null, sku: null, variant: null
  };
  const hash = hashProductMediaIdentitySnapshot(snapshot);
  const storedAsset = {
    id: "55555555-5555-4555-8555-555555555555", productId, kind: "image" as const,
    bucket: "local-volume", storageBackend: "local_volume" as const, objectKey: "opaque-image-key.jpg",
    mimeType: "image/jpeg" as const, byteSize: 1234, width: 800, height: 800,
    durationMs: null, hasAudio: null, sha256: "a".repeat(64),
    sourceUrl: "https://media.example.com/source.jpg", sourcePublisher: null,
    sourceProvider: "external_public_listing", rightsStatus: "unverified" as const,
    rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
    identityStatus: "verified" as const, identityReviewedBy: "reviewer",
    identityReviewedAt: "2026-01-01T00:00:00.000Z",
    identityReviewReason: "The visible product model and packaging match the selected product.",
    productIdentitySnapshot: snapshot, productIdentitySnapshotHash: hash,
    deletionStatus: "active" as const, createdAt: "2026-01-01T00:00:00.000Z"
  };
  const productMediaAssets = {
    listByProduct: async () => [storedAsset],
    getCurrentProductIdentitySnapshot: async () => ({ snapshot, hash })
  } as unknown as ProductMediaAssetRepository;
  const service = new ContentService(contents, new InMemoryRepository<Campaign>(), new InMemoryRepository<Product>(), mediaAssets, productMediaAssets);
  await new InMemoryRepository<Product>().save(product);
  // Reuse the product repository from setup so the service resolves the linked product.
  const products = new InMemoryRepository<Product>();
  await products.save(product);
  const linkedService = new ContentService(contents, new InMemoryRepository<Campaign>(), products, mediaAssets, productMediaAssets);
  const first = await linkedService.attachProductMedia(contentId, ["image"]);
  const second = await linkedService.attachProductMedia(contentId, ["image"]);
  assert.equal((await mediaAssets.listByContent(contentId)).length, 1);
  assert.deepEqual(first.attachedMediaAssetIds, second.attachedMediaAssetIds);
  const attached = await mediaAssets.findById(first.attachedMediaAssetIds[0]!);
  assert.equal(attached?.source, "object-storage");
  assert.equal(attached?.reference, "local-volume/opaque-image-key.jpg");
  assert.equal(attached?.mimeType, "image/jpeg");
  assert.equal(attached?.widthPx, 800);
});
