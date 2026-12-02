import assert from "node:assert/strict";
import test from "node:test";
import type { Product } from "@affiliateos/shared";
import type { ProductMediaAssetRepository } from "../src/domain/product-media-ingestion.js";
import { resetOpenverseCircuitForTests } from "../src/domain/openverse-provider-circuit.js";
import { buildWikimediaCommonsQueries, resetWikimediaProviderCircuitForTests } from "../src/domain/product-media-wikimedia-search.js";
import { ProductMediaDiscoveryRunner, getProductMediaDiscoveryStrategyVersion, shouldSearchWikimediaVideoFallback } from "../src/domain/product-media-discovery-runner.js";
import type { ProductMediaCandidateRepository } from "../src/domain/product-media-candidate.js";
import type { ProductMediaStorageClient } from "../src/domain/supabase-storage.js";
import { fetchPublicHttps } from "../src/domain/public-https-fetch.js";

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
  assert.ok(result.skipped.some((item) => item.reason.includes("Shopee-hosted media is not fetched automatically")));
});


test("empty catalog results for a lipstick organizer trigger the narrow Wikimedia fallback", () => {
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "Rak Lipstick" }), true);
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "Lipstick" }), false);
  assert.equal(shouldSearchWikimediaVideoFallback([], { name: "General product listing" }), false);
});

test("Wikimedia lipstick organizer search prioritizes English product-type terms over Indonesian listing noise", () => {
  const name = "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006";
  const queries = buildWikimediaCommonsQueries({ name });
  assert.equal(queries[0], "lipstick organizer rack");
  assert.equal(getProductMediaDiscoveryStrategyVersion(name), "wikimedia-lipstick-organizer-en-v1");
});

test("unrelated product categories keep their existing model-code query strategy", () => {
  const queries = buildWikimediaCommonsQueries({ name: "Storage Tray Model AB120" });
  assert.ok(queries[0]?.includes("ab120"));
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
