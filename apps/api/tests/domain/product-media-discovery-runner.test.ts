import assert from "node:assert/strict";
import test from "node:test";
import type { Product } from "@affiliateos/shared";
import { ProductMediaDiscoveryRunner, shouldSearchShopeeImageFallback } from "../../src/domain/product-media-discovery-runner.js";
import { resetOpenverseCircuitForTests } from "../../src/domain/openverse-provider-circuit.js";
import type { ProductMediaAsset } from "../../src/domain/product-media-ingestion.js";
import { hashProductMediaIdentitySnapshot } from "../../src/domain/product-media-identity-snapshot.js";

const product: Product = {
  id: "11111111-1111-4111-8111-111111111111", marketplaceId: "market-1", externalProductId: "external-1",
  name: "Demo product", priceCents: 1000, currency: "IDR", reviewCount: 10, soldCount: 100,
  productUrl: "https://shop.example.test/product/1", status: "active",
  createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z"
};

const identitySnapshotFor = (productId: string) => ({
  version: 1 as const,
  productName: "Fixture product",
  externalProductId: productId,
  brand: null,
  model: null,
  sku: null,
  variant: null
});
const withIdentitySnapshot = (asset: ProductMediaAsset): ProductMediaAsset => {
  const productIdentitySnapshot = identitySnapshotFor(asset.productId);
  return {
    ...asset,
    productIdentitySnapshot,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(productIdentitySnapshot)
  };
};

const mp4 = new Uint8Array([
  0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 112, 52, 0, 0,
  0, 0, 0, 9, 109, 100, 97, 116, 1
]);

test("discovers, validates, and stores a public product video", async () => {
  const assets: ProductMediaAsset[] = [];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) { return assets.find((asset) => asset.productId === id && asset.sha256 === hash); },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const uploads: string[] = [];
  const storage = {
    bucketName: "affiliate-media",
    async upload(input: { key: string }) { uploads.push(input.key); return { bucket: "affiliate-media", key: input.key }; },
    async remove() {}
  };
  const fetcher = async (url: string) => url.includes("/product/")
    ? { url, status: 200, headers: { "content-type": "text/html" }, bytes: new TextEncoder().encode('<meta property="og:video" content="https://cdn.example.test/video.mp4">') }
    : { url, status: 200, headers: { "content-type": "video/mp4" }, bytes: mp4 };
  const runner = new ProductMediaDiscoveryRunner(storage as never, repository, { maxImageBytes: 1024, maxVideoBytes: 1024 }, fetcher as never);
  const result = await runner.discover(product, true);
  assert.equal(result.pageFetched, true);
  assert.equal(result.hasVideo, true);
  assert.equal(assets.length, 1);
  assert.equal(assets[0]?.kind, "video");
  assert.equal(uploads.length, 1);
  assert.equal(await runner.hasStoredVideo(product.id), true);
});

test("refuses discovery before non-media eligibility passes", async () => {
  let fetched = false;
  const runner = new ProductMediaDiscoveryRunner({ bucketName: "b", upload: async () => ({ bucket: "b", key: "k" }), remove: async () => {} } as never, {
    async listByProduct() { return []; }, async findByProductAndHash() { return undefined; }, async save(asset: ProductMediaAsset) { return asset; }
  }, { maxImageBytes: 1024, maxVideoBytes: 1024 }, (async () => { fetched = true; throw new Error("should not fetch"); }) as never);
  await assert.rejects(() => runner.discover(product, false), /must pass non-media affiliate eligibility/);
  assert.equal(fetched, false);
});

test("never fetches Shopee product HTML for media extraction", async () => {
  let fetched = false;
  const assets: ProductMediaAsset[] = [];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "b", upload: async () => ({ bucket: "b", key: "k" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async () => { fetched = true; throw new Error("Shopee HTML fetch must not run"); }) as never
  );
  const originalFlag = process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
  process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = "true";
  const result = await runner.discover({ ...product, productUrl: "https://shopee.co.id/product/123/456" }, true);
  assert.equal(fetched, false);
  assert.equal(result.pageFetched, false);
  assert.equal(result.hasVideo, false);
  assert.match(result.skipped[0]?.reason ?? "", /Shopee product-page media extraction is disabled/);
  if (originalFlag === undefined) delete process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
  else process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = originalFlag;
});


test("ingests explicitly supplied Shopee catalog images without fetching product HTML", async () => {
  const assets: ProductMediaAsset[] = [];
  let listCalls = 0;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const repository = {
    async listByProduct(id: string) { listCalls += 1; return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) { return assets.find((asset) => asset.productId === id && asset.sha256 === hash); },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const fetched: string[] = [];
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async (input: { key: string }) => ({ bucket: "affiliate-media", key: input.key }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async (url: string) => {
      fetched.push(url);
      return { url, status: 200, headers: { "content-type": "image/png" }, bytes: png };
    }) as never
  );
  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://cdn.example.test/catalog-image.png",
    discoverySignals: {
      mediaImport: {
        image: {
          source: "shopee-affiliate-csv",
          sourceReference: "source-export.csv",
          importedAt: "2026-11-24T02:00:00.000Z"
        }
      }
    }
  }, true);
  assert.deepEqual(fetched, ["https://cdn.example.test/catalog-image.png"]);
  assert.equal(result.pageFetched, false);
  assert.equal(result.hasVideo, false);
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.kind, "image");
  assert.equal(result.stored[0]?.sourceUrl, "https://cdn.example.test/catalog-image.png");
  assert.equal(result.stored[0]?.sourceImportProvider, "shopee-affiliate-csv");
  assert.equal(result.stored[0]?.sourceImportReference, "source-export.csv");
  assert.equal(result.stored[0]?.sourceImportedAt, "2026-11-24T02:00:00.000Z");
  assert.equal(listCalls, 1, "discovery should reuse the initial asset snapshot instead of re-reading storage metadata");
});

test("skips external catalog discovery when a usable direct media URL is already supplied", async () => {
  const assets: ProductMediaAsset[] = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  let mediaFetches = 0;
  let providerFetches = 0;
  let pendingLookups = 0;
  let candidateWrites = 0;
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) { return assets.find((asset) => asset.productId === id && asset.sha256 === hash); },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const candidateRepository = {
    async hasPendingByProductAndQuery() { pendingLookups++; return false; },
    async listPendingByProduct() { throw new Error("direct media should bypass pending catalog lookup"); },
    async saveMany() { candidateWrites++; return []; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async (input: { key: string }) => ({ bucket: "affiliate-media", key: input.key }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async (url: string) => {
      mediaFetches++;
      return { url, status: 200, headers: { "content-type": "image/png" }, bytes: png };
    }) as never,
    candidateRepository as never,
    { fetchImpl: (async () => { providerFetches++; return new Response("{}", { status: 200 }); }) as typeof fetch }
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://cdn.example.test/catalog-image.png"
  }, true);

  assert.equal(mediaFetches, 1, "the explicitly supplied media file should be ingested");
  assert.equal(providerFetches, 0, "catalog providers should not be called when direct media is available");
  assert.equal(pendingLookups, 0, "direct media should not require a catalog pending-candidate lookup");
  assert.equal(candidateWrites, 0, "direct media should not create redundant catalog candidates");
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.rightsStatus, "unverified", "direct media must not be treated as rights-verified");
});



test("skips external discovery when approved Shopee CSV CDN media is already available", async () => {
  const assets: ProductMediaAsset[] = [];
  let mediaFetches = 0;
  let providerFetches = 0;
  let pendingLookups = 0;
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) { return assets.find((asset) => asset.productId === id && asset.sha256 === hash); },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const candidateRepository = {
    async hasPendingByProductAndQuery() { pendingLookups++; return false; },
    async listPendingByProduct() { throw new Error("CSV media must bypass catalog candidate lookup"); },
    async saveMany() { throw new Error("CSV media must not create redundant catalog candidates"); }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async (input: { key: string }) => ({ bucket: "affiliate-media", key: input.key }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async (url: string) => {
      mediaFetches++;
      return { url, status: 200, headers: { "content-type": "image/png" }, bytes: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64") };
    }) as never,
    candidateRepository as never,
    { fetchImpl: (async () => { providerFetches++; return new Response("{}", { status: 200 }); }) as typeof fetch }
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://down-id.img.susercontent.com/file/product-image.png",
    discoverySignals: {
      mediaImport: {
        image: {
          source: "shopee-affiliate-csv",
          sourceReference: "affiliate-export.csv",
          importedAt: "2026-12-14T00:00:00.000Z"
        }
      }
    }
  }, true);

  assert.equal(mediaFetches, 1, "the approved CSV CDN URL should be ingested directly");
  assert.equal(providerFetches, 0, "external catalog providers should not be called");
  assert.equal(pendingLookups, 0, "no catalog candidate lookup is needed");
  assert.equal(result.pageFetched, false, "Shopee product HTML must not be fetched");
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.sourceImportProvider, "shopee-affiliate-csv");
  assert.equal(result.stored[0]?.sourceImportReference, "affiliate-export.csv");
  assert.equal(result.stored[0]?.rightsStatus, "unverified");
});
test("never downloads Shopee-owned CDN image or video URLs supplied in a product catalog", async () => {
  const assets: ProductMediaAsset[] = [];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  let fetched = false;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unexpected" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async () => { fetched = true; throw new Error("Shopee-owned CDN must not be fetched"); }) as never
  );
  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://cf.shopee.co.id/file/product-image.jpg",
    videoUrl: "https://down-id.img.susercontent.com/file/product-video.mp4"
  }, true);
  assert.equal(fetched, false);
  assert.equal(result.pageFetched, false);
  assert.equal(result.stored.length, 0);
  const blockedShopeeMedia = result.skipped.filter((item) => /Shopee-hosted media requires matching Shopee CSV provenance and an approved public media CDN host./.test(item.reason));
  assert.equal(blockedShopeeMedia.length, 2);
});

test("continues discovering catalog images when an existing video has unverified rights", async () => {
  const existingVideo: ProductMediaAsset = {
    id: "33333333-3333-4333-8333-333333333333",
    productId: product.id,
    kind: "video",
    bucket: "affiliate-media",
    objectKey: `products/${product.id}/existing-video.mp4`,
    mimeType: "video/mp4",
    byteSize: 32,
    sha256: "a".repeat(64),
    sourceUrl: "https://cdn.example.test/video.mp4",
    sourcePublisher: null,
    rightsStatus: "unverified",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    createdAt: "2026-10-30T00:00:00.000Z"
  };
  const assets: ProductMediaAsset[] = [existingVideo];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) { return assets.find((asset) => asset.productId === id && asset.sha256 === hash); },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const fetched: string[] = [];
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async (input: { key: string }) => ({ bucket: "affiliate-media", key: input.key }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async (url: string) => {
      fetched.push(url);
      return { url, status: 200, headers: { "content-type": "image/png" }, bytes: png };
    }) as never
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://cdn.example.test/catalog-image.png"
  }, true);

  assert.deepEqual(fetched, ["https://cdn.example.test/catalog-image.png"]);
  assert.equal(result.pageFetched, false);
  assert.equal(result.hasVideo, true);
  assert.equal(assets.some((asset) => asset.kind === "image"), true);
  assert.equal(assets.find((asset) => asset.kind === "video")?.rightsStatus, "unverified");
});

test("lists stored video product ids with one bulk repository read", async () => {
  const secondProductId = "22222222-2222-4222-8222-222222222222";
  const assets: ProductMediaAsset[] = [
    {
      id: "33333333-3333-4333-8333-333333333333",
      productId: product.id,
      kind: "video",
      bucket: "affiliate-media",
      objectKey: `products/${product.id}/video.mp4`,
      mimeType: "video/mp4",
      byteSize: 32,
      sha256: "a".repeat(64),
      sourceUrl: "https://cdn.example.test/video.mp4",
      sourcePublisher: null,
      rightsStatus: "unverified",
      rightsBasis: null,
      rightsEvidenceUrl: null,
      rightsVerifiedAt: null,
      createdAt: "2026-10-30T00:00:00.000Z"
    },
    {
      id: "44444444-4444-4444-8444-444444444444",
      productId: secondProductId,
      kind: "image",
      bucket: "affiliate-media",
      objectKey: `products/${secondProductId}/image.jpg`,
      mimeType: "image/jpeg",
      byteSize: 32,
      sha256: "b".repeat(64),
      sourceUrl: "https://cdn.example.test/image.jpg",
      sourcePublisher: null,
      rightsStatus: "unverified",
      rightsBasis: null,
      rightsEvidenceUrl: null,
      rightsVerifiedAt: null,
      createdAt: "2026-10-30T00:00:00.000Z"
    }
  ];
  let bulkCalls = 0;
  let perProductCalls = 0;
  const repository = {
    async listByProduct() {
      perProductCalls += 1;
      throw new Error("The bulk lookup should avoid per-product reads.");
    },
    async listByProducts(productIds: string[]) {
      bulkCalls += 1;
      assert.deepEqual(productIds, [product.id, secondProductId]);
      return assets.filter((asset) => productIds.includes(asset.productId));
    },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const storage = {
    bucketName: "affiliate-media",
    async upload(input: { key: string }) { return { bucket: "affiliate-media", key: input.key }; },
    async remove() {}
  };
  const runner = new ProductMediaDiscoveryRunner(
    storage as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );

  assert.deepEqual(await runner.listVideoProductIds([]), []);
  assert.equal(bulkCalls, 0);
  assert.deepEqual(
    await runner.listVideoProductIds([product.id, secondProductId, product.id]),
    [product.id]
  );
  assert.equal(bulkCalls, 1);
  assert.equal(perProductCalls, 0);
});


test("treats media with current product identity as publishable regardless of rights metadata", async () => {
  const productIds = [
    "55555555-5555-4555-8555-555555555555",
    "66666666-6666-4666-8666-666666666666",
    "77777777-7777-4777-8777-777777777777",
    "88888888-8888-4888-8888-888888888888",
    "99999999-9999-4999-8999-999999999991",
    "99999999-9999-4999-8999-999999999992"
  ];
  const baseAsset = {
    id: "99999999-9999-4999-8999-999999999999",
    kind: "image" as const,
    bucket: "affiliate-media",
    objectKey: "products/test/image.jpg",
    mimeType: "image/jpeg",
    byteSize: 32,
    sha256: "c".repeat(64),
    sourceUrl: "https://cdn.example.test/image.jpg",
    sourcePublisher: "Example publisher",
    rightsBasis: "explicit_permission" as const,
    rightsEvidenceUrl: "https://publisher.example.test/permission",
    rightsVerifiedAt: "2026-11-02T00:00:00.000Z",
    identityStatus: "verified",
    identityReviewedBy: "test-reviewer",
    identityReviewedAt: "2026-11-03T00:00:00.000Z",
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    createdAt: "2026-11-02T00:00:00.000Z"
  };
  const assets: ProductMediaAsset[] = [
    withIdentitySnapshot({ ...baseAsset, productId: productIds[0]!, rightsStatus: "unverified" }),
    withIdentitySnapshot({ ...baseAsset, productId: productIds[1]!, rightsStatus: "revoked" }),
    withIdentitySnapshot({ ...baseAsset, productId: productIds[2]!, rightsStatus: "verified" }),
    withIdentitySnapshot({ ...baseAsset, productId: productIds[3]!, rightsStatus: "verified", rightsEvidenceUrl: null }),
    withIdentitySnapshot({ ...baseAsset, productId: productIds[4]!, rightsStatus: "verified", sourcePublisher: null }),
    withIdentitySnapshot({ ...baseAsset, productId: productIds[5]!, rightsStatus: "verified", sourcePublisher: "   " })
  ];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async listByProducts(ids: string[]) { return assets.filter((asset) => ids.includes(asset.productId)); },
    async getCurrentProductIdentitySnapshots(ids: string[]) {
      return assets.filter((asset) => ids.includes(asset.productId)).map((asset) => ({
        productId: asset.productId,
        snapshot: asset.productIdentitySnapshot!,
        hash: asset.productIdentitySnapshotHash!
      }));
    },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );

  assert.deepEqual(await runner.listPublishableMediaProductIds(productIds), productIds);
});


test("treats videos with current product identity as publishable regardless of rights metadata", async () => {
  const productIds = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
  const shared = {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    kind: "video" as const,
    bucket: "affiliate-media",
    objectKey: "products/test/video.mp4",
    mimeType: "video/mp4" as const,
    byteSize: 64,
    sha256: "d".repeat(64),
    sourceUrl: "https://cdn.example.test/video.mp4",
    sourcePublisher: "Example publisher",
    rightsBasis: "license" as const,
    rightsEvidenceUrl: "https://publisher.example.test/license",
    rightsVerifiedAt: "2026-11-02T00:00:00.000Z",
    identityStatus: "verified",
    identityReviewedBy: "test-reviewer",
    identityReviewedAt: "2026-11-03T00:00:00.000Z",
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    createdAt: "2026-11-02T00:00:00.000Z"
  };
  const assets: ProductMediaAsset[] = [
    withIdentitySnapshot({ ...shared, productId: productIds[0]!, rightsStatus: "unverified" }),
    withIdentitySnapshot({ ...shared, productId: productIds[1]!, rightsStatus: "verified" }),
    withIdentitySnapshot({ ...shared, productId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", rightsStatus: "verified", sourcePublisher: null })
  ];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async listByProducts(ids: string[]) { return assets.filter((asset) => ids.includes(asset.productId)); },
    async getCurrentProductIdentitySnapshots(ids: string[]) {
      return assets.filter((asset) => ids.includes(asset.productId)).map((asset) => ({
        productId: asset.productId,
        snapshot: asset.productIdentitySnapshot!,
        hash: asset.productIdentitySnapshotHash!
      }));
    },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );

  assert.deepEqual(await runner.listVideoProductIds(productIds), productIds);
  assert.deepEqual(await runner.listPublishableVideoProductIds([...productIds, "dddddddd-dddd-4ddd-8ddd-dddddddddddd"]), [...productIds, "dddddddd-dddd-4ddd-8ddd-dddddddddddd"]);
});


test("ignores rights evidence timestamps and URLs during product identity media selection", async () => {
  const productIds = [
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1",
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
    "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3"
  ];
  const base = {
    id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    kind: "image" as const,
    bucket: "affiliate-media",
    objectKey: "products/test/image.jpg",
    mimeType: "image/jpeg",
    byteSize: 32,
    sha256: "e".repeat(64),
    sourceUrl: "https://cdn.example.test/image.jpg",
    sourcePublisher: "Example publisher",
    rightsStatus: "verified" as const,
    rightsBasis: "explicit_permission" as const,
    rightsEvidenceUrl: "https://publisher.example.test/permission",
    rightsVerifiedAt: "2026-11-01T00:00:00.000Z",
    identityStatus: "verified",
    identityReviewedBy: "test-reviewer",
    identityReviewedAt: "2026-11-03T00:00:00.000Z",
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    createdAt: "2026-11-02T00:00:00.000Z"
  };
  const assets: ProductMediaAsset[] = [
    withIdentitySnapshot({ ...base, productId: productIds[0]!, rightsVerifiedAt: new Date(Date.now() + 60_000).toISOString() }),
    withIdentitySnapshot({ ...base, productId: productIds[1]!, rightsEvidenceUrl: "https://reviewer:secret@publisher.example.test/permission" }),
    withIdentitySnapshot({ ...base, productId: productIds[2]!, rightsBasis: "unsupported" as ProductMediaAsset["rightsBasis"] })
  ];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async listByProducts(ids: string[]) { return assets.filter((asset) => ids.includes(asset.productId)); },
    async getCurrentProductIdentitySnapshots(ids: string[]) {
      return assets.filter((asset) => ids.includes(asset.productId)).map((asset) => ({
        productId: asset.productId,
        snapshot: asset.productIdentitySnapshot!,
        hash: asset.productIdentitySnapshotHash!
      }));
    },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );

  assert.deepEqual(await runner.listPublishableMediaProductIds(productIds), productIds);
});



test("Shopee media with unverified rights is publishable when product identity is current", async () => {
  const snapshot = identitySnapshotFor(product.id);
  const hash = hashProductMediaIdentitySnapshot(snapshot);
  const asset: ProductMediaAsset = {
    id: "shopee-unverified-asset", productId: product.id, kind: "image", bucket: "affiliate-media",
    objectKey: "products/shopee-unverified/image.jpg", mimeType: "image/jpeg", byteSize: 1024,
    width: 1080, height: 1080, sha256: "f".repeat(64),
    sourceUrl: "https://down-id.img.susercontent.com/file/example", sourceProvider: "shopee-public-page",
    sourcePublisher: "Shopee", sourceLandingPageUrl: "https://shopee.co.id/product/123/456",
    rightsStatus: "unverified", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
    identityStatus: "verified", identityReviewedBy: "test-reviewer",
    identityReviewedAt: new Date().toISOString(),
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    productIdentitySnapshot: snapshot, productIdentitySnapshotHash: hash,
    createdAt: new Date().toISOString()
  };
  const repository = {
    async listByProduct() { return [asset]; },
    async listByProducts() { return [asset]; },
    async getCurrentProductIdentitySnapshots() { return [{ productId: product.id, snapshot, hash }]; },
    async findByProductAndHash() { return asset; },
    async save(value: ProductMediaAsset) { return value; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024, shopeeScrapedMediaAutoPublishEnabled: true }
  );
  const readiness = await runner.getPublicationReadinessSnapshot([product.id], ["instagram"]);
  assert.deepEqual(readiness.publishableMediaProductIds, [product.id]);
  assert.deepEqual(readiness.publishableVideoProductIds, []);
  assert.ok(readiness.mediaReadinessScores[product.id]! > 0);
  assert.deepEqual(await runner.listPublishableMediaProductIds([product.id]), [product.id]);
  assert.ok((await runner.listMediaReadinessScores([product.id], ["instagram"]))[product.id]! > 0);
});

test("scores only current identity-verified persisted media for target platform readiness", async () => {
  const snapshot = identitySnapshotFor(product.id);
  const asset: ProductMediaAsset = {
    id: "asset-1", productId: product.id, kind: "image", bucket: "affiliate-media",
    objectKey: `products/${product.id}/image.jpg`, mimeType: "image/jpeg", byteSize: 1024,
    width: 1080, height: 1080, sha256: "hash", sourceUrl: "https://cdn.example.test/image.jpg",
    sourcePublisher: "Example", rightsStatus: "verified", rightsBasis: "user_owned",
    rightsEvidenceUrl: "https://example.test/rights", rightsVerifiedAt: new Date().toISOString(),
    identityStatus: "verified", identityReviewedBy: "test-reviewer",
    identityReviewedAt: new Date().toISOString(),
    identityReviewReason: "Fixture product identity checked against the linked listing.",
    productIdentitySnapshot: snapshot,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(snapshot),
    createdAt: new Date().toISOString()
  };
  const repository = {
    async listByProduct() { return [asset]; },
    async getCurrentProductIdentitySnapshots() {
      return [{ productId: product.id, snapshot, hash: hashProductMediaIdentitySnapshot(snapshot) }];
    },
    async findByProductAndHash() { return asset; },
    async save(value: ProductMediaAsset) { return value; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "k" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );
  const scores = await runner.listMediaReadinessScores([product.id], ["tiktok"]);
  assert.equal(scores[product.id], 100);
  const revokedRunner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "k" }), remove: async () => {} } as never,
    { ...repository, async listByProduct() { return [{ ...asset, rightsStatus: "revoked" as const }]; } },
    { maxImageBytes: 1024, maxVideoBytes: 1024 }
  );
  const revokedScores = await revokedRunner.listMediaReadinessScores([product.id], ["tiktok"]);
  assert.equal(revokedScores[product.id], 100);
});


test("counts duplicate catalog candidates as discovered without reporting them as newly saved", async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const messages: string[] = [];
  const catalogFetch = async () => new Response("{}", { status: 403 });
  globalThis.fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Cat food bag.jpg",
        imageinfo: [{
          url: "https://upload.wikimedia.org/wikipedia/commons/c/c1/cat-food.jpg",
          thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/cat-food.jpg/800px-cat-food.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Cat_food_bag.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC0" },
            LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
            Artist: { value: "Example creator" }
          }
        }]
      }]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });
  console.info = (message?: unknown) => { messages.push(String(message)); };
  try {
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      { async listByProduct() { return []; }, async findByProductAndHash() { return undefined; }, async save() { throw new Error("No asset ingestion expected"); } },
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      undefined,
      { async saveMany() { return []; }, async listPendingByProduct() { return []; } },
      { fetchImpl: catalogFetch as typeof fetch }
    );
    const result = await runner.discover({
      ...product,
      name: "cat food",
      productUrl: "https://shopee.co.id/product/123/456"
    }, true);
    assert.equal(result.candidatesFound, 1);
    const completed = messages.map((message) => JSON.parse(message) as Record<string, unknown>)
      .find((message) => message.event === "product_media_catalog_search_completed");
    assert.equal(completed?.acceptedCount, 1);
    assert.equal(completed?.savedCount, 0);
    assert.equal(completed?.alreadyPresentCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  }
});


test("does not expose catalog persistence errors in discovery logs or skipped results", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  globalThis.fetch = async () => new Response(JSON.stringify({
    query: {
      pages: [{
        title: "File:Cat food bag.jpg",
        imageinfo: [{
          url: "https://upload.wikimedia.org/wikipedia/commons/c/c1/cat-food.jpg",
          thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/cat-food.jpg/800px-cat-food.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Cat_food_bag.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC0" },
            LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
            Artist: { value: "Example creator" }
          }
        }]
      }]
    }
  }), { status: 200, headers: { "content-type": "application/json" } });
  console.warn = (message?: unknown) => { warnings.push(String(message)); };
  try {
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      { async listByProduct() { return []; }, async findByProductAndHash() { return undefined; }, async save() { throw new Error("No asset ingestion expected"); } },
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      undefined,
      { async saveMany() { throw new Error("insert into product_media_candidates values ($1) -- private-media-index-marker"); }, async listPendingByProduct() { return []; } },
      { fetchImpl: (async () => new Response("{}", { status: 403 })) as typeof fetch }
    );
    const result = await runner.discover({
      ...product,
      name: "cat food",
      productUrl: "https://shopee.co.id/product/123/456"
    }, true);
    assert.equal(result.candidatesFound, 0);
    assert.ok(result.skipped.some((item) => item.reason === "catalog_persistence_failed"));
    assert.doesNotMatch(JSON.stringify(result) + warnings.join("\n"), /insert into|private-media-index-marker|\$1/);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});


test("classifies catalog persistence failures separately and keeps provider errors sanitized", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: string[] = [];
  globalThis.fetch = (async () => new Response(JSON.stringify({
    results: [{
      title: "Demo product",
      url: "https://media.openverse-demo.net/demo.jpg",
      foreign_landing_url: "https://catalog.openverse-demo.net/demo",
      license: "cc0",
      source: "Openverse"
    }]
  }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  console.warn = (message?: unknown) => { warnings.push(String(message)); };

  try {
    const assets: ProductMediaAsset[] = [];
    const assetRepository = {
      async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
    };
    const candidateRepository = {
      async saveMany() { throw new Error('relation "product_media_candidates" does not exist'); },
      async listPendingByProduct() { return []; }
    };
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      assetRepository,
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      undefined,
      candidateRepository as never
    );
    const result = await runner.discover({
      ...product,
      productUrl: "https://shopee.co.id/product/123/456"
    }, true);
    const events = warnings.map((message) => JSON.parse(message) as Record<string, unknown>);
    assert.equal(events.some((event) => event.event === "product_media_catalog_persistence_failed"), true);
    assert.equal(events.some((event) => event.event === "product_media_catalog_search_failed"), false);
    assert.equal(result.skipped.some((item) => item.reason === "catalog_persistence_failed"), true);
    assert.equal(JSON.stringify(events).includes("product_media_candidates"), false);
    assert.equal(result.pageFetched, false);
    assert.equal(result.hasVideo, false);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});


test("persists catalog search cooldown and invalidates it when product identity changes", async () => {
  resetOpenverseCircuitForTests();
  const attempts = new Map<string, { fingerprint: string; nextRetryAt: string }>();
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return { ok: true, json: async () => ({ results: [] }) } as Response;
  };
  const attemptRepository = {
    async claim(input: { productId: string; fingerprint: string; now: string; leaseUntil: string }) {
      const current = attempts.get(input.productId);
      if (current && current.fingerprint === input.fingerprint && current.nextRetryAt > input.now) return false;
      attempts.set(input.productId, { fingerprint: input.fingerprint, nextRetryAt: input.leaseUntil });
      return true;
    },
    async complete(input: { productId: string; fingerprint: string; outcome: string; now: string; nextRetryAt: string }) {
      attempts.set(input.productId, { fingerprint: input.fingerprint, nextRetryAt: input.nextRetryAt });
    }
  };
  const assetRepository = {
    async listByProduct() { return []; },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "b", upload: async () => ({ bucket: "b", key: "k" }), remove: async () => {} } as never,
    assetRepository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    { async saveMany(records: unknown[]) { return records; }, async listPendingByProduct() { return []; } } as never,
    { fetchImpl },
    attemptRepository
  );
  const shopeeProduct = { ...product, productUrl: "https://shopee.co.id/product/123/456" };

  await runner.discover(shopeeProduct, true);
  await runner.discover(shopeeProduct, true);
  assert.equal(fetchCount, 1, "unchanged product should not repeat an empty catalog search");

  await runner.discover({ ...shopeeProduct, name: "Demo product updated" }, true);
  assert.equal(fetchCount, 2, "changed product identity should invalidate the old cooldown");
});





test("stale pending media candidates do not suppress discovery for changed product identity", async () => {
  let providerCalls = 0;
  let checkedQuery = "";
  const candidateRepository = {
    async hasPendingByProductAndQuery(_productId: string, query: string) {
      checkedQuery = query;
      return false;
    },
    async listPendingByProduct() {
      throw new Error("targeted lookup should not load pending rows");
    },
    async saveMany() { return []; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    candidateRepository as never,
    { fetchImpl: (async () => {
      providerCalls++;
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch }
  );

  const result = await runner.discover({
    ...product,
    name: "Updated demo product",
    productUrl: "https://shopee.co.id/product/123/456"
  }, true);

  assert.equal(checkedQuery, "updated demo product");
  assert.equal(providerCalls, 1, "a changed identity query should start a fresh catalog search");
  assert.equal(result.candidatesFound, 0);
});

test("uses the canonical query for pending-candidate suppression on the targeted Shopee Rak Lipstick", async () => {
  let checkedQuery = "";
  let providerCalls = 0;
  const targetProduct = {
    ...product,
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006",
    productUrl: "https://shopee.co.id/product/1317227275/24238145197"
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    {
      async hasPendingByProductAndQuery(_productId: string, query: string) {
        checkedQuery = query;
        return query === targetProduct.name;
      },
      async listPendingByProduct() { return []; },
      async saveMany() { return []; }
    } as never,
    { fetchImpl: (async () => {
      providerCalls++;
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch }
  );

  await runner.discover(targetProduct, true);
  assert.equal(checkedQuery, targetProduct.name, "pending-review lookup must use the canonical query without a strategy suffix");
  assert.equal(providerCalls, 0, "a pending candidate for the canonical query must suppress duplicate provider calls");
});

test("uses Wikimedia fallback on empty Openverse results only when model or SKU is available", async () => {
  resetOpenverseCircuitForTests();
  const originalFetch = globalThis.fetch;
  let openverseCalls = 0;
  let wikimediaCalls = 0;
  globalThis.fetch = async () => {
    wikimediaCalls++;
    return new Response(JSON.stringify({ query: { pages: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    {
      async hasPendingByProductAndQuery() { return false; },
      async listPendingByProduct() { return []; },
      async saveMany(records: unknown[]) { return records; }
    } as never,
    {
      fetchImpl: (async () => {
        openverseCalls++;
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    }
  );
  try {
    const identifiedProduct = {
      ...product,
      productUrl: "https://shopee.co.id/product/123/456",
      discoverySignals: { productIdentity: { brand: "Demo", model: "X100", sku: "SKU-42" } }
    } as Product;
    await runner.discover(identifiedProduct, true);
    assert.equal(openverseCalls, 1);
    assert.equal(wikimediaCalls, 3, "structured model/SKU identity should use no more than three bounded Wikimedia requests");

    await runner.discover({
      ...product,
      id: "22222222-2222-4222-8222-222222222222",
      productUrl: "https://shopee.co.id/product/123/457"
    }, true);
    assert.equal(openverseCalls, 2);
    assert.equal(wikimediaCalls, 3, "generic products must not trigger additional Wikimedia fallback searches");
  } finally {
    globalThis.fetch = originalFetch;
    resetOpenverseCircuitForTests();
  }
});

test("stops repeating an Openverse 403 across products while retaining Wikimedia fallback", async () => {
  resetOpenverseCircuitForTests();
  const originalFetch = globalThis.fetch;
  let openverseCalls = 0;
  let wikimediaCalls = 0;
  const openverseFetch = async () => {
    openverseCalls += 1;
    return new Response("<html>Cloudflare challenge</html>", {
      status: 403,
      headers: {
        "content-type": "text/html; charset=UTF-8",
        "server": "cloudflare",
        "cf-ray": "test-ray"
      }
    });
  };
  globalThis.fetch = async () => {
    wikimediaCalls += 1;
    return new Response(JSON.stringify({
      query: {
        pages: [{
          title: "File:Cat food bag.jpg",
          imageinfo: [{
            url: "https://upload.wikimedia.org/wikipedia/commons/c/c1/cat-food.jpg",
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/c/c1/cat-food.jpg/800px-cat-food.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Cat_food_bag.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC0" },
              LicenseUrl: { value: "https://creativecommons.org/publicdomain/zero/1.0/" },
              Artist: { value: "Example creator" }
            }
          }]
        }]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const assets: ProductMediaAsset[] = [];
    const assetRepository = {
      async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
      async findByProductAndHash(id: string, hash: string) {
        return assets.find((asset) => asset.productId === id && asset.sha256 === hash);
      },
      async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
    };
    const candidateRepository = {
      async saveMany(records: unknown[]) { return records; },
      async listPendingByProduct() { return []; }
    };
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      assetRepository,
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      undefined,
      candidateRepository as never,
      { fetchImpl: openverseFetch as typeof fetch },
      undefined,
      globalThis.fetch
    );

    const first = await runner.discover({
      ...product,
      name: "cat food",
      productUrl: "https://shopee.co.id/product/123/456"
    }, true);
    const second = await runner.discover({
      ...product,
      id: "22222222-2222-4222-8222-222222222222",
      externalProductId: "external-2",
      name: "cat food",
      productUrl: "https://shopee.co.id/product/123/457"
    }, true);

    assert.equal(first.candidatesFound, 1);
    assert.equal(second.candidatesFound, 1);
    assert.equal(openverseCalls, 1, "the second product must not repeat a provider-wide 403 request");
    assert.equal(wikimediaCalls, 4, "each identified product must retain both Wikimedia fallback searches");
  } finally {
    globalThis.fetch = originalFetch;
    resetOpenverseCircuitForTests();
  }
});


test("treats a Shopee CAPTCHA page as a no-result outcome and skips catalog fallback", async () => {
  const attempts = new Map<string, { fingerprint: string; nextRetryAt: string; outcome?: string }>();
  let pageFetchCount = 0;
  let externalFetchCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    externalFetchCount += 1;
    throw new Error("External catalog fallback must not run for an access challenge.");
  }) as typeof fetch;
  const attemptRepository = {
    async claim(input: { productId: string; fingerprint: string; now: string; leaseUntil: string }) {
      attempts.set(input.productId, { fingerprint: input.fingerprint, nextRetryAt: input.leaseUntil });
      return true;
    },
    async complete(input: { productId: string; fingerprint: string; outcome: string; now: string; nextRetryAt: string }) {
      attempts.set(input.productId, {
        fingerprint: input.fingerprint,
        nextRetryAt: input.nextRetryAt,
        outcome: input.outcome
      });
    }
  };
  const repository = {
    async listByProduct() { return []; },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024, shopeePublicPageDiscoveryEnabled: true },
    (async (url: string) => {
      pageFetchCount += 1;
      return {
        url,
        status: 200,
        headers: { "content-type": "text/html" },
        bytes: new TextEncoder().encode("<html><body><iframe></iframe><script>captcha verify</script></body></html>")
      };
    }) as never,
    undefined,
    {},
    attemptRepository
  );

  try {
    const result = await runner.discover({
      ...product,
      productUrl: "https://shopee.co.id/product/123/456"
    }, true);
    assert.equal(result.pageFetched, true);
    assert.equal(result.candidatesFound, 0);
    assert.equal(result.skipped.some((item) => item.reason === "shopee_public_page_access_challenge"), true);
    assert.equal(attempts.get(product.id)?.outcome, "no_results");
    const retryDelayMs = Date.parse(attempts.get(product.id)?.nextRetryAt ?? "") - Date.now();
    assert.ok(retryDelayMs > 23 * 60 * 60_000 && retryDelayMs <= 24 * 60 * 60_000);
    assert.equal(pageFetchCount, 1);
    assert.equal(externalFetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("applies a persistent cooldown to empty generic product-page discovery and retries when identity changes", async () => {
  const attempts = new Map<string, { fingerprint: string; nextRetryAt: string; outcome?: string }>();
  let fetchCount = 0;
  const fetcher = async (url: string) => {
    fetchCount += 1;
    return {
      url,
      status: 200,
      headers: { "content-type": "text/html" },
      bytes: new TextEncoder().encode("<html><head><title>Demo product</title></head><body>No media metadata</body></html>")
    };
  };
  const attemptRepository = {
    async claim(input: { productId: string; fingerprint: string; now: string; leaseUntil: string }) {
      const current = attempts.get(input.productId);
      if (current && current.fingerprint === input.fingerprint && current.nextRetryAt > input.now) return false;
      attempts.set(input.productId, { fingerprint: input.fingerprint, nextRetryAt: input.leaseUntil });
      return true;
    },
    async complete(input: { productId: string; fingerprint: string; outcome: string; now: string; nextRetryAt: string }) {
      attempts.set(input.productId, { fingerprint: input.fingerprint, nextRetryAt: input.nextRetryAt, outcome: input.outcome });
    }
  };
  const repository = {
    async listByProduct() { return []; },
    async findByProductAndHash() { return undefined; },
    async save(asset: ProductMediaAsset) { return asset; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    repository,
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    fetcher as never,
    undefined,
    {},
    attemptRepository
  );

  const first = await runner.discover(product, true);
  const second = await runner.discover(product, true);
  assert.equal(first.pageFetched, true);
  assert.equal(second.pageFetched, false);
  assert.match(second.skipped[0]?.reason ?? "", /cooldown_active/);
  assert.equal(fetchCount, 1);
  assert.equal(attempts.get(product.id)?.outcome, "no_results");
  assert.ok(Date.parse(attempts.get(product.id)?.nextRetryAt ?? "") > Date.now());

  const changed = await runner.discover({ ...product, name: "Demo product updated" }, true);
  assert.equal(changed.pageFetched, true);
  assert.equal(fetchCount, 2);
});


test("skips external catalog calls and discovery writes while a media candidate awaits review", async () => {
  let providerCalls = 0;
  let saveCalls = 0;
  let claimCalls = 0;
  let pendingLookups = 0;
  const candidateRepository = {
    async hasPendingByProductAndQuery(_productId: string, query: string) {
      pendingLookups++;
      assert.equal(query, "Demo product");
      return true;
    },
    async listPendingByProduct() {
      throw new Error("targeted pending lookup should avoid loading candidate rows");
    },
    async saveMany() {
      saveCalls++;
      return [];
    }
  };
  const attemptRepository = {
    async claim() {
      claimCalls++;
      return true;
    },
    async complete() {}
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    candidateRepository as never,
    { fetchImpl: (async () => {
      providerCalls++;
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch },
    attemptRepository
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456"
  }, true);

  assert.equal(pendingLookups, 1);
  assert.equal(providerCalls, 0, "pending review must suppress Openverse and Wikimedia requests");
  assert.equal(claimCalls, 0, "pending review must not create a discovery lease");
  assert.equal(saveCalls, 0, "pending review must not write duplicate candidates");
  assert.ok(result.skipped.some((item) => item.reason === "catalog_discovery_skipped_pending_review"));
});


test("fails closed without external catalog calls when pending-review lookup is unavailable", async () => {
  let providerCalls = 0;
  let saveCalls = 0;
  let claimCalls = 0;
  const candidateRepository = {
    async hasPendingByProductAndQuery() {
      throw new Error("candidate store temporarily unavailable");
    },
    async listPendingByProduct() {
      throw new Error("fallback pending lookup must not run after targeted lookup failure");
    },
    async saveMany() {
      saveCalls++;
      return [];
    }
  };
  const attemptRepository = {
    async claim() {
      claimCalls++;
      return true;
    },
    async complete() {}
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    undefined,
    candidateRepository as never,
    { fetchImpl: (async () => {
      providerCalls++;
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch },
    attemptRepository
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456"
  }, true);

  assert.equal(providerCalls, 0, "uncertain pending-review state must not trigger external provider traffic");
  assert.equal(claimCalls, 0, "a failed pending lookup must not claim a discovery lease");
  assert.equal(saveCalls, 0, "a failed pending lookup must not create duplicate candidate rows");
  assert.ok(result.skipped.some((item) => item.reason === "catalog_pending_candidate_check_unavailable"));
});


test("uses Path 2 catalog discovery when explicit Shopee CDN media cannot be ingested", async () => {
  resetOpenverseCircuitForTests();
  let providerCalls = 0;
  let mediaFetches = 0;
  let candidateWrites = 0;
  const candidateRepository = {
    async hasPendingByProductAndQuery() { return false; },
    async listPendingByProduct() { return []; },
    async saveMany(records: unknown[]) { candidateWrites += records.length; return []; }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => { throw new Error("blocked media must not upload"); }, remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save() { throw new Error("blocked media must not persist"); }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024 },
    (async () => { mediaFetches++; throw new Error("Shopee CDN fetch must remain blocked"); }) as never,
    candidateRepository as never,
    { fetchImpl: (async () => {
      providerCalls++;
      return new Response(JSON.stringify({ results: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch }
  );

  const result = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://cf.shopee.co.id/file/product-image.jpg",
    videoUrl: "https://down-id.img.susercontent.com/file/product-video.mp4"
  }, true);

  assert.equal(providerCalls, 1, "an unusable Shopee CDN URL must not suppress the alternative catalog search");
  assert.equal(mediaFetches, 0, "Shopee-owned media downloads must remain blocked");
  assert.equal(candidateWrites, 0, "empty catalog results must not create candidate rows");
  assert.equal(result.stored.length, 0);
  assert.equal(result.pageFetched, false);
  assert.equal(result.skipped.filter((item) => /Shopee-hosted media requires matching Shopee CSV provenance and an approved public media CDN host./.test(item.reason)).length, 2);
});
test("never fetches Shopee product HTML even when the legacy opt-in flag is enabled", async () => {
  const previous = process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
  process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = "true";
  try {
    let fetchCalls = 0;
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
      {
        async listByProduct() { return []; },
        async findByProductAndHash() { return undefined; },
        async save(asset: ProductMediaAsset) { return asset; }
      },
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      (async () => {
        fetchCalls++;
        throw new Error("Shopee product HTML must never be fetched for media extraction");
      }) as never
    );
    const result = await runner.discover({
      ...product,
      id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
      name: "Rak Lipstick TOP006",
      productUrl: "https://shopee.co.id/product/1317227275/24238145197"
    }, true);
    assert.equal(fetchCalls, 0);
    assert.equal(result.pageFetched, false);
    assert.equal(result.candidatesFound, 0);
    assert.equal(result.stored.length, 0);
    assert.equal(result.skipped.some((item) => /extraction is disabled/.test(item.reason)), true);
  } finally {
    if (previous === undefined) delete process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
    else process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = previous;
  }
});

test("never downloads or stores Shopee product photos even when the legacy opt-in flag is enabled", async () => {
  const previous = process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
  process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = "true";
  try {
    let fetchCalls = 0;
    const assets: ProductMediaAsset[] = [];
    const runner = new ProductMediaDiscoveryRunner(
      { bucketName: "affiliate-media", upload: async () => { throw new Error("Shopee media must not upload"); }, remove: async () => {} } as never,
      {
        async listByProduct() { return assets; },
        async findByProductAndHash() { return undefined; },
        async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
      },
      { maxImageBytes: 1024, maxVideoBytes: 1024 },
      (async () => {
        fetchCalls++;
        throw new Error("Shopee product HTML or CDN media must never be fetched");
      }) as never
    );
    const result = await runner.discover({
      ...product,
      id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
      name: "Rak Lipstick TOP006",
      productUrl: "https://shopee.co.id/product/1317227275/24238145197"
    }, true);
    assert.equal(fetchCalls, 0);
    assert.equal(assets.length, 0);
    assert.equal(result.pageFetched, false);
    assert.equal(result.candidatesFound, 0);
    assert.equal(result.stored.length, 0);
    assert.equal(result.skipped.some((item) => /extraction is disabled/.test(item.reason)), true);
  } finally {
    if (previous === undefined) delete process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY;
    else process.env.AFFILIATEOS_SHOPEE_PUBLIC_MEDIA_DISCOVERY = previous;
  }
});


test("opens an instance-wide Shopee host cooldown after the first public-page challenge", async () => {
  let fetchCount = 0;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media", upload: async () => ({ bucket: "affiliate-media", key: "unused" }), remove: async () => {} } as never,
    {
      async listByProduct() { return []; },
      async findByProductAndHash() { return undefined; },
      async save(asset: ProductMediaAsset) { return asset; }
    },
    { maxImageBytes: 1024, maxVideoBytes: 1024, shopeePublicPageDiscoveryEnabled: true },
    (async (url: string) => {
      fetchCount++;
      return {
        url,
        status: 200,
        headers: { "content-type": "text/html" },
        bytes: new TextEncoder().encode("<html><body><iframe></iframe><script>captcha verify</script></body></html>")
      };
    }) as never
  );
  const first = await runner.discover({
    ...product,
    productUrl: "https://shopee.co.id/product/123/456"
  }, true);
  const second = await runner.discover({
    ...product,
    id: "22222222-2222-4222-8222-222222222222",
    externalProductId: "external-2",
    productUrl: "https://shopee.co.id/product/123/457"
  }, true);
  assert.equal(first.skipped.some((item) => item.reason === "shopee_public_page_access_challenge"), true);
  assert.equal(second.pageFetched, false);
  assert.equal(second.skipped.some((item) => item.reason === "shopee_public_page_host_challenge_cooldown_active"), true);
  assert.equal(fetchCount, 1, "one host challenge must suppress subsequent product-page fetches");
});


test("ingests and system-verifies the exact Shopee product gallery without re-downloading media", async () => {
  const assets: ProductMediaAsset[] = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l0sAAAAASUVORK5CYII=", "base64");
  const currentSnapshot = identitySnapshotFor("456");
  const currentHash = hashProductMediaIdentitySnapshot(currentSnapshot);
  let pageFetches = 0;
  let mediaFetches = 0;
  let uploads = 0;
  const reviewCalls: Array<{ actorId: string; actorRole: string; reason: string }> = [];
  const repository = {
    async listByProduct(id: string) { return assets.filter((asset) => asset.productId === id); },
    async findByProductAndHash(id: string, hash: string) {
      return assets.find((asset) => asset.productId === id && asset.sha256 === hash);
    },
    async findBySourceCandidateId(candidateId: string) {
      return assets.find((asset) => asset.sourceCandidateId === candidateId);
    },
    async getCurrentProductIdentitySnapshot() {
      return { snapshot: currentSnapshot, hash: currentHash };
    },
    async reviewIdentity(assetId: string, productId: string, review: {
      actorId: string; actorRole: "admin" | "system"; reason: string; expectedProductIdentitySnapshotHash?: string;
    }) {
      reviewCalls.push({ actorId: review.actorId, actorRole: review.actorRole, reason: review.reason });
      const existing = assets.find((asset) => asset.id === assetId && asset.productId === productId);
      if (!existing || review.expectedProductIdentitySnapshotHash !== currentHash) return undefined;
      const reviewed: ProductMediaAsset = {
        ...existing,
        identityStatus: "verified",
        identityReviewedBy: review.actorId,
        identityReviewedAt: new Date().toISOString(),
        identityReviewReason: review.reason,
        productIdentitySnapshot: currentSnapshot,
        productIdentitySnapshotHash: currentHash
      };
      assets[assets.findIndex((asset) => asset.id === assetId)] = reviewed;
      return reviewed;
    },
    async save(asset: ProductMediaAsset) { assets.push(asset); return asset; }
  };
  const pageUrl = "https://shopee.co.id/product/123/456";
  const mediaUrl = "https://down-id.img.susercontent.com/file/product-image";
  const fetcher = async (url: string) => {
    if (url === pageUrl) {
      pageFetches++;
      return {
        url, status: 200, headers: { "content-type": "text/html" },
        bytes: new TextEncoder().encode(
          '<script>window.__INITIAL_STATE__={"product":{"shopid":123,"itemid":456,"images":["' + mediaUrl + '"]}}</script>'
        )
      };
    }
    mediaFetches++;
    return { url, status: 200, headers: { "content-type": "image/png" }, bytes: png };
  };
  const storage = {
    bucketName: "affiliate-media",
    async upload(input: { key: string }) {
      uploads++;
      return { bucket: "affiliate-media", key: input.key };
    },
    async remove() {}
  };
  const discoveryAttempts = new Map<string, { fingerprint: string; nextRetryAt: string; outcome?: string }>();
  const attemptRepository = {
    async claim(input: { productId: string; fingerprint: string; now: string; leaseUntil: string }) {
      const current = discoveryAttempts.get(input.productId);
      if (current && current.fingerprint === input.fingerprint && Date.parse(current.nextRetryAt) > Date.parse(input.now)) {
        return false;
      }
      discoveryAttempts.set(input.productId, {
        fingerprint: input.fingerprint,
        nextRetryAt: input.leaseUntil,
        outcome: "in_progress"
      });
      return true;
    },
    async complete(input: { productId: string; fingerprint: string; outcome: string; now: string; nextRetryAt: string }) {
      discoveryAttempts.set(input.productId, {
        fingerprint: input.fingerprint,
        nextRetryAt: input.nextRetryAt,
        outcome: input.outcome
      });
    }
  };
  const runner = new ProductMediaDiscoveryRunner(
    storage as never,
    repository as never,
    { maxImageBytes: 1024, maxVideoBytes: 1024, shopeePublicPageDiscoveryEnabled: true },
    fetcher as never,
    undefined,
    {},
    attemptRepository,
    globalThis.fetch,
    { async register() { return { id: "candidate" }; } } as never
  );
  const shopeeProduct = { ...product, externalProductId: "456", productUrl: pageUrl };
  const first = await runner.discover(shopeeProduct, true);
  const second = await runner.discover(shopeeProduct, true);

  assert.equal(first.pageFetched, true);
  assert.equal(first.stored.length, 1);
  assert.equal(first.stored[0]?.sourceProvider, "shopee-public-page");
  assert.equal(first.stored[0]?.sourcePublisher, "Shopee");
  assert.equal(first.stored[0]?.identityStatus, "verified");
  assert.equal(first.stored[0]?.identityReviewedBy, "system:shopee-public-page-identity-match");
  assert.equal(first.stored[0]?.rightsStatus, "unverified", "identity review must not fabricate license evidence");
  assert.equal(reviewCalls.length, 1);
  assert.equal(reviewCalls[0]?.actorRole, "system");
  assert.equal(reviewCalls[0]?.actorId, "system:shopee-public-page-identity-match");
  assert.equal(second.stored.length, 1);
  assert.equal(second.stored[0]?.identityStatus, "verified");
  assert.equal(second.pageFetched, false, "a successful public-page discovery must be suppressed during its persisted cooldown");
  assert.equal(pageFetches, 1, "the same product snapshot must not trigger a second Shopee page request");
  assert.equal(discoveryAttempts.get(shopeeProduct.id)?.outcome, "success");
  assert.equal(mediaFetches, 1, "stable candidate provenance must prevent repeated CDN downloads");
  assert.equal(uploads, 1, "stable candidate provenance must prevent repeated storage writes");
  assert.equal(reviewCalls.length, 1, "an unchanged identity snapshot must not append duplicate system reviews");
});

test("Shopee image fallback runs when catalog results are not reviewable", () => {
  assert.equal(shouldSearchShopeeImageFallback([]), true);
  assert.equal(shouldSearchShopeeImageFallback([{ identityScore: 20, identityStatus: "review_required" }]), true);
  assert.equal(shouldSearchShopeeImageFallback([{ identityScore: 90, identityStatus: "rejected" }]), true);
  assert.equal(shouldSearchShopeeImageFallback([{ identityScore: 90, identityStatus: "strong_match" }]), false);
});
