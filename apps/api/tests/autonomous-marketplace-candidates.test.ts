import assert from "node:assert/strict";
import test from "node:test";
import { AutonomousMarketplaceCandidateProvider } from "../src/domain/autonomous-marketplace-candidates.js";

const product = (id: string, status: "active" | "inactive") => ({
  id,
  marketplaceId: "marketplace-1",
  externalProductId: id,
  name: id,
  priceCents: 1000,
  currency: "USD",
  status,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
} as any);

const offer = (productId: string) => ({
  id: `offer-${productId}`,
  productId,
  affiliateAccountId: "account-1",
  status: "active",
  affiliateLinkStatus: "active",
  affiliateUrl: `https://example.test/${productId}`,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
} as any);

test("applies the per-connection product limit after filtering inactive products", async () => {
  const marketplace = {
    listConnections: async () => [{ slug: "mock", enabled: true, status: "active" }],
    getAffiliateAccount: async () => ({ affiliateId: "affiliate-1", status: "active" }),
    discoverProducts: async () => [
      product("inactive-1", "inactive"),
      product("inactive-2", "inactive"),
      product("active-1", "active"),
      product("active-2", "active")
    ],
    getOffers: async (_slug: string, productId: string) => [offer(productId)]
  };

  const provider = new AutonomousMarketplaceCandidateProvider(marketplace as any, {
    maxProductsPerConnection: 2
  });

  const candidates = await provider.listCandidates();

  assert.deepEqual(
    candidates.map((candidate) => candidate.product.id),
    ["active-1", "active-2"]
  );
});


test("skips active marketplace connections without a bound active affiliate account", async () => {
  const marketplace = {
    listConnections: async () => [
      { slug: "unbound", enabled: true, status: "active" },
      { slug: "bound", enabled: true, status: "active" }
    ],
    getAffiliateAccount: async (slug: string) => slug === "bound"
      ? ({ affiliateId: "affiliate-1", status: "active" })
      : ({ affiliateId: undefined, status: "active" }),
    discoverProducts: async (_slug: string) => [product("bound-product", "active")],
    getOffers: async (_slug: string, productId: string) => [offer(productId)]
  };

  const provider = new AutonomousMarketplaceCandidateProvider(marketplace as any);
  const candidates = await provider.listCandidates();

  assert.deepEqual(candidates.map((candidate) => candidate.product.id), ["bound-product"]);
});


test("uses persisted products and affiliate offers for affiliate-feed connections", async () => {
  const feedProducts = ["feed-product-1", "feed-product-2"].map((id) => ({
    ...product(id, "active"),
    marketplaceId: "feed-marketplace"
  }));
  const feedOffers = feedProducts.map((feedProduct) => ({
    ...offer(feedProduct.id),
    affiliateAccountId: "feed-account"
  }));
  let discoverCalled = false;
  let getOffersCalled = false;
  let listAffiliateOffersCalls = 0;
  const marketplace = {
    listConnections: async () => [{
      id: "feed-marketplace",
      slug: "shopee-affiliate-feed",
      connectionMode: "affiliate_feed",
      enabled: true,
      status: "active"
    }],
    getAffiliateAccount: async () => ({
      id: "feed-account",
      affiliateId: "affiliate-1",
      status: "active"
    }),
    discoverProducts: async () => {
      discoverCalled = true;
      return [];
    },
    getOffers: async () => {
      getOffersCalled = true;
      return [];
    },
    listActiveProductsByMarketplace: async (marketplaceId: string, limit: number) => {
      assert.equal(marketplaceId, "feed-marketplace");
      assert.equal(limit, 100);
      return feedProducts;
    },
    listActiveAffiliateOffersForProducts: async (accountId: string, productIds: string[]) => {
      assert.equal(accountId, "feed-account");
      assert.deepEqual(productIds, feedProducts.map((item) => item.id));
      listAffiliateOffersCalls += 1;
      return feedOffers;
    },
    listProducts: async () => { throw new Error("unscoped product list must not be called"); },
    listAffiliateOffers: async () => { throw new Error("unscoped offer list must not be called"); }
  };

  const provider = new AutonomousMarketplaceCandidateProvider(marketplace as any);
  const candidates = await provider.listCandidates();

  assert.equal(discoverCalled, false);
  assert.equal(getOffersCalled, false);
  assert.equal(listAffiliateOffersCalls, 1);
  assert.deepEqual(candidates.map((candidate) => candidate.product.id), ["feed-product-1", "feed-product-2"]);
  assert.deepEqual(candidates.map((candidate) => candidate.offers.map((item) => item.id)), [
    ["offer-feed-product-1"],
    ["offer-feed-product-2"]
  ]);
});


test("does not generate affiliate links when preview disables link resolution", async () => {
  let generateCalls = 0;
  const candidateProduct = product("preview-product", "active");
  const candidateOffer = {
    ...offer(candidateProduct.id),
    affiliateUrl: undefined,
    affiliateLinkStatus: "not_generated",
    externalOfferId: "external-offer-1"
  };
  const marketplace = {
    listConnections: async () => [{ slug: "mock", enabled: true, status: "active" }],
    getAffiliateAccount: async () => ({ affiliateId: "affiliate-1", status: "active" }),
    discoverProducts: async () => [candidateProduct],
    getOffers: async () => [candidateOffer],
    generateAffiliateLink: async () => {
      generateCalls += 1;
      return { ...candidateOffer, affiliateUrl: "https://example.test/generated", affiliateLinkStatus: "active" };
    }
  };

  const provider = new AutonomousMarketplaceCandidateProvider(marketplace as any);
  const candidates = await provider.listCandidates({ resolveAffiliateLinks: false });

  assert.equal(generateCalls, 0);
  assert.deepEqual(candidates[0]?.offers, []);
});


test("enforces a global product cap across multiple active connections", async () => {
  const calls: Array<{ slug: string; limit?: number }> = [];
  const marketplace = {
    listConnections: async () => [
      { slug: "first", enabled: true, status: "active" },
      { slug: "second", enabled: true, status: "active" }
    ],
    getAffiliateAccount: async () => ({ affiliateId: "affiliate-1", status: "active" }),
    discoverProducts: async (slug: string, limit?: number) => {
      calls.push({ slug, limit });
      return [product(`${slug}-1`, "active"), product(`${slug}-2`, "active")];
    },
    getOffers: async (_slug: string, productId: string) => [offer(productId)]
  };

  const provider = new AutonomousMarketplaceCandidateProvider(marketplace as any, {
    maxProductsPerConnection: 10,
    maxProductsPerCycle: 3
  });
  const candidates = await provider.listCandidates();

  assert.equal(candidates.length, 3);
  assert.deepEqual(candidates.map((item) => item.product.id), ["first-1", "first-2", "second-1"]);
  assert.deepEqual(calls, [{ slug: "first", limit: 3 }, { slug: "second", limit: 1 }]);
});

test("defaults the global product cap to 100 even when multiple connections are active", async () => {
  const marketplace = {
    listConnections: async () => [
      { slug: "first", enabled: true, status: "active" },
      { slug: "second", enabled: true, status: "active" }
    ],
    getAffiliateAccount: async () => ({ affiliateId: "affiliate-1", status: "active" }),
    discoverProducts: async (slug: string) => Array.from({ length: 80 }, (_, index) => product(`${slug}-${index}`, "active")),
    getOffers: async (_slug: string, productId: string) => [offer(productId)]
  };

  const candidates = await new AutonomousMarketplaceCandidateProvider(marketplace as any).listCandidates();
  assert.equal(candidates.length, 100);
});
