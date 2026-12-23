import { randomUUID } from "node:crypto";
import type { AffiliateAccount, AffiliateOffer, Offer, CreateMarketplaceConnectionRequest, MarketplaceConnection, MarketplaceConnectionView, MarketplaceProviderInfo, MarketplaceProductInput, MarketplaceOfferInput, Product, ProductDiscoverySignals, UpdateMarketplaceConnectionRequest, ImportShopeeAffiliateFeedRequest, ImportShopeeAffiliateFeedResult } from "@affiliateos/shared";
import { DomainError } from "./errors.js";
import { MARKETPLACE_ENABLE_CONFIRMATION } from "./marketplace-confirmation.js";
import type { AffiliateAccountRepository, AffiliateOfferRepository, MarketplaceConnectionRepository, ProductCatalogRepository, Repository, TransactionManager } from "./repository.js";
import { MarketplaceProviderRegistry } from "./foundations.js";
import type { MarketplaceProvider } from "./foundations.js";
import type { ProviderEventSignatureHeaders } from "./foundations.js";
const now = () => new Date().toISOString();
const isUniqueViolation = (error: unknown): boolean => error instanceof Error && "code" in error && (error as { code?: unknown }).code === "23505";
export class MarketplaceService {
  constructor(private readonly registry: MarketplaceProviderRegistry, private readonly connections: MarketplaceConnectionRepository, private readonly products: ProductCatalogRepository, private readonly accounts: AffiliateAccountRepository, private readonly affiliates: Repository<import("@affiliateos/shared").Affiliate>, private readonly offers: AffiliateOfferRepository, private readonly conversionOffers: Repository<Offer>, private readonly importTransactionManager?: Pick<TransactionManager, "runMarketplaceImport">) {}
  async listProviders(): Promise<MarketplaceProviderInfo[]> { const configured = await this.connections.list(); return this.registry.list().map((provider) => ({ slug: provider.slug, displayName: provider.displayName, connectionMode: provider.connectionMode, configured: configured.some((connection) => connection.providerSlug === provider.slug), capabilities: [...provider.capabilities], supportsConnectionTest: Boolean(provider.testConnection) })); }
  async listConnections(): Promise<MarketplaceConnectionView[]> { return (await this.connections.list()).map(this.toView); }
  async listProducts(): Promise<Product[]> { return this.products.list(); }
  async findProductById(productId: string): Promise<Product | undefined> { return this.products.findById(productId); }
  async listProductsPage(input: { limit: number; cursor?: string; query?: string }) {
    let afterId: string | undefined;
    if (input.cursor) {
      try {
        const decoded = Buffer.from(input.cursor, "base64url").toString("utf8");
        if (Buffer.from(decoded).toString("base64url") !== input.cursor) throw new Error("Invalid cursor encoding");
        const parsed = JSON.parse(decoded) as { id?: unknown };
        if (typeof parsed.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)) throw new Error("Invalid cursor payload");
        afterId = parsed.id;
      } catch { throw new DomainError("INVALID_PRODUCT_COLLECTION_CURSOR", "Cursor pagination value is invalid.", 400); }
    }
    const rows = this.products.listPage
      ? await this.products.listPage({ afterId, limit: input.limit + 1, query: input.query })
      : (await this.products.list()).filter((product) => (!afterId || product.id > afterId) && (!input.query || product.name.toLocaleLowerCase("id-ID").includes(input.query.toLocaleLowerCase("id-ID")) || product.externalProductId.toLocaleLowerCase("id-ID").includes(input.query.toLocaleLowerCase("id-ID")))).sort((a, b) => a.id.localeCompare(b.id)).slice(0, input.limit + 1);
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return { items, hasMore, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ id: last.id })).toString("base64url") : null };
  }
  async listActiveProductsByMarketplace(marketplaceId: string, limit: number): Promise<Product[]> {
    return this.products.listByMarketplace(marketplaceId, "active", limit);
  }
  async updateProductMedia(productId: string, input: { imageUrl?: string | null; videoUrl?: string | null }): Promise<Product> {
    const result = await this.updateProductMediaWithChange(productId, input);
    return result.product;
  }
  async updateProductMediaWithChange(productId: string, input: { imageUrl?: string | null; videoUrl?: string | null }): Promise<{ product: Product; changed: boolean }> {
    const id = productId.trim();
    if (!id) throw new DomainError("INVALID_PRODUCT_ID", "Product ID is required.", 400);
    const product = await this.products.findById(id);
    if (!product) throw new DomainError("PRODUCT_NOT_FOUND", "The product does not exist.", 404);
    for (const [field, value] of [["imageUrl", input.imageUrl], ["videoUrl", input.videoUrl]] as const) {
      if (value === undefined || value === null) continue;
      let url: URL;
      try { url = new URL(value); } catch { throw new DomainError("INVALID_PRODUCT_MEDIA_URL", `${field} must be a valid HTTPS URL.`, 400); }
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password) throw new DomainError("INVALID_PRODUCT_MEDIA_URL", `${field} must be a valid HTTPS URL without embedded credentials.`, 400);
    }
    const imageUrl = input.imageUrl === undefined ? product.imageUrl : input.imageUrl === null ? null as unknown as string : input.imageUrl;
    const videoUrl = input.videoUrl === undefined ? product.videoUrl : input.videoUrl === null ? null as unknown as string : input.videoUrl;
    if (imageUrl === product.imageUrl && videoUrl === product.videoUrl) return { product, changed: false };
    const updated = await this.products.save({ ...product, imageUrl, videoUrl, updatedAt: now() });
    return { product: updated, changed: true };
  }
  async updateProductIdentity(productId: string, input: { brand?: string | null; model?: string | null; sku?: string | null; variant?: string | null }): Promise<Product> {
    const id = productId.trim();
    if (!id) throw new DomainError("INVALID_PRODUCT_ID", "Product ID is required.", 400);
    const product = await this.products.findById(id);
    if (!product) throw new DomainError("PRODUCT_NOT_FOUND", "The product does not exist.", 404);
    const signals = product.discoverySignals ?? {};
    const identity = { ...(signals.productIdentity ?? {}) };
    for (const field of ["brand", "model", "sku", "variant"] as const) {
      const value = input[field];
      if (value === undefined) continue;
      if (value === null || value.trim().length === 0) delete identity[field];
      else identity[field] = value.trim();
    }
    const hasIdentity = Object.keys(identity).length > 0;
    const discoverySignals = { ...signals, ...(hasIdentity ? { productIdentity: identity } : {}) };
    if (!hasIdentity) delete (discoverySignals as { productIdentity?: unknown }).productIdentity;
    if (JSON.stringify(discoverySignals) === JSON.stringify(signals)) return product;
    return this.products.save({ ...product, discoverySignals: Object.keys(discoverySignals).length ? discoverySignals : undefined, updatedAt: now() });
  }
  async listAffiliateOffers(): Promise<AffiliateOffer[]> { return this.offers.list(); }
  async listAffiliateOffersPage(input: { limit: number; cursor?: string }) {
    let after: { createdAt: string; id: string } | undefined;
    if (input.cursor) {
      try {
        const decoded = Buffer.from(input.cursor, "base64url").toString("utf8");
        if (Buffer.from(decoded).toString("base64url") !== input.cursor) throw new Error("Invalid cursor encoding");
        const parsed = JSON.parse(decoded) as { createdAt?: unknown; id?: unknown };
        if (typeof parsed.createdAt !== "string" || !Number.isFinite(Date.parse(parsed.createdAt)) || typeof parsed.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)) throw new Error("Invalid cursor payload");
        after = { createdAt: new Date(parsed.createdAt).toISOString(), id: parsed.id };
      } catch { throw new DomainError("INVALID_AFFILIATE_OFFER_COLLECTION_CURSOR", "Cursor pagination value is invalid.", 400); }
    }
    const rows = this.offers.listPage
      ? await this.offers.listPage({ after, limit: input.limit + 1 })
      : (await this.offers.list()).filter((offer) => !after || offer.createdAt > after.createdAt || (offer.createdAt === after.createdAt && offer.id > after.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).slice(0, input.limit + 1);
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    return { items, hasMore, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString("base64url") : null };
  }
  async listActiveAffiliateOffersForProducts(affiliateAccountId: string, productIds: string[]): Promise<AffiliateOffer[]> {
    if (!productIds.length) return [];
    return this.offers.listActiveByAccountAndProducts(affiliateAccountId, productIds);
  }
  async listAffiliateOfferVerification(input: { limit: number; cursor?: string } = { limit: 25 }) {
    let after: { createdAt: string; id: string } | undefined;
    if (input.cursor) {
      try {
        const decoded = Buffer.from(input.cursor, "base64url").toString("utf8");
        if (Buffer.from(decoded).toString("base64url") !== input.cursor) throw new Error("Invalid cursor encoding");
        const parsed = JSON.parse(decoded) as { createdAt?: unknown; id?: unknown };
        if (typeof parsed.createdAt !== "string" || !Number.isFinite(Date.parse(parsed.createdAt)) ||
            typeof parsed.id !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)) {
          throw new Error("Invalid cursor payload");
        }
        after = { createdAt: new Date(parsed.createdAt).toISOString(), id: parsed.id };
      } catch {
        throw new DomainError("INVALID_AFFILIATE_OFFER_VERIFICATION_CURSOR", "Cursor pagination value is invalid.", 400);
      }
    }
    const rows = this.offers.listVerificationRows
      ? await this.offers.listVerificationRows({ after, limit: input.limit + 1 })
      : await this.listAffiliateOfferVerificationInMemory(after, input.limit + 1);
    const hasMore = rows.length > input.limit;
    const items = rows.slice(0, input.limit);
    const last = items.at(-1);
    const nextCursor = hasMore && last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString("base64url")
      : null;
    return { items, nextCursor, hasMore };
  }
  private async listAffiliateOfferVerificationInMemory(after: { createdAt: string; id: string } | undefined, limit: number) {
    const offers = (await this.offers.list())
      .filter((offer) => !after || offer.createdAt > after.createdAt || (offer.createdAt === after.createdAt && offer.id > after.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, limit);
    return Promise.all(offers.map(async (offer) => {
      const account = await this.accounts.findById(offer.affiliateAccountId);
      const affiliate = account?.affiliateId ? await this.affiliates.findById(account.affiliateId) : undefined;
      const product = await this.products.findById(offer.productId);
      const connection = account ? await this.connections.findById(account.marketplaceId) : undefined;
      return {
        ...offer,
        affiliateId: affiliate?.id,
        affiliateName: affiliate?.name,
        affiliateAccountName: account?.name,
        marketplaceSlug: connection?.slug,
        productExternalId: product?.externalProductId,
        productName: product?.name,
        productUrl: product?.productUrl
      };
    }));
  }
  async getConnection(slug: string): Promise<MarketplaceConnectionView> { return this.toView(await this.connectionFor(slug)); }
  async verifyProviderEvent(slug: string, rawBody: string, headers: ProviderEventSignatureHeaders) { if (!rawBody) throw new DomainError("INVALID_PROVIDER_EVENT", "Provider event payload is required.", 400); if (Buffer.byteLength(rawBody, "utf8") > 1_048_576) throw new DomainError("INVALID_PROVIDER_EVENT", "Provider event payload exceeds the 1 MB limit.", 413); if (!headers.signature?.trim()) throw new DomainError("INVALID_PROVIDER_EVENT_SIGNATURE", "Provider event signature is required.", 400); const connection = await this.connectionFor(slug); if (!connection.enabled || connection.status !== "active") throw new DomainError("MARKETPLACE_NOT_ACTIVE", "The marketplace connection is not enabled and active for event ingestion.", 409); const provider = this.getProvider(connection.providerSlug); if (!provider.verifyEventSignature) throw new DomainError("MARKETPLACE_WEBHOOK_UNSUPPORTED", "This marketplace provider does not support signed event ingestion.", 409); let result: { valid: boolean; version?: string }; try { result = await provider.verifyEventSignature({ rawBody, headers: { ...headers, signature: headers.signature.trim(), timestamp: headers.timestamp?.trim() || undefined }, credentialReference: connection.credentialReference, configuration: connection.configuration }); } catch (error) { throw new DomainError("MARKETPLACE_PROVIDER_ERROR", safeErrorMessage(error), 502); } if (!result.valid) throw new DomainError("INVALID_PROVIDER_EVENT_SIGNATURE", "Provider event signature verification failed.", 401); return result; }
  async getAffiliateAccount(slug: string): Promise<AffiliateAccount> { return this.accountFor(await this.connectionFor(slug)); }
  async getProviderForSync(slug: string): Promise<{ account: AffiliateAccount; provider: MarketplaceProvider }> { const connection = await this.connectionFor(slug); const account = await this.accountFor(connection); const provider = this.getProvider(connection.providerSlug); return { account, provider }; }
  async bindAffiliateAccount(slug: string, affiliateId: string): Promise<AffiliateAccount> {
    const normalizedAffiliateId = affiliateId.trim();
    if (!normalizedAffiliateId) throw new DomainError("INVALID_AFFILIATE_ACCOUNT_BINDING", "Affiliate ID is required.", 400);
    const account = await this.accountFor(await this.connectionFor(slug));
    const affiliate = await this.affiliates.findById(normalizedAffiliateId);
    if (!affiliate) throw new DomainError("AFFILIATE_NOT_FOUND", "The affiliate account can only be bound to an existing affiliate.", 404);
    return this.accounts.save({ ...account, affiliateId: affiliate.id, updatedAt: now() });
  }
  async createConnection(input: CreateMarketplaceConnectionRequest): Promise<MarketplaceConnectionView> { const slug = input.slug.trim(); if (!slug) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection slug is required.", 400); if (input.enabled) throw new DomainError("MARKETPLACE_CONFIRMATION_REQUIRED", "Marketplace connections must be created inactive and explicitly confirmed before activation.", 409); if (await this.connections.findBySlug(slug)) throw new DomainError("MARKETPLACE_CONNECTION_EXISTS", "A marketplace connection already uses this slug.", 409); const providerSlug = input.providerSlug.trim(); if (!providerSlug) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace provider slug is required.", 400); const name = input.name.trim(); if (!name) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection name is required.", 400); const provider = this.getProvider(providerSlug); this.validate(provider, input.configuration ?? {}, input.credentialReference); const timestamp = now(); const connection: MarketplaceConnection = { id: randomUUID(), name, slug, providerSlug: provider.slug, connectionMode: provider.connectionMode, status: "pending", enabled: false, credentialReference: input.credentialReference, configuration: input.configuration ?? {}, healthStatus: provider.testConnection ? "unverified" : "unsupported", healthError: undefined, healthMetadata: {}, createdAt: timestamp, updatedAt: timestamp }; try { return this.toView(await this.connections.save(connection)); } catch (error) { if (isUniqueViolation(error)) throw new DomainError("MARKETPLACE_CONNECTION_EXISTS", "A marketplace connection already uses this slug.", 409); throw error; } }
  async updateConnection(slug: string, input: UpdateMarketplaceConnectionRequest): Promise<MarketplaceConnectionView> { const normalizedSlug = slug.trim(); if (!normalizedSlug) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection slug is required.", 400); const connection = await this.connectionFor(normalizedSlug); const provider = this.getProvider(connection.providerSlug); const configuration = input.configuration ?? connection.configuration; const credentialReference = input.credentialReference ?? connection.credentialReference; const name = input.name === undefined ? connection.name : input.name.trim(); if (!name) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection name is required.", 400); this.validate(provider, configuration, credentialReference); return this.toView(await this.connections.save({ ...connection, name, configuration, credentialReference, healthStatus: provider.testConnection ? "unverified" : "unsupported", healthError: undefined, healthMetadata: {}, lastCheckedAt: undefined, lastSuccessfulCheckAt: undefined, updatedAt: now() })); }
  async setEnabled(slug: string, enabled: boolean, confirmation?: string): Promise<MarketplaceConnectionView> { if (enabled && confirmation !== MARKETPLACE_ENABLE_CONFIRMATION) throw new DomainError("MARKETPLACE_CONFIRMATION_REQUIRED", "Explicit user confirmation is required before activating a marketplace connection.", 409); const connection = await this.connectionFor(slug); if (enabled && connection.healthStatus === "unhealthy") throw new DomainError("MARKETPLACE_HEALTH_REQUIRED", "Marketplace connections with an unhealthy health check cannot be activated.", 409); const status: MarketplaceConnection["status"] = enabled ? (connection.healthStatus === "healthy" || connection.connectionMode === "mock" ? "active" : "pending") : "inactive"; if (enabled && status !== "active") throw new DomainError("MARKETPLACE_HEALTH_REQUIRED", "Marketplace connections must pass a health check before activation.", 409); return this.toView(await this.connections.save({ ...connection, enabled, status, updatedAt: now() })); }
  async testConnection(slug: string): Promise<MarketplaceConnectionView> { const connection = await this.connectionFor(slug); const provider = this.getProvider(connection.providerSlug); const checkedAt = now(); if (!provider.testConnection) throw new DomainError("MARKETPLACE_TEST_UNSUPPORTED", "This marketplace provider does not support connection testing.", 409); try { const result = await provider.testConnection({ credentialReference: connection.credentialReference, configuration: connection.configuration }); const status: MarketplaceConnection["status"] = connection.enabled ? "active" : "inactive"; if (connection.enabled && status !== "active") throw new DomainError("MARKETPLACE_HEALTH_REQUIRED", "A marketplace connection must remain active after a successful health check.", 409); return this.toView(await this.connections.save({ ...connection, status, healthStatus: "healthy", healthError: undefined, healthMetadata: safeHealthMetadata(result.metadata), lastCheckedAt: checkedAt, lastSuccessfulCheckAt: checkedAt, updatedAt: checkedAt })); } catch (error) { const message = safeErrorMessage(error); return this.toView(await this.connections.save({ ...connection, status: "error", healthStatus: "unhealthy", healthError: message, healthMetadata: {}, lastCheckedAt: checkedAt, updatedAt: checkedAt })); } }
  async discoverProducts(connectionSlug: string, limit?: number): Promise<Product[]> { const { connection, provider } = await this.providerFor(connectionSlug); const inputs = await this.requireCapability<(limit?: number) => Promise<MarketplaceProductInput[]>>(provider, "discoverProducts")(limit); return Promise.all(inputs.slice(0, limit === undefined ? undefined : Math.max(0, Math.floor(limit))).map((input) => this.persistProduct(connection, input))); }
  async searchProducts(connectionSlug: string, query: string): Promise<Product[]> { const normalizedQuery = query.trim(); if (!normalizedQuery) throw new DomainError("INVALID_MARKETPLACE_QUERY", "Marketplace product search requires a non-empty query.", 400); const { connection, provider } = await this.providerFor(connectionSlug); return Promise.all((await this.requireCapability<(query: string) => Promise<MarketplaceProductInput[]>>(provider, "searchProducts")(normalizedQuery)).map((input) => this.persistProduct(connection, input))); }
  async getProduct(connectionSlug: string, externalProductId: string): Promise<Product> { const normalizedProductId = externalProductId.trim(); if (!normalizedProductId) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace product lookup requires an external product id.", 400); const { connection, provider } = await this.providerFor(connectionSlug); const input = await this.requireCapability<(id: string) => Promise<MarketplaceProductInput | undefined>>(provider, "getProduct")(normalizedProductId); if (!input) throw new DomainError("PRODUCT_NOT_FOUND", "The marketplace product does not exist.", 404); return this.persistProduct(connection, input); }
  async getOffers(connectionSlug: string, externalProductId: string): Promise<AffiliateOffer[]> { const normalizedProductId = externalProductId.trim(); if (!normalizedProductId) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace offer lookup requires an external product id.", 400); const { connection, provider } = await this.providerFor(connectionSlug); const product = await this.getProduct(connectionSlug, normalizedProductId); const account = await this.accountFor(connection); return Promise.all((await this.requireCapability<(id: string) => Promise<import("@affiliateos/shared").MarketplaceOfferInput[]>>(provider, "getOffers")(normalizedProductId)).map(async (input) => { validateMarketplaceOfferInput(input); const externalOfferId = input.externalOfferId.trim(); const existing = await this.offers.findByAccountOffer(account.id, externalOfferId); const timestamp = now(); const conversionOffer = await this.ensureConversionOffer(account);
      const offer: AffiliateOffer = { id: existing?.id ?? randomUUID(), productId: product.id, conversionOfferId: conversionOffer.id, affiliateAccountId: account.id, externalOfferId, priceCents: input.priceCents, currency: input.currency?.trim().toUpperCase(), commissionRateBps: input.commissionRateBps, commissionAmountCents: input.commissionAmountCents, availability: input.availability, availabilityMetadata: input.metadata ?? {}, affiliateUrl: existing?.affiliateUrl, affiliateLinkExpiresAt: input.affiliateLinkExpiresAt, affiliateLinkStatus: existing?.affiliateLinkStatus ?? "not_generated", status: input.availability === "out_of_stock" ? "inactive" : "active", createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp }; try { return await this.offers.save(offer); } catch (error) { if (!existing && isUniqueViolation(error)) { const raced = await this.offers.findByAccountOffer(account.id, externalOfferId); if (raced) return this.offers.save({ ...raced, productId: product.id, conversionOfferId: conversionOffer.id, externalOfferId, priceCents: input.priceCents, currency: input.currency?.trim().toUpperCase(), commissionRateBps: input.commissionRateBps, commissionAmountCents: input.commissionAmountCents, availability: input.availability, availabilityMetadata: input.metadata ?? {}, affiliateLinkExpiresAt: input.affiliateLinkExpiresAt, status: input.availability === "out_of_stock" ? "inactive" : "active", updatedAt: timestamp }); } throw error; } })); }
  async importShopeeAffiliateFeed(input: ImportShopeeAffiliateFeedRequest): Promise<ImportShopeeAffiliateFeedResult> {
    if (this.importTransactionManager?.runMarketplaceImport) {
      return this.importTransactionManager.runMarketplaceImport(async (repositories) => {
        const transactionalService = new MarketplaceService(this.registry, repositories.marketplaceConnections, repositories.products, repositories.affiliateAccounts, repositories.affiliates, repositories.affiliateOffers, repositories.offers);
        return transactionalService.importShopeeAffiliateFeedInTransaction(input);
      });
    }
    return this.importShopeeAffiliateFeedInTransaction(input);
  }

  private async importShopeeAffiliateFeedInTransaction(input: ImportShopeeAffiliateFeedRequest): Promise<ImportShopeeAffiliateFeedResult> {
    // Validate the complete batch before the first write, including callers that bypass the HTTP CSV parser.
    for (const item of input.items) validateShopeeFeedItem(item);
    const affiliate = await this.affiliates.findById(input.affiliateId);
    if (!affiliate) throw new DomainError("AFFILIATE_NOT_FOUND", "The affiliate account can only be bound to an existing affiliate.", 404);
    const slug = "shopee-affiliate-feed";
    let connection = await this.connections.findBySlug(slug);
    if (!connection) {
      const timestamp = now();
      connection = await this.connections.save({ id: randomUUID(), name: "Shopee Affiliate Feed", slug, providerSlug: slug, connectionMode: "affiliate_feed", status: "active", enabled: true, configuration: { source: "Shopee Affiliate Product Feed", importOnly: true, sourceReference: input.sourceReference }, healthStatus: "healthy", healthMetadata: { adapter: "affiliate-feed", source: "Shopee Affiliate Product Feed" }, createdAt: timestamp, updatedAt: timestamp });
    } else if (connection.connectionMode !== "affiliate_feed") {
      throw new DomainError("MARKETPLACE_CONNECTION_CONFLICT", "The Shopee affiliate feed connection slug is already used by another connection type.", 409);
    }
    // A marketplace feed may serve multiple internal affiliate profiles. Resolve the
    // account by both marketplace and affiliate so imports never reassign the
    // original account or its historical offers/conversions.
    let account = (await this.accounts.list()).find((candidate) =>
      candidate.marketplaceId === connection.id && candidate.affiliateId === affiliate.id
    );
    if (!account) {
      const timestamp = now();
      account = await this.accounts.save({
        id: randomUUID(),
        marketplaceId: connection.id,
        affiliateId: affiliate.id,
        name: affiliate.name ? `Shopee Affiliate Feed - ${affiliate.name}` : "Shopee affiliate feed account",
        status: "active",
        configuration: {},
        createdAt: timestamp,
        updatedAt: timestamp
      });
    }
    const conversionOffer = await this.ensureConversionOffer(account);
    let importedProducts = 0;
    let importedOffers = 0;
    let skippedItems = 0;
    const affiliateOfferIds: string[] = [];
    const normalizedProductIds = input.items.map((item) => item.externalProductId.trim());
    const externalOfferIds = input.items.map((item) => item.externalOfferId?.trim() || `feed:${item.externalProductId}`);
    const hasDuplicateProductIds = new Set(normalizedProductIds).size !== normalizedProductIds.length;
    const hasDuplicateOfferIds = new Set(externalOfferIds).size !== externalOfferIds.length;
    if (this.products.upsertManyByMarketplaceProduct && this.offers.findByAccountOffers && this.offers.saveManyById && !hasDuplicateProductIds && !hasDuplicateOfferIds) {
      // A fresh CSV export may omit image columns even when a product already has
      // valid media. Preserve existing media unless the import supplies a replacement.
      const existingProducts = this.products.findManyByMarketplaceProducts
        ? await this.products.findManyByMarketplaceProducts(connection.id, normalizedProductIds)
        : await Promise.all(input.items.map((item) =>
            this.products.findByMarketplaceProduct(connection.id, item.externalProductId.trim())
          ));
      const existingProductsByExternalId = new Map(
        existingProducts.filter((product): product is Product => Boolean(product))
          .map((product) => [product.externalProductId, product])
      );
      const productEntities: Product[] = input.items.map((item) => {
        const existingProduct = existingProductsByExternalId.get(item.externalProductId.trim());
        const imageUrl = item.imageUrl ?? existingProduct?.imageUrl;
        const videoUrl = item.videoUrl ?? existingProduct?.videoUrl;
        const productInput: MarketplaceProductInput = { externalProductId: item.externalProductId, name: item.name, description: item.description ?? existingProduct?.description, category: item.category ?? existingProduct?.category, priceCents: item.priceCents, originalPriceCents: item.originalPriceCents ?? existingProduct?.originalPriceCents, currency: item.currency, ratingMilli: item.ratingMilli ?? existingProduct?.ratingMilli, reviewCount: item.reviewCount ?? existingProduct?.reviewCount, soldCount: item.soldCount ?? existingProduct?.soldCount, imageUrl, videoUrl, productUrl: item.productUrl, availability: item.availability, metadata: { ...(item.metadata ?? {}), source: "shopee-affiliate-feed" } };
        validateMarketplaceProductInput(productInput);
        const timestamp = now();
        return { id: existingProduct?.id ?? randomUUID(), marketplaceId: connection.id, externalProductId: item.externalProductId.trim(), name: item.name.trim(), description: productInput.description?.trim(), category: productInput.category?.trim(), priceCents: item.priceCents, originalPriceCents: productInput.originalPriceCents, currency: item.currency.trim().toUpperCase(), ratingMilli: productInput.ratingMilli, reviewCount: productInput.reviewCount ?? 0, soldCount: productInput.soldCount ?? 0, discoverySignals: normalizeDiscoverySignals(productInput.metadata, existingProduct?.discoverySignals, existingProduct), imageUrl, videoUrl, productUrl: item.productUrl, status: item.availability === "out_of_stock" ? "inactive" : "active", createdAt: existingProduct?.createdAt ?? timestamp, updatedAt: timestamp };
      });
      const productFields: (keyof Product)[] = ["name", "description", "category", "priceCents", "originalPriceCents", "currency", "ratingMilli", "reviewCount", "soldCount", "discoverySignals", "imageUrl", "videoUrl", "productUrl", "status"];
      const differs = (left: unknown, right: unknown) => JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
      const productsToSave = productEntities.filter((entity) => {
        const existing = existingProductsByExternalId.get(entity.externalProductId);
        return !existing || productFields.some((field) => differs(existing[field], entity[field]));
      });
      const savedProducts = productsToSave.length
        ? await this.products.upsertManyByMarketplaceProduct(productsToSave)
        : [];
      const productByExternalId = new Map(existingProductsByExternalId);
      for (const product of savedProducts) productByExternalId.set(product.externalProductId, product);
      const offerIdsToFind = [...externalOfferIds];
      input.items.forEach((item, index) => {
        if (externalOfferIds[index] === `feed:${item.externalProductId}`) offerIdsToFind.push(`csv:${item.externalProductId}`);
      });
      const existingOffers = await this.offers.findByAccountOffers(account.id, [...new Set(offerIdsToFind)]);
      const existingByExternalId = new Map(existingOffers.map((offer) => [offer.externalOfferId, offer]));
      const offersToSave: AffiliateOffer[] = input.items.map((item, index) => {
        const externalOfferId = externalOfferIds[index]!;
        const existing = existingByExternalId.get(externalOfferId) ?? (externalOfferId === `feed:${item.externalProductId}` ? existingByExternalId.get(`csv:${item.externalProductId}`) : undefined);
        const product = productByExternalId.get(item.externalProductId.trim());
        if (!product) throw new Error("Bulk Shopee import did not return every saved product.");
        const timestamp = now();
        return { id: existing?.id ?? randomUUID(), productId: product.id, conversionOfferId: conversionOffer.id, affiliateAccountId: account.id, externalOfferId, priceCents: item.priceCents, currency: item.currency.trim().toUpperCase(), commissionRateBps: item.commissionRateBps, commissionAmountCents: item.commissionAmountCents, availability: item.availability, availabilityMetadata: { ...(item.metadata ?? {}), source: "shopee-affiliate-feed" }, affiliateUrl: item.affiliateUrl, affiliateLinkStatus: "active", status: item.availability === "out_of_stock" ? "inactive" : "active", createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
      });
      const offerFields: (keyof AffiliateOffer)[] = ["productId", "conversionOfferId", "externalOfferId", "priceCents", "currency", "commissionRateBps", "commissionAmountCents", "availability", "availabilityMetadata", "affiliateUrl", "affiliateLinkExpiresAt", "affiliateLinkStatus", "status"];
      const offersToWrite = offersToSave.filter((entity) => {
        const existing = existingByExternalId.get(entity.externalOfferId ?? "") ??
          (entity.externalOfferId?.startsWith("feed:") ? existingByExternalId.get("csv:" + entity.externalOfferId.slice(5)) : undefined);
        return !existing || offerFields.some((field) => differs(existing[field], entity[field]));
      });
      const changed = productsToSave.length > 0 || offersToWrite.length > 0;
      const savedOffers = offersToWrite.length ? await this.offers.saveManyById(offersToWrite) : [];
      const savedByExternalId = new Map(existingByExternalId);
      for (const offer of savedOffers) savedByExternalId.set(offer.externalOfferId ?? "", offer);
      // A legacy csv: row can satisfy a feed: lookup without requiring a
      // duplicate write; expose it under the canonical key for result mapping.
      for (const entity of offersToSave) {
        const externalOfferId = entity.externalOfferId ?? "";
        if (savedByExternalId.has(externalOfferId)) continue;
        const legacyId = externalOfferId.startsWith("feed:") ? "csv:" + externalOfferId.slice(5) : "";
        const legacy = legacyId ? existingByExternalId.get(legacyId) : undefined;
        if (legacy) savedByExternalId.set(externalOfferId, legacy);
      }
      for (const externalOfferId of externalOfferIds) {
        const offer = savedByExternalId.get(externalOfferId);
        if (!offer) throw new Error("Bulk Shopee import did not return every saved affiliate offer.");
        affiliateOfferIds.push(offer.id);
      }
      importedProducts = productEntities.length;
      // Report matched feed rows, not only changed writes: a product-only change
      // must still pass the route's non-empty import guard and trigger the scheduler.
      importedOffers = externalOfferIds.length;
      return { connection: this.toView(connection), importedProducts, importedOffers, skippedItems, affiliateOfferIds, changed };
    }
    let changed = false;
    for (const item of input.items) {
      const existingProduct = await this.products.findByMarketplaceProduct(connection.id, item.externalProductId.trim());
      const productInput: MarketplaceProductInput = { externalProductId: item.externalProductId, name: item.name, description: item.description ?? existingProduct?.description, category: item.category ?? existingProduct?.category, priceCents: item.priceCents, originalPriceCents: item.originalPriceCents ?? existingProduct?.originalPriceCents, currency: item.currency, ratingMilli: item.ratingMilli ?? existingProduct?.ratingMilli, reviewCount: item.reviewCount ?? existingProduct?.reviewCount, soldCount: item.soldCount ?? existingProduct?.soldCount, imageUrl: item.imageUrl ?? existingProduct?.imageUrl, videoUrl: item.videoUrl ?? existingProduct?.videoUrl, productUrl: item.productUrl, availability: item.availability, metadata: { ...(item.metadata ?? {}), source: "shopee-affiliate-feed" } };
      const desiredProduct = {
        name: item.name.trim(), description: productInput.description?.trim(), category: productInput.category?.trim(),
        priceCents: item.priceCents, originalPriceCents: productInput.originalPriceCents,
        currency: item.currency.trim().toUpperCase(), ratingMilli: productInput.ratingMilli,
        reviewCount: productInput.reviewCount ?? 0, soldCount: productInput.soldCount ?? 0,
        discoverySignals: normalizeDiscoverySignals(productInput.metadata, existingProduct?.discoverySignals, existingProduct),
        imageUrl: productInput.imageUrl, videoUrl: productInput.videoUrl, productUrl: item.productUrl,
        status: item.availability === "out_of_stock" ? "inactive" : "active"
      };
      const productFields = Object.keys(desiredProduct) as Array<keyof typeof desiredProduct>;
      const differs = (left: unknown, right: unknown) => JSON.stringify(left ?? null) !== JSON.stringify(right ?? null);
      const productChanged = !existingProduct || productFields.some((field) => differs(existingProduct[field], desiredProduct[field]));
      const product = existingProduct && !productChanged ? existingProduct : await this.persistProduct(connection, productInput);
      changed ||= productChanged;
      importedProducts += 1;
      const externalOfferId = item.externalOfferId?.trim() || `feed:${item.externalProductId}`;
      let existing = await this.offers.findByAccountOffer(account.id, externalOfferId);
      // Reuse legacy CSV rows only when the canonical feed row is absent. If
      // both rows exist, keep the legacy row and all historical references intact.
      if (!existing && externalOfferId === `feed:${item.externalProductId}`) {
        existing = await this.offers.findByAccountOffer(account.id, `csv:${item.externalProductId}`);
      }
      const timestamp = now();
      const offer: AffiliateOffer = { id: existing?.id ?? randomUUID(), productId: product.id, conversionOfferId: conversionOffer.id, affiliateAccountId: account.id, externalOfferId, priceCents: item.priceCents, currency: item.currency.trim().toUpperCase(), commissionRateBps: item.commissionRateBps, commissionAmountCents: item.commissionAmountCents, availability: item.availability, availabilityMetadata: { ...(item.metadata ?? {}), source: "shopee-affiliate-feed" }, affiliateUrl: item.affiliateUrl, affiliateLinkStatus: "active", status: item.availability === "out_of_stock" ? "inactive" : "active", createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
      const offerFields: (keyof AffiliateOffer)[] = ["productId", "conversionOfferId", "externalOfferId", "priceCents", "currency", "commissionRateBps", "commissionAmountCents", "availability", "availabilityMetadata", "affiliateUrl", "affiliateLinkExpiresAt", "affiliateLinkStatus", "status"];
      const offerChanged = !existing || offerFields.some((field) => differs(existing[field], offer[field]));
      changed ||= offerChanged;
      if (offerChanged) await this.offers.save(offer);
      importedOffers += 1;
      affiliateOfferIds.push(offer.id);
    }
    return { connection: this.toView(connection), importedProducts, importedOffers, skippedItems, affiliateOfferIds, changed };
  }

  async generateAffiliateLink(connectionSlug: string, externalProductId: string, externalOfferId: string): Promise<AffiliateOffer> { const normalizedOfferId = externalOfferId.trim(); if (!normalizedOfferId) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Affiliate link generation requires an external offer id.", 400); const { provider } = await this.providerFor(connectionSlug); const offers = await this.getOffers(connectionSlug, externalProductId); const offer = offers.find((item) => item.externalOfferId === normalizedOfferId);
    if (!offer) throw new DomainError("MARKETPLACE_OFFER_NOT_FOUND", "The marketplace offer does not exist for this product.", 404);
    if (offer.status !== "active" || offer.availability === "out_of_stock") throw new DomainError("MARKETPLACE_OFFER_NOT_ACTIVE", "Affiliate links can only be generated for active, available offers.", 409);
    const link = await this.requireCapability<(id: string) => Promise<{ url: string; expiresAt?: string }>>(provider, "generateAffiliateLink")(normalizedOfferId); validateAffiliateUrl(link.url); const expiresAt = link.expiresAt?.trim(); const expiry = expiresAt ? Date.parse(expiresAt) : undefined; const invalidExpiry = expiresAt !== undefined && !Number.isFinite(expiry); const expired = invalidExpiry || (expiry !== undefined && expiry <= Date.now()); return this.offers.save({ ...offer, affiliateUrl: link.url, affiliateLinkExpiresAt: invalidExpiry ? undefined : expiresAt, affiliateLinkStatus: expired ? "expired" : "active", updatedAt: now() }); }
  private async providerFor(connectionSlug: string) { const normalizedSlug = connectionSlug.trim(); if (!normalizedSlug) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection slug is required.", 400); const connection = await this.connections.findBySlug(normalizedSlug); if (!connection) throw new DomainError("MARKETPLACE_NOT_CONFIGURED", "The marketplace connection is not configured.", 404); if (!connection.enabled || connection.status !== "active") throw new DomainError("MARKETPLACE_NOT_ACTIVE", "The marketplace connection is not enabled and verified.", 409); try { return { connection, provider: this.registry.get(connection.providerSlug) }; } catch { throw new DomainError("MARKETPLACE_PROVIDER_UNAVAILABLE", "The configured marketplace provider is unavailable.", 503); } }
  private async connectionFor(slug: string): Promise<MarketplaceConnection> { const normalizedSlug = slug.trim(); if (!normalizedSlug) throw new DomainError("INVALID_MARKETPLACE_CONNECTION", "Marketplace connection slug is required.", 400); const connection = await this.connections.findBySlug(normalizedSlug); if (!connection) throw new DomainError("MARKETPLACE_NOT_CONFIGURED", "The marketplace connection is not configured.", 404); return connection; }
  private getProvider(slug: string) { try { return this.registry.get(slug); } catch { throw new DomainError("MARKETPLACE_PROVIDER_UNAVAILABLE", "The requested marketplace provider is unavailable.", 404); } }
  private validate(provider: import("./foundations.js").MarketplaceProvider, configuration: Record<string, unknown>, credentialReference?: string): void { assertSafeConfiguration(configuration); if (credentialReference && !isOpaqueReference(credentialReference)) throw new DomainError("INVALID_CREDENTIAL_REFERENCE", "Credential references must be opaque secret-manager references.", 400); provider.validateConfiguration(configuration, credentialReference); }
  private requireCapability<T extends (...args: any[]) => any>(provider: import("./foundations.js").MarketplaceProvider, capability: keyof Pick<import("./foundations.js").MarketplaceProvider, "discoverProducts" | "searchProducts" | "getProduct" | "getOffers" | "generateAffiliateLink">): T { const method = provider[capability]; if (!method) throw new DomainError("MARKETPLACE_CAPABILITY_UNSUPPORTED", `This marketplace provider does not support ${capability}.`, 409); return method.bind(provider) as T; }
  private toView(connection: MarketplaceConnection): MarketplaceConnectionView { const { credentialReference: _secret, ...view } = connection; return { ...view, hasCredentialReference: Boolean(_secret) }; }
  private async persistProduct(connection: MarketplaceConnection, input: MarketplaceProductInput): Promise<Product> {
    validateMarketplaceProductInput(input);
    const externalProductId = input.externalProductId.trim();
    const existing = await this.products.findByMarketplaceProduct(connection.id, externalProductId);
    const timestamp = now();
    const product: Product = { id: existing?.id ?? randomUUID(), marketplaceId: connection.id, externalProductId, name: input.name.trim(), description: input.description?.trim(), category: input.category?.trim() ?? existing?.category, priceCents: input.priceCents, originalPriceCents: input.originalPriceCents, currency: input.currency.toUpperCase(), ratingMilli: input.ratingMilli, reviewCount: input.reviewCount ?? 0, soldCount: input.soldCount ?? 0, discoverySignals: normalizeDiscoverySignals(input.metadata, existing?.discoverySignals, existing), imageUrl: input.imageUrl ?? existing?.imageUrl, videoUrl: input.videoUrl ?? existing?.videoUrl, productUrl: input.productUrl, status: input.availability === "out_of_stock" ? "inactive" : "active", createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp }; try { return await this.products.save(product); } catch (error) { if (!existing && isUniqueViolation(error)) { const raced = await this.products.findByMarketplaceProduct(connection.id, externalProductId); if (raced) return this.products.save({ ...raced, name: input.name.trim(), description: input.description?.trim(), category: input.category?.trim() ?? raced.category, priceCents: input.priceCents, originalPriceCents: input.originalPriceCents, currency: input.currency.trim().toUpperCase(), ratingMilli: input.ratingMilli, reviewCount: input.reviewCount ?? 0, soldCount: input.soldCount ?? 0, discoverySignals: normalizeDiscoverySignals(input.metadata, raced.discoverySignals, raced), imageUrl: input.imageUrl ?? raced.imageUrl, videoUrl: input.videoUrl ?? raced.videoUrl, productUrl: input.productUrl, status: input.availability === "out_of_stock" ? "inactive" : "active", updatedAt: timestamp }); } throw error; } }
  private async ensureConversionOffer(account: AffiliateAccount): Promise<Offer> { const existing = (await this.conversionOffers.list()).find((offer) => offer.name === `Marketplace:${account.id}`); if (existing) return existing; const offer: Offer = { id: randomUUID(), name: `Marketplace:${account.id}`, status: "active", commissionRateBps: 0, createdAt: now() }; try { return await this.conversionOffers.save(offer); } catch (error) { if (isUniqueViolation(error)) { const raced = (await this.conversionOffers.list()).find((item) => item.name === offer.name); if (raced) return raced; } throw error; } }
  private async accountFor(connection: MarketplaceConnection): Promise<AffiliateAccount> { const existing = await this.accounts.findByMarketplace(connection.id); if (existing) return existing; const timestamp = now(); const account: AffiliateAccount = { id: randomUUID(), marketplaceId: connection.id, name: `${connection.name} affiliate account`, status: "active", credentialReference: connection.credentialReference, configuration: {}, createdAt: timestamp, updatedAt: timestamp }; try { return await this.accounts.save(account); } catch (error) { if (isUniqueViolation(error)) { const raced = await this.accounts.findByMarketplace(connection.id); if (raced) return raced; } throw error; } }
}
const secretKey = /(secret|token|password|api[_-]?key|client[_-]?secret|authorization)/i;
function assertSafeConfiguration(value: unknown): void { if (Array.isArray(value)) { for (const item of value) assertSafeConfiguration(item); return; } if (!value || typeof value !== "object") return; for (const [key, item] of Object.entries(value)) { if (secretKey.test(key)) throw new DomainError("UNSAFE_PROVIDER_CONFIGURATION", "Provider configuration must not include credentials or secrets.", 400); assertSafeConfiguration(item); } }
function isOpaqueReference(value: string): boolean { return /^(?:[a-z][a-z0-9+.-]*:\/\/|[A-Z][A-Z0-9_]*:)[A-Za-z0-9._\-/]+$/i.test(value) && !/[\s]/.test(value); }
function safeErrorMessage(error: unknown): string { const message = error instanceof Error ? error.message : "Connection test failed."; return message.replace(/(token|secret|password|api[_-]?key|authorization)\s*[=:]\s*[^\s,;]+/gi, "$1=[REDACTED]").replace(/(?:bearer|basic)\s+[A-Za-z0-9+/=._-]{12,}/gi, "[REDACTED]").slice(0, 500); }
function safeHealthMetadata(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) return {}; const output: Record<string, unknown> = {}; for (const [key, item] of Object.entries(value)) { if (secretKey.test(key)) { output[key] = "[REDACTED]"; continue; } if (typeof item === "string" && /(?:bearer|basic)\s+[A-Za-z0-9+/=._-]{12,}/i.test(item)) { output[key] = "[REDACTED]"; continue; } if (item && typeof item === "object") output[key] = Array.isArray(item) ? item.map((nested) => (nested && typeof nested === "object" ? safeHealthMetadata(nested) : nested)) : safeHealthMetadata(item); else output[key] = item; } return output; }

function validateAffiliateUrl(value: string): void {
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password) throw new Error("unsupported or unsafe URL");
  } catch {
    throw new DomainError("INVALID_AFFILIATE_URL", "Generated affiliate links must use an HTTP or HTTPS URL.", 400);
  }
}


function normalizeDiscoverySignals(metadata: Record<string, unknown> | undefined, existing?: ProductDiscoverySignals, existingProduct?: Pick<Product, "soldCount" | "reviewCount" | "ratingMilli">): ProductDiscoverySignals | undefined {
  const source = metadata ?? {};
  const rawIdentity = source.productIdentity && typeof source.productIdentity === "object" && !Array.isArray(source.productIdentity)
    ? source.productIdentity as Record<string, unknown>
    : source;
  const identityValue = (key: "brand" | "model" | "sku" | "variant"): string | undefined => {
    const value = rawIdentity[key];
    return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120
      ? value.trim()
      : undefined;
  };
  const productIdentity = {
    ...(identityValue("brand") ?? existing?.productIdentity?.brand ? { brand: identityValue("brand") ?? existing?.productIdentity?.brand } : {}),
    ...(identityValue("model") ?? existing?.productIdentity?.model ? { model: identityValue("model") ?? existing?.productIdentity?.model } : {}),
    ...(identityValue("sku") ?? existing?.productIdentity?.sku ? { sku: identityValue("sku") ?? existing?.productIdentity?.sku } : {}),
    ...(identityValue("variant") ?? existing?.productIdentity?.variant ? { variant: identityValue("variant") ?? existing?.productIdentity?.variant } : {})
  };
  const audienceReachScore = numberInRange(source.audienceReachScore, 0, 100) ?? existing?.audienceReachScore;
  const viewCount = nonNegativeInteger(source.viewCount) ?? existing?.viewCount;
  const impressionCount = nonNegativeInteger(source.impressionCount) ?? existing?.impressionCount;
  const engagementCount = nonNegativeInteger(source.engagementCount) ?? existing?.engagementCount;
  const capturedAt = typeof source.capturedAt === "string" && Number.isFinite(Date.parse(source.capturedAt)) ? source.capturedAt : existing?.capturedAt;
  const rawQuality = source.dataQuality && typeof source.dataQuality === "object" ? source.dataQuality as Record<string, unknown> : {};
  const salesQuality = (rawQuality.soldCount === "missing" || source.salesQuality === "missing") ? (existing?.dataQuality?.soldCount ?? (existingProduct?.soldCount ? undefined : "missing")) : rawQuality.soldCount ?? source.salesQuality ?? existing?.dataQuality?.soldCount;
  const reviewQuality = rawQuality.reviewCount === "missing" ? (existing?.dataQuality?.reviewCount ?? (existingProduct?.reviewCount ? undefined : "missing")) : rawQuality.reviewCount ?? existing?.dataQuality?.reviewCount;
  const ratingQuality = rawQuality.ratingMilli === "missing" ? (existing?.dataQuality?.ratingMilli ?? (existingProduct?.ratingMilli ? undefined : "missing")) : rawQuality.ratingMilli ?? existing?.dataQuality?.ratingMilli;
  const validQuality = (value: unknown): value is "exact" | "lower_bound" | "missing" => value === "exact" || value === "lower_bound" || value === "missing";
  const dataQuality = {
    ...(validQuality(salesQuality) ? { soldCount: salesQuality } : {}),
    ...(validQuality(reviewQuality) ? { reviewCount: reviewQuality } : {}),
    ...(validQuality(ratingQuality) ? { ratingMilli: ratingQuality } : {}),
    ...(typeof rawQuality.source === "string" ? { source: rawQuality.source } : typeof source.source === "string" ? { source: source.source } : existing?.dataQuality?.source ? { source: existing.dataQuality.source } : {}),
    ...(typeof rawQuality.capturedAt === "string" ? { capturedAt: rawQuality.capturedAt } : existing?.dataQuality?.capturedAt ? { capturedAt: existing.dataQuality.capturedAt } : {})
  };
  const hasProductIdentity = Object.keys(productIdentity).length > 0;
  const rawMediaImport = source.mediaImport && typeof source.mediaImport === "object" && !Array.isArray(source.mediaImport) ? source.mediaImport as Record<string, unknown> : undefined;
  const parseMediaSource = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const candidate = value as Record<string, unknown>;
    if (candidate.source !== "shopee-affiliate-csv" || typeof candidate.importedAt !== "string" || !Number.isFinite(Date.parse(candidate.importedAt))) return undefined;
    return {
      source: "shopee-affiliate-csv" as const,
      importedAt: candidate.importedAt,
      ...(typeof candidate.sourceReference === "string" && candidate.sourceReference.trim().length > 0 && candidate.sourceReference.length <= 240 ? { sourceReference: candidate.sourceReference.trim() } : {})
    };
  };
  const mediaImport = {
    ...(parseMediaSource(rawMediaImport?.image) ?? existing?.mediaImport?.image ? { image: parseMediaSource(rawMediaImport?.image) ?? existing?.mediaImport?.image } : {}),
    ...(parseMediaSource(rawMediaImport?.video) ?? existing?.mediaImport?.video ? { video: parseMediaSource(rawMediaImport?.video) ?? existing?.mediaImport?.video } : {})
  };
  if (audienceReachScore === undefined && viewCount === undefined && impressionCount === undefined && engagementCount === undefined && capturedAt === undefined && Object.keys(dataQuality).length === 0 && !hasProductIdentity && Object.keys(mediaImport).length === 0) return undefined;
  return { audienceReachScore, viewCount, impressionCount, engagementCount, capturedAt, ...(Object.keys(dataQuality).length ? { dataQuality } : {}), ...(hasProductIdentity ? { productIdentity } : {}), ...(Object.keys(mediaImport).length ? { mediaImport } : {}) };
}
function numberInRange(value: unknown, min: number, max: number): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined; }
function nonNegativeInteger(value: unknown): number | undefined { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }

function validateShopeeFeedItem(item: ImportShopeeAffiliateFeedRequest["items"][number]): void {
  if (item.originalPriceCents !== undefined && item.originalPriceCents < item.priceCents) throw new DomainError("INVALID_SHOPEE_FEED_ITEM", "Original price cannot be below current price.", 400);
  if (item.commissionRateBps === undefined && item.commissionAmountCents === undefined) throw new DomainError("INVALID_SHOPEE_FEED_ITEM", "Shopee feed items require verified commission data.", 400);
  if (item.commissionAmountCents !== undefined && item.commissionAmountCents > item.priceCents) throw new DomainError("INVALID_SHOPEE_FEED_ITEM", "Commission amount cannot exceed price.", 400);
  for (const [value, label] of [[item.productUrl, "product"], [item.affiliateUrl, "affiliate"]] as const) validateMarketplaceUrl(value, label);
  const affiliateHost = new URL(item.affiliateUrl).hostname.toLowerCase();
  const allowed = ["shopee.co.id", "s.shopee.co.id", "shopee.ee", "shope.ee"];
  if (!allowed.includes(affiliateHost) && !affiliateHost.endsWith(".shopee.co.id")) throw new DomainError("INVALID_SHOPEE_AFFILIATE_URL", "Affiliate URL must use a Shopee domain.", 400);
}
function validateMarketplaceProductInput(input: MarketplaceProductInput): void {
  if (!input.externalProductId.trim() || !input.name.trim()) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace products require an external product id and name.", 400);
  if (!Number.isInteger(input.priceCents) || input.priceCents < 0) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace product price must be a non-negative integer.", 400);
  if (input.originalPriceCents !== undefined && (!Number.isInteger(input.originalPriceCents) || input.originalPriceCents < 0)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace original price must be a non-negative integer.", 400);
  if (!/^[A-Za-z]{3}$/.test(input.currency.trim())) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace product currency must be a three-letter code.", 400);
  if (!Number.isFinite(input.reviewCount ?? 0) || (input.reviewCount ?? 0) < 0 || !Number.isInteger(input.reviewCount ?? 0)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace review count must be a non-negative integer.", 400);
  if (!Number.isFinite(input.soldCount ?? 0) || (input.soldCount ?? 0) < 0 || !Number.isInteger(input.soldCount ?? 0)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace sold count must be a non-negative integer.", 400);
  if (input.ratingMilli !== undefined && (!Number.isInteger(input.ratingMilli) || input.ratingMilli < 0 || input.ratingMilli > 5000)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace rating must be between 0 and 5000 milli-points.", 400);
  if (!["in_stock", "out_of_stock", "limited", "unknown"].includes(input.availability)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace product availability is invalid.", 400);
  if (input.originalPriceCents !== undefined && input.originalPriceCents < input.priceCents) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace original price cannot be below the current price.", 400);
  if (input.priceCents === 0 && input.originalPriceCents !== undefined && input.originalPriceCents > 0) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "A free marketplace product cannot have a positive original price.", 400);
  if (input.affiliateLinkExpiresAt !== undefined) {
    const expiry = Date.parse(input.affiliateLinkExpiresAt);
    if (!Number.isFinite(expiry)) throw new DomainError("INVALID_MARKETPLACE_PRODUCT", "Marketplace affiliate link expiry must be a valid timestamp.", 400);
  }
  validateMarketplaceUrl(input.productUrl, "product");
  if (input.imageUrl) validateMarketplaceUrl(input.imageUrl, "image");
  if (input.videoUrl) validateMarketplaceUrl(input.videoUrl, "video");
}
function validateMarketplaceUrl(value: string, label: string): void {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported protocol");
  } catch {
    throw new DomainError("INVALID_MARKETPLACE_PRODUCT", `Marketplace ${label} URL must use HTTP or HTTPS.`, 400);
  }
}
function validateMarketplaceOfferInput(input: MarketplaceOfferInput): void {
  if (!input.externalOfferId.trim()) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace offers require an external offer id.", 400);
  for (const [label, value] of [["price", input.priceCents], ["commission amount", input.commissionAmountCents]] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) throw new DomainError("INVALID_MARKETPLACE_OFFER", `Marketplace ${label} must be a non-negative integer.`, 400);
  }
  if (input.commissionRateBps !== undefined && (!Number.isInteger(input.commissionRateBps) || input.commissionRateBps < 0 || input.commissionRateBps > 10000)) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace commission rate must be between 0 and 10000 basis points.", 400);
  if (input.commissionAmountCents !== undefined && input.priceCents !== undefined && input.commissionAmountCents > input.priceCents) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace commission amount cannot exceed offer price.", 400);
  if (input.currency !== undefined && !/^[A-Za-z]{3}$/.test(input.currency.trim())) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace offer currency must be a three-letter code.", 400);
  if (!["in_stock", "out_of_stock", "limited", "unknown"].includes(input.availability)) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace offer availability is invalid.", 400);
  if (input.affiliateLinkExpiresAt !== undefined && !Number.isFinite(Date.parse(input.affiliateLinkExpiresAt))) throw new DomainError("INVALID_MARKETPLACE_OFFER", "Marketplace affiliate link expiry must be a valid timestamp.", 400);
}
