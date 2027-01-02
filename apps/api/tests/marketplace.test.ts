import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.js";
import { MarketplaceProviderRegistry, MockMarketplaceProvider } from "../src/domain/foundations.js";
import { MarketplaceService } from "../src/domain/marketplace.js";
import { InMemoryRepository } from "../src/domain/repository.js";

const connection = {
  id: "00000000-0000-4000-8000-000000000011", name: "Test catalog", slug: "test-catalog", providerSlug: "mock", connectionMode: "mock" as const, status: "active" as const, enabled: true,
  configuration: {}, healthStatus: "healthy" as const, healthMetadata: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
};
test("marketplace endpoints normalize products, persist offers, and generate mock-only links", async () => {
  // Build services explicitly to make this test's mock registration unambiguous.
  const registry = new MarketplaceProviderRegistry();
  registry.register(new MockMarketplaceProvider([{ externalProductId: "sku-1", name: "Test kettle", category: "kitchen", priceCents: 4299, currency: "USD", productUrl: "https://catalog.example.test/products/sku-1", availability: "in_stock" }], { "sku-1": [{ externalOfferId: "offer-1", priceCents: 4299, currency: "USD", commissionRateBps: 1200, availability: "in_stock" }] }));
  // The service factory accepts a registry; this test uses its public repositories through a fresh factory below.
  const { createServices } = await import("../src/domain/container.js");
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const repos = { affiliates: new InMemoryRepository<any>(), offers: new InMemoryRepository<any>(), conversions: new InMemoryRepository<any>(), commissions: new InMemoryRepository<any>(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository() };
  await repos.marketplaceConnections.save(connection);
  const configured = createServices(repos, { run: (work) => work({ conversions: repos.conversions, commissions: repos.commissions }) }, registry);
  let autonomousTriggerCalls = 0;
  configured.autonomousScheduler.trigger = async () => { autonomousTriggerCalls += 1; return undefined; };
  const app = createApp(configured);
  const discover = await app.inject({ method: "POST", url: "/api/v1/marketplaces/test-catalog/products/discover" });
  assert.equal(discover.statusCode, 200);
  assert.equal(discover.json().data[0].name, "Test kettle");
  const discoveredProduct = discover.json().data[0];
  const mediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: "https://cdn.example.com/product.jpg", videoUrl: "https://cdn.example.com/product.mp4" } });
  assert.equal(mediaUpdate.statusCode, 200);
  assert.equal(mediaUpdate.json().imageUrl, "https://cdn.example.com/product.jpg");
  assert.equal(mediaUpdate.json().videoUrl, "https://cdn.example.com/product.mp4");
  assert.equal(mediaUpdate.json().productUrl, discoveredProduct.productUrl);
  assert.equal(autonomousTriggerCalls, 1);
  const unchangedMediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: "https://cdn.example.com/product.jpg", videoUrl: "https://cdn.example.com/product.mp4" } });
  assert.equal(unchangedMediaUpdate.statusCode, 200);
  assert.equal(unchangedMediaUpdate.json().updatedAt, mediaUpdate.json().updatedAt);
  assert.equal(autonomousTriggerCalls, 1);
  const clearMediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: null } });
  assert.equal(clearMediaUpdate.statusCode, 200);
  assert.equal(clearMediaUpdate.json().imageUrl ?? null, null);
  assert.equal(clearMediaUpdate.json().videoUrl, "https://cdn.example.com/product.mp4");
  const invalidMediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: "http://not-secure.example.test/product.jpg" } });
  assert.equal(invalidMediaUpdate.statusCode, 400);
  const credentialedMediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: "https://operator:password@cdn.example.com/product.jpg" } });
  assert.equal(credentialedMediaUpdate.statusCode, 400);
  const privateMediaUpdate = await app.inject({ method: "PATCH", url: `/api/v1/products/${discoveredProduct.id}/media`, payload: { imageUrl: "https://127.0.0.1/product.jpg" } });
  assert.equal(privateMediaUpdate.statusCode, 400);

  const identityUpdate = await app.inject({
    method: "PATCH",
    url: `/api/v1/products/${discoveredProduct.id}/identity`,
    payload: { brand: "Acme", model: "Kettle X2", sku: "KT-X2-01", variant: "1.5 L" }
  });
  assert.equal(identityUpdate.statusCode, 200);
  assert.deepEqual(identityUpdate.json().discoverySignals.productIdentity, { brand: "Acme", model: "Kettle X2", sku: "KT-X2-01", variant: "1.5 L" });
  assert.equal(identityUpdate.json().videoUrl, "https://cdn.example.com/product.mp4");
  const partialIdentityUpdate = await app.inject({
    method: "PATCH",
    url: `/api/v1/products/${discoveredProduct.id}/identity`,
    payload: { model: "Kettle X3" }
  });
  assert.equal(partialIdentityUpdate.statusCode, 200);
  assert.deepEqual(partialIdentityUpdate.json().discoverySignals.productIdentity, { brand: "Acme", model: "Kettle X3", sku: "KT-X2-01", variant: "1.5 L" });
  const invalidIdentityUpdate = await app.inject({
    method: "PATCH",
    url: `/api/v1/products/${discoveredProduct.id}/identity`,
    payload: { brand: "x".repeat(121) }
  });
  assert.equal(invalidIdentityUpdate.statusCode, 400);

  const link = await app.inject({ method: "POST", url: "/api/v1/marketplaces/test-catalog/products/sku-1/offers/offer-1/affiliate-link" });
  assert.equal(link.statusCode, 200);
  assert.equal(link.json().affiliateLinkStatus, "active");
  assert.match(link.json().affiliateUrl, /^https:\/\/mock-marketplace\.invalid\//);
  await app.close();
});

test("unconfigured marketplace never impersonates a connected provider", async () => {
  const app = createApp();
  const response = await app.inject({ method: "POST", url: "/api/v1/marketplaces/not-real/products/discover" });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error, "MARKETPLACE_NOT_CONFIGURED");
  await app.close();
});

test("marketplace persistence recovers from concurrent unique inserts", async () => {
  const registry = new MarketplaceProviderRegistry();
  registry.register(new MockMarketplaceProvider([{ externalProductId: "sku-race", name: "Raced kettle", priceCents: 4299, currency: "USD", productUrl: "https://catalog.example.test/products/sku-race", availability: "in_stock" }], { "sku-race": [{ externalOfferId: "offer-race", priceCents: 4299, currency: "USD", commissionRateBps: 1200, availability: "in_stock" }] }));
  const racedProduct = { id: "00000000-0000-4000-8000-000000000021", marketplaceId: connection.id, externalProductId: "sku-race", name: "Raced kettle", priceCents: 4299, currency: "USD", productUrl: "https://catalog.example.test/products/sku-race", status: "active" as const, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const racedAccount = { id: "00000000-0000-4000-8000-000000000022", marketplaceId: connection.id, name: "Test affiliate account", status: "active" as const, configuration: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const racedOffer = { id: "00000000-0000-4000-8000-000000000023", productId: racedProduct.id, affiliateAccountId: racedAccount.id, externalOfferId: "offer-race", priceCents: 4299, currency: "USD", commissionRateBps: 1200, availability: "in_stock" as const, availabilityMetadata: {}, affiliateLinkStatus: "not_generated" as const, status: "active" as const, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  let productLookup = true;
  let accountLookup = true;
  let offerLookup = true;
  let productSave = true;
  let accountSave = true;
  let offerSave = true;
  const uniqueViolation = () => Object.assign(new Error("duplicate key"), { code: "23505" });
  const products = { async list() { return []; }, async listByMarketplace() { return []; }, async findById() { return undefined; }, async findByMarketplaceProduct() { if (productLookup) { productLookup = false; return undefined; } return racedProduct; }, async save(entity: typeof racedProduct) { if (productSave) { productSave = false; throw uniqueViolation(); } return entity; } };
  const accounts = { async list() { return []; }, async findById() { return undefined; }, async findByMarketplace() { if (accountLookup) { accountLookup = false; return undefined; } return racedAccount; }, async save(entity: typeof racedAccount) { if (accountSave) { accountSave = false; throw uniqueViolation(); } return entity; } };
  const offers = { async list() { return []; }, async listActiveByAccountAndProducts() { return []; }, async findById() { return undefined; }, async findByAccountOffer() { if (offerLookup) { offerLookup = false; return undefined; } return racedOffer; }, async save(entity: typeof racedOffer) { if (offerSave) { offerSave = false; throw uniqueViolation(); } return entity; } };
  const connections = { async list() { return [connection]; }, async findById() { return connection; }, async findBySlug() { return connection; }, async save(entity: typeof connection) { return entity; } };
  const service = new MarketplaceService(registry, connections, products, accounts, new InMemoryRepository<import("@affiliateos/shared").Affiliate>(), offers, new InMemoryRepository<import("@affiliateos/shared").Offer>());
  const result = await service.getOffers(connection.slug, "sku-race");
  assert.equal(result.length, 1);
  assert.equal(result[0].id, racedOffer.id);
  assert.equal(result[0].productId, racedProduct.id);
  assert.equal(result[0].affiliateAccountId, racedAccount.id);
});


test("marketplace lookup prefers the active affiliate account over an inactive historical account", async () => {
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const repos = { affiliates: new InMemoryRepository<any>(), offers: new InMemoryRepository<any>(), conversions: new InMemoryRepository<any>(), commissions: new InMemoryRepository<any>(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository() };
  await repos.marketplaceConnections.save(connection);
  await repos.affiliateAccounts.save({ id: "00000000-0000-4000-8000-000000000041", marketplaceId: connection.id, name: "Old inactive account", status: "inactive", configuration: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  await repos.affiliateAccounts.save({ id: "00000000-0000-4000-8000-000000000042", marketplaceId: connection.id, name: "Current active account", status: "active", affiliateId: "00000000-0000-4000-8000-000000000043", configuration: {}, createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" });
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), repos.marketplaceConnections, repos.products, repos.affiliateAccounts, repos.affiliates, repos.affiliateOffers, repos.offers);

  const account = await service.getAffiliateAccount(connection.slug);

  assert.equal(account.id, "00000000-0000-4000-8000-000000000042");
  assert.equal(account.status, "active");
});

test("marketplace account binding persists the internal affiliate identity", async () => {
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const repos = { affiliates: new InMemoryRepository<any>(), offers: new InMemoryRepository<any>(), conversions: new InMemoryRepository<any>(), commissions: new InMemoryRepository<any>(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository() };
  await repos.marketplaceConnections.save(connection);
  const { MarketplaceProviderRegistry } = await import("../src/domain/foundations.js");
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), repos.marketplaceConnections, repos.products, repos.affiliateAccounts, repos.affiliates, repos.affiliateOffers, repos.offers);
  const affiliateId = "00000000-0000-4000-8000-000000000031";
  await repos.affiliates.save({ id: affiliateId, name: "Bound affiliate", email: "bound@example.test", status: "active", createdAt: "2026-01-01T00:00:00.000Z" });
  const bound = await service.bindAffiliateAccount(connection.slug, affiliateId);
  assert.equal(bound.affiliateId, affiliateId);
  assert.equal((await service.getAffiliateAccount(connection.slug)).affiliateId, affiliateId);
});


test("marketplace account binding rejects an unknown affiliate identity", async () => {
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const repos = { affiliates: new InMemoryRepository<any>(), offers: new InMemoryRepository<any>(), conversions: new InMemoryRepository<any>(), commissions: new InMemoryRepository<any>(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository() };
  await repos.marketplaceConnections.save(connection);
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), repos.marketplaceConnections, repos.products, repos.affiliateAccounts, repos.affiliates, repos.affiliateOffers, repos.offers);
  await assert.rejects(() => service.bindAffiliateAccount(connection.slug, "00000000-0000-4000-8000-000000000099"), (error: any) => error?.code === "AFFILIATE_NOT_FOUND");
});

test("marketplace product ingestion rejects unsafe video media URLs", async () => {
  const registry = new MarketplaceProviderRegistry();
  registry.register(new MockMarketplaceProvider([{
    externalProductId: "sku-video-invalid",
    name: "Video product",
    priceCents: 4299,
    currency: "USD",
    productUrl: "https://catalog.example.test/products/sku-video-invalid",
    videoUrl: "javascript:alert(1)",
    availability: "in_stock"
  }]));
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const repos = { affiliates: new InMemoryRepository<any>(), offers: new InMemoryRepository<any>(), conversions: new InMemoryRepository<any>(), commissions: new InMemoryRepository<any>(), marketplaceConnections: new InMemoryMarketplaceConnectionRepository(), affiliateAccounts: new InMemoryAffiliateAccountRepository(), products: new InMemoryProductCatalogRepository(), affiliateOffers: new InMemoryAffiliateOfferRepository() };
  await repos.marketplaceConnections.save(connection);
  const service = new MarketplaceService(registry, repos.marketplaceConnections, repos.products, repos.affiliateAccounts, repos.affiliateOffers, repos.offers);
  await assert.rejects(() => service.discoverProducts(connection.slug), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "INVALID_MARKETPLACE_PRODUCT");
    return true;
  });
});

test("Shopee CSV reimport preserves an existing category when the later row omits it", async () => {
  const {
    InMemoryAffiliateAccountRepository,
    InMemoryAffiliateOfferRepository,
    InMemoryMarketplaceConnectionRepository,
    InMemoryProductCatalogRepository,
    InMemoryRepository
  } = await import("../src/domain/repository.js");
  const affiliates = new InMemoryRepository<import("@affiliateos/shared").Affiliate>();
  const offers = new InMemoryRepository<import("@affiliateos/shared").Offer>();
  const products = new InMemoryProductCatalogRepository();
  const accounts = new InMemoryAffiliateAccountRepository();
  const affiliateOffers = new InMemoryAffiliateOfferRepository();
  const connections = new InMemoryMarketplaceConnectionRepository();
  let batchProductLookups = 0;
  let individualProductLookups = 0;
  let productWriteBatches = 0;
  let offerWriteBatches = 0;
  const originalProductWrite = products.upsertManyByMarketplaceProduct.bind(products);
  const originalOfferWrite = affiliateOffers.saveManyById.bind(affiliateOffers);
  products.upsertManyByMarketplaceProduct = async (entities) => {
    productWriteBatches += 1;
    return originalProductWrite(entities);
  };
  affiliateOffers.saveManyById = async (entities) => {
    offerWriteBatches += 1;
    return originalOfferWrite(entities);
  };
  const originalBatchLookup = products.findManyByMarketplaceProducts.bind(products);
  const originalSingleLookup = products.findByMarketplaceProduct.bind(products);
  products.findManyByMarketplaceProducts = async (marketplaceId, externalProductIds) => {
    batchProductLookups += 1;
    return originalBatchLookup(marketplaceId, externalProductIds);
  };
  products.findByMarketplaceProduct = async (marketplaceId, externalProductId) => {
    individualProductLookups += 1;
    return originalSingleLookup(marketplaceId, externalProductId);
  };
  const affiliateId = "00000000-0000-4000-8000-000000000091";
  await affiliates.save({
    id: affiliateId,
    name: "CSV category test affiliate",
    email: "category-test@example.invalid",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z"
  });
  const service = new MarketplaceService(
    new MarketplaceProviderRegistry(),
    connections,
    products,
    accounts,
    affiliates,
    affiliateOffers,
    offers
  );
  const baseItem = {
    externalProductId: "shopee-category-preserve-1",
    name: "Test product",
    priceCents: 125000,
    currency: "IDR",
    productUrl: "https://shopee.co.id/product/1/123",
    affiliateUrl: "https://s.shopee.co.id/example",
    availability: "in_stock" as const,
    commissionRateBps: 850,
    commissionAmountCents: 4675
  };
  const firstImport = await service.importShopeeAffiliateFeed({
    affiliateId,
    items: [{
      ...baseItem,
      category: "Elektronik",
      imageUrl: "https://cdn.example.test/shopee-product-image.jpg",
      videoUrl: "https://cdn.example.test/shopee-product-video.mp4",
      metadata: { productIdentity: { brand: "ContohBrand", model: "AB-123", sku: "SKU-7788", variant: "Hitam 1L" } }
    }]
  });
  const reimportWithoutMediaColumns = await service.importShopeeAffiliateFeed({
    affiliateId,
    items: [{
      ...baseItem,
      category: "Elektronik",
      metadata: { productIdentity: { brand: "ContohBrand", model: "AB-123", sku: "SKU-7788", variant: "Hitam 1L" } }
    }]
  });
  assert.equal(firstImport.changed, true);
  assert.equal(reimportWithoutMediaColumns.changed, false);
  assert.equal(batchProductLookups, 2);
  assert.equal(individualProductLookups, 0);
  assert.equal(productWriteBatches, 1, "unchanged product reimport skips upsert");
  assert.equal(offerWriteBatches, 1, "unchanged offer reimport skips upsert");

  const productOnlyChange = await service.importShopeeAffiliateFeed({
    affiliateId,
    items: [{
      ...baseItem,
      category: "Elektronik - diperbarui",
      imageUrl: "https://cdn.example.test/shopee-product-image.jpg",
      videoUrl: "https://cdn.example.test/shopee-product-video.mp4",
      metadata: { productIdentity: { brand: "ContohBrand", model: "AB-123", sku: "SKU-7788", variant: "Hitam 1L" } }
    }]
  });
  assert.equal(productOnlyChange.changed, true, "a product-only change must request an autonomous cycle");
  assert.equal(productOnlyChange.importedProducts, 1);
  assert.equal(productOnlyChange.importedOffers, 1, "counts describe matched feed rows, not only changed offers");
  assert.equal(productWriteBatches, 2);
  assert.equal(offerWriteBatches, 1, "product-only changes must not rewrite unchanged offers");

  const saved = await products.findByMarketplaceProduct(
    (await connections.findBySlug("shopee-affiliate-feed"))!.id,
    baseItem.externalProductId
  );
  assert.equal(saved?.category, "Elektronik - diperbarui");
  assert.equal(saved?.imageUrl, "https://cdn.example.test/shopee-product-image.jpg");
  assert.equal(saved?.videoUrl, "https://cdn.example.test/shopee-product-video.mp4");
  assert.deepEqual(saved?.discoverySignals?.productIdentity, { brand: "ContohBrand", model: "AB-123", sku: "SKU-7788", variant: "Hitam 1L" });
});


test("Shopee CSV media provenance is retained when it is the only discovery metadata", async () => {
  const {
    InMemoryAffiliateAccountRepository,
    InMemoryAffiliateOfferRepository,
    InMemoryMarketplaceConnectionRepository,
    InMemoryProductCatalogRepository,
    InMemoryRepository
  } = await import("../src/domain/repository.js");
  const affiliates = new InMemoryRepository<import("@affiliateos/shared").Affiliate>();
  const products = new InMemoryProductCatalogRepository();
  const connections = new InMemoryMarketplaceConnectionRepository();
  const service = new MarketplaceService(
    new MarketplaceProviderRegistry(),
    connections,
    products,
    new InMemoryAffiliateAccountRepository(),
    affiliates,
    new InMemoryAffiliateOfferRepository(),
    new InMemoryRepository<import("@affiliateos/shared").Offer>()
  );
  const affiliateId = "00000000-0000-4000-8000-000000000092";
  await affiliates.save({
    id: affiliateId,
    name: "CSV media provenance test affiliate",
    email: "media-provenance@example.invalid",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z"
  });
  const importedAt = "2026-12-10T00:00:00.000Z";
  const sourceReference = "shopee-csv-media-fixture.csv";
  await service.importShopeeAffiliateFeed({
    affiliateId,
    items: [{
      externalProductId: "shopee-media-provenance-only-1",
      name: "Media provenance only product",
      priceCents: 125000,
      currency: "IDR",
      productUrl: "https://shopee.co.id/product/1/456",
      affiliateUrl: "https://s.shopee.co.id/media-example",
      availability: "in_stock",
      commissionRateBps: 850,
      imageUrl: "https://cf.shopee.co.id/file/product-image.jpg",
      videoUrl: "https://cdn.example.test/product-video.mp4",
      metadata: {
        mediaImport: {
          image: { source: "shopee-affiliate-csv", sourceReference, importedAt },
          video: { source: "shopee-affiliate-csv", sourceReference, importedAt }
        }
      }
    }]
  });
  const connection = await connections.findBySlug("shopee-affiliate-feed");
  assert.ok(connection);
  const saved = await products.findByMarketplaceProduct(connection.id, "shopee-media-provenance-only-1");
  assert.equal(saved?.imageUrl, "https://cf.shopee.co.id/file/product-image.jpg");
  assert.equal(saved?.videoUrl, "https://cdn.example.test/product-video.mp4");
  assert.deepEqual(saved?.discoverySignals?.mediaImport, {
    image: { source: "shopee-affiliate-csv", sourceReference, importedAt },
    video: { source: "shopee-affiliate-csv", sourceReference, importedAt }
  });
});



test("marketplace offer verification uses batched related records when repository supports it", async () => {
  const offer = {
    id: "00000000-0000-4000-8000-000000000051",
    productId: "00000000-0000-4000-8000-000000000052",
    affiliateAccountId: "00000000-0000-4000-8000-000000000053",
    availability: "in_stock" as const,
    availabilityMetadata: {},
    affiliateLinkStatus: "not_generated" as const,
    status: "active" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  };
  let batchCalls = 0;
  const offers = {
    async list() { throw new Error("legacy N+1 path should not run"); },
    async findById() { return undefined; },
    async save(entity: any) { return entity; },
    async findByConversionOfferId() { return undefined; },
    async findByAccountOffer() { return undefined; },
    async listActiveByAccountAndProducts() { return []; },
    async listVerificationRows(input: { limit: number }) {
      batchCalls += 1;
      assert.equal(input.limit, 26);
      return [{
        ...offer,
        affiliateId: "00000000-0000-4000-8000-000000000054",
        affiliateName: "Affiliate",
        affiliateAccountName: "Affiliate account",
        marketplaceSlug: connection.slug,
        productExternalId: "sku-batch",
        productName: "Batch product",
        productUrl: "https://shop.example.test/p/sku-batch"
      }];
    }
  };
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), new InMemoryRepository<any>(), new InMemoryRepository<any>(), new InMemoryRepository<any>(), new InMemoryRepository<any>(), offers as any, new InMemoryRepository<any>());
  const result = await service.listAffiliateOfferVerification();
  assert.equal(batchCalls, 1);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].affiliateName, "Affiliate");
  assert.equal(result.items[0].affiliateAccountName, "Affiliate account");
  assert.equal(result.items[0].marketplaceSlug, connection.slug);
  assert.equal(result.items[0].productExternalId, "sku-batch");
  assert.equal(result.items[0].productName, "Batch product");
  assert.equal(result.items[0].productUrl, "https://shop.example.test/p/sku-batch");
  assert.equal(result.hasMore, false);
});

test("marketplace offer verification uses stable keyset pages without gaps", async () => {
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const affiliates = new InMemoryRepository<any>();
  const offers = new InMemoryRepository<any>();
  const accounts = new InMemoryAffiliateAccountRepository();
  const connections = new InMemoryMarketplaceConnectionRepository();
  const products = new InMemoryProductCatalogRepository();
  const affiliateOffers = new InMemoryAffiliateOfferRepository();
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), connections, products, accounts, affiliates, affiliateOffers, offers);
  const createdAt = "2026-02-01T00:00:00.000Z";
  for (const id of [
    "00000000-0000-4000-8000-000000000101",
    "00000000-0000-4000-8000-000000000102",
    "00000000-0000-4000-8000-000000000103"
  ]) {
    await affiliateOffers.save({ id, affiliateAccountId: "00000000-0000-4000-8000-000000000111", productId: "00000000-0000-4000-8000-000000000121", status: "active", createdAt, updatedAt: createdAt } as any);
  }
  const first = await service.listAffiliateOfferVerification({ limit: 2 });
  assert.deepEqual(first.items.map((row) => row.id), [
    "00000000-0000-4000-8000-000000000101",
    "00000000-0000-4000-8000-000000000102"
  ]);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);
  const second = await service.listAffiliateOfferVerification({ limit: 2, cursor: first.nextCursor! });
  assert.deepEqual(second.items.map((row) => row.id), ["00000000-0000-4000-8000-000000000103"]);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
});

test("marketplace offer verification rejects malformed cursors", async () => {
  const { InMemoryAffiliateAccountRepository, InMemoryAffiliateOfferRepository, InMemoryMarketplaceConnectionRepository, InMemoryProductCatalogRepository, InMemoryRepository } = await import("../src/domain/repository.js");
  const service = new MarketplaceService(new MarketplaceProviderRegistry(), new InMemoryMarketplaceConnectionRepository(), new InMemoryProductCatalogRepository(), new InMemoryAffiliateAccountRepository(), new InMemoryRepository<any>(), new InMemoryAffiliateOfferRepository(), new InMemoryRepository<any>());
  await assert.rejects(
    () => service.listAffiliateOfferVerification({ limit: 25, cursor: "not-a-valid-cursor" }),
    (error: any) => error?.code === "INVALID_AFFILIATE_OFFER_VERIFICATION_CURSOR" && error?.statusCode === 400
  );
});


test("Shopee CSV re-import without media columns preserves media URLs and per-asset provenance", async () => {
  const {
    InMemoryAffiliateAccountRepository,
    InMemoryAffiliateOfferRepository,
    InMemoryMarketplaceConnectionRepository,
    InMemoryProductCatalogRepository,
    InMemoryRepository
  } = await import("../src/domain/repository.js");
  const affiliates = new InMemoryRepository<import("@affiliateos/shared").Affiliate>();
  const products = new InMemoryProductCatalogRepository();
  const connections = new InMemoryMarketplaceConnectionRepository();
  const service = new MarketplaceService(
    new MarketplaceProviderRegistry(),
    connections,
    products,
    new InMemoryAffiliateAccountRepository(),
    affiliates,
    new InMemoryAffiliateOfferRepository(),
    new InMemoryRepository<import("@affiliateos/shared").Offer>()
  );
  const affiliateId = "00000000-0000-4000-8000-000000000093";
  await affiliates.save({
    id: affiliateId,
    name: "CSV media re-import retention test",
    email: "media-reimport@example.invalid",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z"
  });

  const baseItem = {
    externalProductId: "shopee-media-reimport-1",
    name: "Media re-import product",
    priceCents: 125000,
    currency: "IDR",
    productUrl: "https://shopee.co.id/product/1/457",
    affiliateUrl: "https://s.shopee.co.id/media-reimport",
    availability: "in_stock" as const,
    commissionRateBps: 850
  };
  const firstImportedAt = "2026-12-10T00:00:00.000Z";
  const firstSourceReference = "shopee-export-2026-12-10.csv";
  await service.importShopeeAffiliateFeed({
    affiliateId,
    sourceReference: firstSourceReference,
    items: [{
      ...baseItem,
      imageUrl: "https://cf.shopee.co.id/file/first-image.jpg",
      videoUrl: "https://down-id.img.susercontent.com/file/first-video.mp4",
      metadata: {
        mediaImport: {
          image: { source: "shopee-affiliate-csv", sourceReference: firstSourceReference, importedAt: firstImportedAt },
          video: { source: "shopee-affiliate-csv", sourceReference: firstSourceReference, importedAt: firstImportedAt }
        }
      }
    }]
  });

  const connection = await connections.findBySlug("shopee-affiliate-feed");
  assert.ok(connection);
  const beforeNoMediaReimport = await products.findByMarketplaceProduct(connection.id, baseItem.externalProductId);
  assert.ok(beforeNoMediaReimport);
  const noMediaReimport = await service.importShopeeAffiliateFeed({
    affiliateId,
    sourceReference: "shopee-export-2026-12-11-no-media.csv",
    items: [{ ...baseItem }]
  });
  assert.equal(noMediaReimport.importedProducts, 1);
  const afterNoMediaReimport = await products.findByMarketplaceProduct(connection.id, baseItem.externalProductId);
  assert.equal(afterNoMediaReimport?.updatedAt, beforeNoMediaReimport.updatedAt, "an export without media columns must not rewrite the product");

  assert.equal(afterNoMediaReimport?.imageUrl, "https://cf.shopee.co.id/file/first-image.jpg");
  assert.equal(afterNoMediaReimport?.videoUrl, "https://down-id.img.susercontent.com/file/first-video.mp4");
  assert.deepEqual(afterNoMediaReimport?.discoverySignals?.mediaImport, {
    image: { source: "shopee-affiliate-csv", sourceReference: firstSourceReference, importedAt: firstImportedAt },
    video: { source: "shopee-affiliate-csv", sourceReference: firstSourceReference, importedAt: firstImportedAt }
  });

  const replacementImportedAt = "2026-12-11T00:00:00.000Z";
  const replacementSourceReference = "shopee-export-2026-12-11-image-refresh.csv";
  await service.importShopeeAffiliateFeed({
    affiliateId,
    sourceReference: replacementSourceReference,
    items: [{
      ...baseItem,
      imageUrl: "https://cf.shopee.co.id/file/replacement-image.jpg",
      metadata: {
        mediaImport: {
          image: { source: "shopee-affiliate-csv", sourceReference: replacementSourceReference, importedAt: replacementImportedAt }
        }
      }
    }]
  });

  const afterImageOnlyRefresh = await products.findByMarketplaceProduct(connection.id, baseItem.externalProductId);
  assert.equal(afterImageOnlyRefresh?.imageUrl, "https://cf.shopee.co.id/file/replacement-image.jpg");
  assert.equal(afterImageOnlyRefresh?.videoUrl, "https://down-id.img.susercontent.com/file/first-video.mp4");
  assert.deepEqual(afterImageOnlyRefresh?.discoverySignals?.mediaImport, {
    image: { source: "shopee-affiliate-csv", sourceReference: replacementSourceReference, importedAt: replacementImportedAt },
    video: { source: "shopee-affiliate-csv", sourceReference: firstSourceReference, importedAt: firstImportedAt }
  });
});
