import assert from "node:assert/strict";
import test from "node:test";
import type { Product } from "@affiliateos/shared";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "../src/domain/product-media-ingestion.js";
import { hashProductMediaIdentitySnapshot } from "../src/domain/product-media-identity-snapshot.js";
import { resetOpenverseCircuitForTests } from "../src/domain/openverse-provider-circuit.js";
import { buildWikimediaCommonsQueries, resetWikimediaProviderCircuitForTests } from "../src/domain/product-media-wikimedia-search.js";
import { getProductMediaDiscoveryStrategyVersion, ProductMediaDiscoveryRunner, shouldSearchWikimediaVideoFallback } from "../src/domain/product-media-discovery-runner.js";
import type { ProductMediaCandidateRepository } from "../src/domain/product-media-candidate.js";
import type { ProductMediaStorageClient } from "../src/domain/supabase-storage.js";
import { fetchPublicHttps } from "../src/domain/public-https-fetch.js";

test("public Shopee page media is registered for manual review without downloading or creating assets", async () => {
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  let fetchCalls = 0;
  let uploadCalls = 0;
  const registered: Array<Record<string, unknown>> = [];
  const storage = {
    bucketName: "affiliate-media",
    async upload() {
      uploadCalls += 1;
      throw new Error("Shopee discovery must not create stored media assets");
    }
  } as unknown as ProductMediaStorageClient;
  const assets = {
    async listByProduct() { return []; },
    async save() { throw new Error("Shopee discovery must not persist media assets"); }
  } as unknown as ProductMediaAssetRepository;
  const intake = {
    async register(productId: string, input: Record<string, unknown>) {
      registered.push({ productId, ...input });
      return { candidate: {}, created: true };
    }
  };

  const html = '<html><head><meta property="og:image" content="https://down-id.img.susercontent.com/file/gallery-1.jpg"></head></html>';
  const runner = new ProductMediaDiscoveryRunner(
    storage,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeePublicPageDiscoveryEnabled: true },
    async (url) => {
      fetchCalls += 1;
      assert.equal(url, product.productUrl, "only the public listing HTML may be fetched");
      return {
        url,
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        bytes: new TextEncoder().encode(html)
      };
    },
    undefined,
    {},
    undefined,
    fetch,
    intake as never
  );

  const result = await runner.discover(product, true);

  assert.equal(fetchCalls, 1, "media bytes must not be downloaded");
  assert.equal(uploadCalls, 0, "no media asset may be created during discovery");
  assert.equal(registered.length, 1);
  assert.deepEqual(registered[0], {
    productId: product.id,
    mediaKind: "image",
    mediaUrl: "https://down-id.img.susercontent.com/file/gallery-1.jpg",
    landingPageUrl: product.productUrl,
    title: "Judul sumber tidak tersedia",
    sourcePublisher: "Shopee",
    galleryIndex: 0,
    candidateId: "f84b5fe3-2eb5-53c7-8bbe-6cc192297fb6"
  });
  assert.equal(result.candidatesFound, 1);
  assert.equal(result.stored.length, 0);
  assert.equal(result.pageFetched, true);
});


test("Shopee access challenge falls through to bounded Openverse catalog review leads", async () => {
  resetOpenverseCircuitForTests();
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  const saved: Array<Record<string, unknown>> = [];
  const assets = {
    async listByProduct() { return []; }
  } as unknown as ProductMediaAssetRepository;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) {
      saved.push(...records);
      return records;
    }
  } as unknown as ProductMediaCandidateRepository;
  const completedAttempts: Array<{ outcome: string; nextRetryAt: string }> = [];
  const attempts = {
    async claim() { return true; },
    async complete(input: { outcome: string; nextRetryAt: string }) {
      completedAttempts.push({ outcome: input.outcome, nextRetryAt: input.nextRetryAt });
    }
  };
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeePublicPageDiscoveryEnabled: true },
    async (url) => ({
      url,
      status: 403,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: new TextEncoder().encode("<html><body>captcha verification <iframe></iframe></body></html>")
    }),
    candidates,
    {
      fetchImpl: async () => new Response(JSON.stringify({
        results: [{
          title: "Lipstick Holder Organizer",
          url: "https://media.openverse-demo.net/lipstick-holder.jpg",
          foreign_landing_url: "https://catalog.openverse-demo.net/lipstick-holder",
          license: "cc0",
          license_version: "1.0",
          license_url: "https://creativecommons.org/publicdomain/zero/1.0/",
          creator: "Openverse contributor",
          creator_url: "https://catalog.openverse-demo.net/creator",
          source: "Openverse"
        }]
      }), { status: 200, headers: { "content-type": "application/json" } })
    },
    attempts
  );

  try {
    const result = await runner.discover(product, true);
    assert.equal(result.pageFetched, true);
    assert.ok(result.skipped.some((item) => item.reason === "shopee_public_page_access_challenge"));
    assert.equal(result.candidatesFound, 1, "the independent catalog fallback should run after the Shopee challenge");
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.provider, "openverse");
    assert.equal(saved[0]?.reviewStatus, "pending");
    assert.equal(saved[0]?.rightsStatus, "unverified");
    assert.equal(saved[0]?.identityStatus, "review_required");
    const shopeeAttempt = completedAttempts.find((attempt) => attempt.outcome === "no_results");
    assert.ok(shopeeAttempt, "a Shopee access challenge must enter the no-results cooldown");
    const retryDelayMs = Date.parse(shopeeAttempt.nextRetryAt) - Date.now();
    assert.ok(retryDelayMs > 23 * 60 * 60_000 && retryDelayMs <= 24 * 60 * 60_000,
      "a Shopee access challenge must pause retries for approximately 24 hours");
  } finally {
    resetOpenverseCircuitForTests();
  }
});


test("Shopee catalog discovery never fetches the Shopee product page and saves leads as unverified", async () => {
  resetOpenverseCircuitForTests();
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    // Shopee-owned CDN media is not downloaded; it must not suppress external catalog discovery.
    imageUrl: "https://down-id.img.susercontent.com/file/unauthorized-example.jpg",
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  let pageFetches = 0;
  let catalogSearches = 0;
  const saved: Array<Record<string, unknown>> = [];
  const storage = { bucketName: "affiliate-media" } as ProductMediaStorageClient;
  const assets = {
    async listByProduct() { return []; }
  } as unknown as ProductMediaAssetRepository;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) {
      saved.push(...records);
      return records;
    }
  } as unknown as ProductMediaCandidateRepository;

  const runner = new ProductMediaDiscoveryRunner(
    storage,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => {
      pageFetches += 1;
      throw new Error("Shopee product-page fetch must remain disabled");
    },
    candidates,
    {
      fetchImpl: async () => {
        catalogSearches += 1;
        return new Response(JSON.stringify({
          results: [{
            title: "Acrylic Lipstick Organizer Rack",
            url: "https://images.wikimedia.org/lipstick-organizer.jpg",
            foreign_landing_url: "https://commons.wikimedia.org/wiki/File:Lipstick_Organizer.jpg",
            license: "by",
            license_version: "4.0",
            license_url: "https://creativecommons.org/licenses/by/4.0/",
            creator: "Commons contributor",
            creator_url: "https://commons.wikimedia.org/wiki/User:Contributor",
            source: "Wikimedia Commons"
          }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    }
  );

  const result = await runner.discover(product, true);
  assert.equal(pageFetches, 0);
  assert.equal(catalogSearches, 1);
  assert.equal(result.pageFetched, false);
  assert.equal(result.candidatesFound, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.reviewStatus, "pending");
  assert.equal(saved[0]?.rightsStatus, "unverified");
  assert.equal(saved[0]?.identityStatus, "review_required");
  assert.equal(saved[0]?.query, "Rak Lipstick", "candidate provenance must store the actual provider query, not the runner strategy suffix");
  assert.ok(result.skipped.some((item) => item.reason.includes("Shopee product-page media extraction is disabled")));
  assert.ok(result.skipped.some((item) => item.reason.includes("Shopee-hosted media requires matching Shopee CSV provenance and an approved public media CDN host.")));
});


test("Shopee CDN media without matching CSV provenance is never fetched", async () => {
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://down-id.img.susercontent.com/file/unattributed.png",
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  let fetchCalls = 0;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => {
      fetchCalls += 1;
      throw new Error("Unattributed Shopee CDN media must not be fetched");
    }
  );

  const result = await runner.discover(product, true);

  assert.equal(fetchCalls, 0);
  assert.equal(result.stored.length, 0);
  assert.ok(result.skipped.some((item) => item.reason.includes("Shopee-hosted media requires matching Shopee CSV provenance and an approved public media CDN host.")));
});


test("Shopee unverified media stays blocked on every platform even with the deprecated auto-publish flag", async () => {
  const productId = "225b1671-ee54-4bcb-ac32-e2bc0198c123";
  const identitySnapshot = {
    version: 1 as const,
    productName: "Rak Lipstick",
    externalProductId: "TOP006",
    brand: null,
    model: "TOP006",
    sku: null,
    variant: null
  };
  const asset: ProductMediaAsset = {
    id: "44444444-4444-4444-8444-444444444444",
    productId,
    kind: "video",
    bucket: "affiliate-media",
    objectKey: `products/${productId}/video.mp4`,
    mimeType: "video/mp4",
    byteSize: 123,
    sha256: "a".repeat(64),
    sourceUrl: "https://down-id.img.susercontent.com/file/example.mp4",
    sourcePublisher: "Shopee Indonesia public product listing",
    sourceProvider: "external_public_listing",
    sourceLandingPageUrl: "https://shopee.co.id/product/123/456",
    rightsStatus: "unverified",
    rightsBasis: null,
    rightsEvidenceUrl: null,
    rightsVerifiedAt: null,
    identityStatus: "verified",
    identityReviewedBy: "test-reviewer",
    identityReviewedAt: "2026-11-03T00:00:00.000Z",
    identityReviewReason: "Product identity checked against the linked Shopee listing.",
    productIdentitySnapshot: identitySnapshot,
    productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
    createdAt: "2026-11-02T00:00:00.000Z"
  };
  const assets = {
    async listByProduct() { return [asset]; },
    async listByProducts() { return [asset]; },
    async getCurrentProductIdentitySnapshots() {
      return [{ productId, snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }];
    }
  } as unknown as ProductMediaAssetRepository;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeeScrapedMediaAutoPublishEnabled: true }
  );

  const instagram = await runner.getPublicationReadinessSnapshot([productId], ["instagram"]);
  assert.deepEqual(instagram.publishableVideoProductIds, []);
  assert.deepEqual(instagram.publishableMediaProductIds, []);
  assert.equal(instagram.mediaReadinessScores[productId], 0);

  const tiktok = await runner.getPublicationReadinessSnapshot([productId], ["tiktok"]);
  assert.deepEqual(tiktok.publishableVideoProductIds, []);
  assert.deepEqual(tiktok.publishableMediaProductIds, []);

  const combined = await runner.getPublicationReadinessSnapshot([productId], ["instagram", "tiktok"]);
  assert.deepEqual(combined.publishableVideoProductIds, []);
  assert.deepEqual(combined.publishableMediaProductIds, []);

  const staleAssets = {
    ...assets,
    async getCurrentProductIdentitySnapshots() {
      const changed = { ...identitySnapshot, variant: "different variant" };
      return [{ productId, snapshot: changed, hash: hashProductMediaIdentitySnapshot(changed) }];
    }
  } as ProductMediaAssetRepository;
  const staleRunner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    staleAssets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeeScrapedMediaAutoPublishEnabled: true }
  );
  const stale = await staleRunner.getPublicationReadinessSnapshot([productId], ["instagram"]);
  assert.deepEqual(stale.publishableVideoProductIds, []);
});

test("empty catalog results for a lipstick organizer trigger the narrow Wikimedia fallback", () => {
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "Rak Lipstick" }), true);
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "Lipstick" }), false);
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "General product listing" }), false);
});

test("storage-rack discovery strategy version advances when query strategy changes", () => {
  assert.equal(
    getProductMediaDiscoveryStrategyVersion("Square rak susun serbaguna rak dapur portable rak troli plastik organizer sayur dengan 4 roda"),
    "wikimedia-storage-rack-v7"
  );
});

test("Wikimedia discovery queries preserve trailing model-like product codes", () => {
  const queries = buildWikimediaCommonsQueries({
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006"
  });
  assert.ok(queries[0]?.includes("top006"));
  assert.equal(
    getProductMediaDiscoveryStrategyVersion("Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006"),
    "wikimedia-lipstick-organizer-v4"
  );
});
 
test("Wikimedia tries bounded category fallbacks until a lipstick organizer candidate is found", async () => {
  resetOpenverseCircuitForTests();
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006",
    productUrl: "https://shopee.co.id/product/1317227275/24238145197",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  const originalFetch = globalThis.fetch;
  const wikimediaQueries: string[] = [];
  const wikimediaFetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const query = url.searchParams.get("gsrsearch") ?? "";
    wikimediaQueries.push(query);
    if (!query.includes("lipstick holder rack") || query.includes("filetype:video")) {
      return new Response(JSON.stringify({ query: { pages: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({
      query: {
        pages: [{
          title: "File:Acrylic Lipstick Organizer Rack.jpg",
          imageinfo: [{
            url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Acrylic_Lipstick_Organizer_Rack.jpg",
            thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Acrylic_Lipstick_Organizer_Rack.jpg/800px-Acrylic_Lipstick_Organizer_Rack.jpg",
            descriptionurl: "https://commons.wikimedia.org/wiki/File:Acrylic_Lipstick_Organizer_Rack.jpg",
            mime: "image/jpeg",
            extmetadata: {
              LicenseShortName: { value: "CC BY 4.0" },
              LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
              Artist: { value: "Commons test creator" }
            }
          }]
        }]
      }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  resetWikimediaProviderCircuitForTests(wikimediaFetch);
  globalThis.fetch = wikimediaFetch;

  try {
    const saved: Array<Record<string, unknown>> = [];
    const storage = { bucketName: "affiliate-media" } as ProductMediaStorageClient;
    const assets = { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository;
    const candidates = {
      async hasPendingByProductAndQuery() { return false; },
      async saveMany(records: Array<Record<string, unknown>>) { saved.push(...records); return records; }
    } as unknown as ProductMediaCandidateRepository;
    const runner = new ProductMediaDiscoveryRunner(
      storage,
      assets,
      { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
      async (..._args: Parameters<typeof fetchPublicHttps>) => {
        throw new Error("Shopee product-page fetch must remain disabled");
      },
      candidates,
      {
        fetchImpl: async () => new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
    );

    const result = await runner.discover(product, true);
    assert.equal(wikimediaQueries.length, 3);
    assert.ok(wikimediaQueries[0]?.includes("top006"));
    assert.deepEqual(wikimediaQueries, [
      "rak lipstick tempat meja slot top006",
      "rak lipstick tempat meja slot top006 filetype:video",
      "lipstick holder rack"
    ]);
    assert.equal(result.candidatesFound, 1);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.query, "lipstick holder rack");
    assert.equal(saved[0]?.reviewStatus, "pending");
    assert.equal(saved[0]?.rightsStatus, "unverified");
  } finally {
    globalThis.fetch = originalFetch;
    resetWikimediaProviderCircuitForTests(wikimediaFetch);
    resetOpenverseCircuitForTests();
  }
});

test("Openverse 403 still permits all three bounded Wikimedia lipstick-organizer queries", async () => {
  resetOpenverseCircuitForTests();
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006",
    productUrl: "https://shopee.co.id/product/1317227275/24238145197",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  const originalFetch = globalThis.fetch;
  const wikimediaQueries: string[] = [];
  const wikimediaFetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    wikimediaQueries.push(url.searchParams.get("gsrsearch") ?? "");
    if (!wikimediaQueries.at(-1)?.includes("lipstick holder rack") || wikimediaQueries.at(-1)?.includes("filetype:video")) {
      return new Response(JSON.stringify({ query: { pages: [] } }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    return new Response(JSON.stringify({
      query: { pages: [{
        title: "File:Acrylic Lipstick Organizer Rack.jpg",
        imageinfo: [{
          url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Acrylic_Lipstick_Organizer_Rack.jpg",
          thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Acrylic_Lipstick_Organizer_Rack.jpg/800px-Acrylic_Lipstick_Organizer_Rack.jpg",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:Acrylic_Lipstick_Organizer_Rack.jpg",
          mime: "image/jpeg",
          extmetadata: {
            LicenseShortName: { value: "CC BY 4.0" },
            LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" },
            Artist: { value: "Commons test creator" }
          }
        }]
      }] }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  resetWikimediaProviderCircuitForTests(wikimediaFetch);
  globalThis.fetch = wikimediaFetch;

  try {
    const saved: Array<Record<string, unknown>> = [];
    const storage = { bucketName: "affiliate-media" } as ProductMediaStorageClient;
    const assets = { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository;
    const candidates = {
      async hasPendingByProductAndQuery() { return false; },
      async saveMany(records: Array<Record<string, unknown>>) { saved.push(...records); return records; }
    } as unknown as ProductMediaCandidateRepository;
    const runner = new ProductMediaDiscoveryRunner(
      storage, assets,
      { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
      async (..._args: Parameters<typeof fetchPublicHttps>) => {
        throw new Error("Shopee product-page fetch must remain disabled");
      },
      candidates,
      {
        fetchImpl: async () => new Response("Cloudflare challenge", {
          status: 403,
          headers: { "content-type": "text/html", server: "cloudflare" }
        })
      }
    );

    const result = await runner.discover(product, true);
    assert.deepEqual(wikimediaQueries, [
      "rak lipstick tempat meja slot top006",
      "rak lipstick tempat meja slot top006 filetype:video",
      "lipstick holder rack"
    ]);
    assert.equal(result.candidatesFound, 1);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.query, "lipstick holder rack");
    assert.equal(saved[0]?.reviewStatus, "pending");
    assert.equal(saved[0]?.rightsStatus, "unverified");
  } finally {
    globalThis.fetch = originalFetch;
    resetWikimediaProviderCircuitForTests(wikimediaFetch);
    resetOpenverseCircuitForTests();
  }
});

test("a failed Wikimedia fallback after empty Openverse results is not retried in the same discovery cycle", async () => {
  resetOpenverseCircuitForTests();
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;

  const originalFetch = globalThis.fetch;
  let wikimediaRequests = 0;
  const failingWikimediaFetch: typeof fetch = async () => {
    wikimediaRequests += 1;
    throw new Error("Simulated Wikimedia network failure");
  };
  resetWikimediaProviderCircuitForTests(failingWikimediaFetch);
  globalThis.fetch = failingWikimediaFetch;

  try {
    const storage = { bucketName: "affiliate-media" } as ProductMediaStorageClient;
    const assets = {
      async listByProduct() { return []; }
    } as unknown as ProductMediaAssetRepository;
    const candidates = {
      async hasPendingByProductAndQuery() { return false; },
      async saveMany(records: Array<Record<string, unknown>>) { return records; }
    } as unknown as ProductMediaCandidateRepository;
    const runner = new ProductMediaDiscoveryRunner(
      storage,
      assets,
      { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
      async (..._args: Parameters<typeof fetchPublicHttps>) => {
        throw new Error("Shopee product-page fetch must remain disabled");
      },
      candidates,
      {
        fetchImpl: async () => new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      }
    );

    const result = await runner.discover(product, true);
    assert.equal(wikimediaRequests, 1);
    assert.ok(result.skipped.some((item) => item.reason === "catalog_discovery_failed"));
  } finally {
    globalThis.fetch = originalFetch;
    resetWikimediaProviderCircuitForTests(failingWikimediaFetch);
    resetOpenverseCircuitForTests();
  }
});


test("public Shopee listing HTML flows through the parser and real intake service into a deduplicated pending candidate record", async () => {
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  const persisted = new Map<string, Record<string, unknown>>();
  const candidateRepository = {
    async saveMany(records: Array<Record<string, unknown>>) {
      return records.map((record) => {
        const key = [record.productId, record.provider, record.candidateHash].join(":");
        const existing = persisted.get(key);
        const saved = existing ? { ...existing, ...record, id: existing.id } : record;
        persisted.set(key, saved);
        return saved;
      });
    }
  } as unknown as ProductMediaCandidateRepository;
  const { ExternalProductMediaCandidateService } = await import("../src/domain/external-product-media-candidate.js");
  const intake = new ExternalProductMediaCandidateService(
    { async findById(id: string) { return id === product.id ? product : undefined; } },
    candidateRepository
  );
  const html = '<html><head><meta property="og:title" content="Rak Lipstick Toko Contoh"><meta property="og:image" content="https://down-id.img.susercontent.com/file/gallery-1.jpg"></head></html>';
  let fetchCalls = 0;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    {
      async listByProduct() { return []; },
      async save() { throw new Error("Discovery must not create media assets"); }
    } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeePublicPageDiscoveryEnabled: true },
    async (url) => {
      fetchCalls += 1;
      assert.equal(url, product.productUrl);
      return {
        url,
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        bytes: new TextEncoder().encode(html)
      };
    },
    undefined,
    {},
    undefined,
    fetch,
    intake
  );

  const result = await runner.discover(product, true);
  assert.equal(fetchCalls, 1);
  assert.equal(result.candidatesFound, 1);
  assert.equal(result.stored.length, 0);
  assert.equal(persisted.size, 1);
  const candidate = [...persisted.values()][0]!;
  assert.equal(candidate.provider, "external_public_listing");
  assert.equal(candidate.reviewStatus, "pending");
  assert.equal(candidate.identityStatus, "review_required");
  assert.equal(candidate.rightsStatus, "unverified");
  assert.equal(candidate.landingPageUrl, product.productUrl);
  assert.equal(candidate.imageUrl, "https://down-id.img.susercontent.com/file/gallery-1.jpg");
  assert.equal(candidate.title, "Rak Lipstick Toko Contoh");
  assert.deepEqual(candidate.sourceMetadata, {
    marketplace: "shopee",
    sellerId: "123",
    itemId: "456",
    modelId: null,
    galleryIndex: 0
  });

  await intake.register(product.id, {
    mediaKind: "image",
    mediaUrl: "https://down-id.img.susercontent.com/file/gallery-1.jpg",
    landingPageUrl: product.productUrl,
    title: product.name,
    sourcePublisher: "Shopee",
    galleryIndex: 0
  });
  assert.equal(persisted.size, 1, "re-registering the same listing media must retain one candidate row");
});


test("ingests Shopee CSV media only from the dedicated public CDN with CSV provenance", async () => {
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: "https://down-id.img.susercontent.com/file/product-video.mp4",
    category: null,
    status: "active",
    discoverySignals: {
      mediaImport: {
        video: {
          source: "shopee-affiliate-csv",
          sourceReference: "affiliate-export.csv",
          importedAt: "2026-12-13T10:00:00.000Z"
        }
      }
    }
  } as unknown as Product;
  const mp4 = Uint8Array.from([
    0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0,
    0, 0, 0, 9, 0x6d, 0x64, 0x61, 0x74, 1
  ]);
  const fetchOptions: Array<Record<string, unknown>> = [];
  const saved: Array<Record<string, unknown>> = [];
  const storage = {
    bucketName: "affiliate-media",
    async upload(input: { key: string; contentType: string }) {
      return { bucket: "affiliate-media", key: input.key };
    },
    async remove() {}
  } as unknown as ProductMediaStorageClient;
  const assets = {
    async listByProduct() { return []; },
    async findByProductAndHash() { return undefined; },
    async save(asset: Record<string, unknown>) { saved.push(asset); return asset; }
  } as unknown as ProductMediaAssetRepository;
  const runner = new ProductMediaDiscoveryRunner(
    storage,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (url, options) => {
      fetchOptions.push(options as unknown as Record<string, unknown>);
      return { url, status: 200, headers: { "content-type": "video/mp4" }, bytes: mp4 };
    }
  );

  const result = await runner.discover(product, true);

  assert.equal(fetchOptions.length, 1);
  assert.deepEqual(fetchOptions[0]?.allowedHosts, ["susercontent.com", "shopeeusercontent.com"]);
  assert.equal(result.stored.length, 1);
  assert.equal(result.stored[0]?.kind, "video");
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.sourceImportProvider, "shopee-affiliate-csv");
  assert.equal(saved[0]?.sourceImportReference, "affiliate-export.csv");
  assert.equal(saved[0]?.rightsStatus, "unverified");
});

test("does not ingest Shopee CDN media without matching CSV provenance", async () => {
  const product = {
    id: "225b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Rak Lipstick",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: "https://down-id.img.susercontent.com/file/unattributed.jpg",
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  let fetchCalls = 0;
  const storage = { bucketName: "affiliate-media" } as ProductMediaStorageClient;
  const assets = { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository;
  const runner = new ProductMediaDiscoveryRunner(
    storage,
    assets,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async () => {
      fetchCalls += 1;
      throw new Error("unattributed Shopee media must not be fetched");
    }
  );

  const result = await runner.discover(product, true);

  assert.equal(fetchCalls, 0);
  assert.equal(result.stored.length, 0);
  assert.ok(result.skipped.some((item) => item.reason.includes("CSV provenance")));
});


test("Shopee provider cooldown survives runner recreation and blocks requests for other products", async () => {
  const state = new Map<string, { providerKey: string; pausedUntil: string; reason: string }>();
  const cooldowns = {
    async findActive(providerKey: string, now: string) {
      const value = state.get(providerKey);
      return value && Date.parse(value.pausedUntil) > Date.parse(now) ? value : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string }) {
      const current = state.get(input.providerKey);
      if (!current || Date.parse(input.pausedUntil) > Date.parse(current.pausedUntil)) {
        state.set(input.providerKey, input);
      }
    }
  };
  const product = (id: string) => ({
    id,
    name: "Generic product",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product);
  let shopeeFetches = 0;
  const fetcher = async (url: string) => {
    shopeeFetches += 1;
    return {
      url,
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
      bytes: new TextEncoder().encode("<html><body>captcha verification <iframe></iframe></body></html>")
    };
  };
  const makeRunner = () => new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000, shopeePublicPageDiscoveryEnabled: true },
    fetcher as never,
    undefined,
    {},
    undefined,
    fetch,
    undefined,
    cooldowns
  );

  const first = await makeRunner().discover(product("225b1671-ee54-4bcb-ac32-e2bc0198c123"), true);
  assert.equal(first.pageFetched, true);
  assert.equal(shopeeFetches, 1);
  assert.ok(state.has("shopee_public_listing"));

  // A new runner represents a restarted API process; only persisted state remains.
  const second = await makeRunner().discover(product("325b1671-ee54-4bcb-ac32-e2bc0198c123"), true);
  assert.equal(second.pageFetched, false);
  assert.equal(shopeeFetches, 1, "the second product must not trigger another Shopee request");
  assert.ok(second.skipped.some((item) => item.reason.includes("shopee_public_listing_provider_cooldown_active")));
});

test("Openverse 403 cooldown persists across runner recreation and suppresses further provider requests", async () => {
  resetOpenverseCircuitForTests();
  const state = new Map<string, { providerKey: string; pausedUntil: string; reason: string }>();
  const cooldowns = {
    async findActive(providerKey: string, now: string) {
      const value = state.get(providerKey);
      return value && Date.parse(value.pausedUntil) > Date.parse(now) ? value : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string }) {
      const current = state.get(input.providerKey);
      if (!current || Date.parse(input.pausedUntil) > Date.parse(current.pausedUntil)) state.set(input.providerKey, input);
    }
  };
  const product = {
    id: "425b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Generic gadget",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  let openverseRequests = 0;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) { return records; }
  } as unknown as ProductMediaCandidateRepository;
  const makeRunner = () => new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => { throw new Error("Shopee page fetch must remain disabled"); },
    candidates,
    {
      fetchImpl: async () => {
        openverseRequests += 1;
        return new Response("Cloudflare challenge", { status: 403, headers: { "content-type": "text/html", server: "cloudflare" } });
      }
    },
    undefined,
    async () => new Response(JSON.stringify({ query: { pages: [] } }), { status: 200, headers: { "content-type": "application/json" } }),
    undefined,
    cooldowns
  );

  try {
    await makeRunner().discover(product, true);
    assert.equal(openverseRequests, 1);
    assert.ok(state.has("openverse"));
    resetOpenverseCircuitForTests();

    await makeRunner().discover({ ...product, id: "525b1671-ee54-4bcb-ac32-e2bc0198c123" }, true);
    assert.equal(openverseRequests, 1, "persisted cooldown must suppress Openverse after process-local state is reset");
  } finally {
    resetOpenverseCircuitForTests();
  }
});


test("Openverse 429 cooldown persists across runner recreation and suppresses further provider requests", async () => {
  resetOpenverseCircuitForTests();
  const state = new Map<string, { providerKey: string; pausedUntil: string; reason: string }>();
  const cooldowns = {
    async findActive(providerKey: string, now: string) {
      const value = state.get(providerKey);
      return value && Date.parse(value.pausedUntil) > Date.parse(now) ? value : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string }) {
      const current = state.get(input.providerKey);
      if (!current || Date.parse(input.pausedUntil) > Date.parse(current.pausedUntil)) state.set(input.providerKey, input);
    }
  };
  const product = {
    id: "425b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Generic gadget",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  let openverseRequests = 0;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) { return records; }
  } as unknown as ProductMediaCandidateRepository;
  const makeRunner = () => new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => { throw new Error("Shopee page fetch must remain disabled"); },
    candidates,
    {
      fetchImpl: async () => {
        openverseRequests += 1;
        return new Response("Rate limit exceeded", { status: 429, headers: { "content-type": "text/html", server: "cloudflare" } });
      }
    },
    undefined,
    async () => new Response(JSON.stringify({ query: { pages: [] } }), { status: 200, headers: { "content-type": "application/json" } }),
    undefined,
    cooldowns
  );

  try {
    await makeRunner().discover(product, true);
    assert.equal(openverseRequests, 1);
    assert.equal(state.get("openverse")?.reason, "http_429");
    resetOpenverseCircuitForTests();

    await makeRunner().discover({ ...product, id: "525b1671-ee54-4bcb-ac32-e2bc0198c123" }, true);
    assert.equal(openverseRequests, 1, "persisted cooldown must suppress Openverse after process-local state is reset");
  } finally {
    resetOpenverseCircuitForTests();
  }
});


test("Brave Image Search provider cooldown persists across runner recreation and suppresses requests for other products", async () => {
  const state = new Map<string, { providerKey: string; pausedUntil: string; reason: string }>();
  const cooldowns = {
    async findActive(providerKey: string, now: string) {
      const value = state.get(providerKey);
      return value && Date.parse(value.pausedUntil) > Date.parse(now) ? value : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string }) {
      const current = state.get(input.providerKey);
      if (!current || Date.parse(input.pausedUntil) > Date.parse(current.pausedUntil)) state.set(input.providerKey, input);
    }
  };
  const product = {
    id: "625b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Generic gadget",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  let braveRequests = 0;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) { return records; }
  } as unknown as ProductMediaCandidateRepository;
  const externalIntake = {
    async register() { return undefined; }
  } as unknown as ExternalProductMediaCandidateService;
  const makeRunner = () => new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => { throw new Error("Shopee page fetch must remain disabled"); },
    candidates,
    {
      braveApiKey: "test-brave-key",
      fetchImpl: async (input) => {
        if (String(input).includes("api.search.brave.com")) {
          braveRequests += 1;
          return new Response("provider unavailable", { status: 503 });
        }
        throw new Error("Unexpected catalog request without Openverse credentials.");
      }
    },
    undefined,
    async () => new Response(JSON.stringify({ query: { pages: [] } }), { status: 200, headers: { "content-type": "application/json" } }),
    externalIntake,
    cooldowns
  );

  await makeRunner().discover(product, true);
  assert.equal(braveRequests, 1);
  assert.ok(state.has("brave_image_search"));

  await makeRunner().discover({ ...product, id: "725b1671-ee54-4bcb-ac32-e2bc0198c123" }, true);
  assert.equal(braveRequests, 1, "persisted provider cooldown must suppress Brave after runner recreation");
});


test("does not apply Brave provider cooldown when candidate persistence fails after a successful search", async () => {
  const state = new Map<string, { providerKey: string; pausedUntil: string; reason: string }>();
  const cooldowns = {
    async findActive(providerKey: string, now: string) {
      const value = state.get(providerKey);
      return value && Date.parse(value.pausedUntil) > Date.parse(now) ? value : undefined;
    },
    async pause(input: { providerKey: string; pausedUntil: string; reason: string }) {
      state.set(input.providerKey, input);
    }
  };
  const product = {
    id: "825b1671-ee54-4bcb-ac32-e2bc0198c123",
    name: "Generic gadget",
    productUrl: "https://shopee.co.id/product/123/456",
    imageUrl: null,
    videoUrl: null,
    category: null,
    status: "active",
    discoverySignals: null
  } as unknown as Product;
  const candidates = {
    async hasPendingByProductAndQuery() { return false; },
    async saveMany(records: Array<Record<string, unknown>>) { return records; }
  } as unknown as ProductMediaCandidateRepository;
  const externalIntake = {
    async register() { throw new Error("local persistence unavailable"); }
  } as unknown as ExternalProductMediaCandidateService;
  const runner = new ProductMediaDiscoveryRunner(
    { bucketName: "affiliate-media" } as ProductMediaStorageClient,
    { async listByProduct() { return []; } } as unknown as ProductMediaAssetRepository,
    { maxImageBytes: 2_000_000, maxVideoBytes: 20_000_000 },
    async (..._args: Parameters<typeof fetchPublicHttps>) => { throw new Error("Shopee page fetch must remain disabled"); },
    candidates,
    {
      braveApiKey: "test-brave-key",
      fetchImpl: async () => new Response(JSON.stringify({
        results: [{
          title: "Generic gadget",
          url: "https://shopee.co.id/product/123/456",
          properties: { url: "https://images.susercontent.com/file/test-image" }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } })
    },
    undefined,
    async () => new Response(JSON.stringify({ query: { pages: [] } }), { status: 200, headers: { "content-type": "application/json" } }),
    externalIntake,
    cooldowns
  );

  await runner.discover(product, true);
  assert.equal(state.has("brave_image_search"), false);
});
