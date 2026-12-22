import type { AffiliateOffer, Product } from "@affiliateos/shared";
import type { MarketplaceService } from "./marketplace.js";
import type { AutonomousCandidateProvider, AutonomousExecutionCandidate } from "./autonomous-cycle.js";

export type AutonomousMarketplaceCandidateProviderOptions = {
  maxProductsPerConnection?: number;
  /** Hard cap across all active connections in one autonomous cycle. */
  maxProductsPerCycle?: number;
};

export class AutonomousMarketplaceCandidateProvider implements AutonomousCandidateProvider {
  private readonly maxProductsPerConnection: number;
  private readonly maxProductsPerCycle: number;

  constructor(
    private readonly marketplace: MarketplaceService,
    options: AutonomousMarketplaceCandidateProviderOptions = {}
  ) {
    this.maxProductsPerConnection = Math.max(1, options.maxProductsPerConnection ?? 100);
    this.maxProductsPerCycle = Math.max(1, options.maxProductsPerCycle ?? 100);
  }

  async getCandidateByProductId(productId: string): Promise<AutonomousExecutionCandidate | undefined> {
    const product = await this.marketplace.findProductById(productId);
    if (!product || product.status !== "active") return undefined;
    const connection = (await this.marketplace.listConnections()).find((item) =>
      item.id === product.marketplaceId && item.enabled && item.status === "active" &&
      item.connectionMode === "affiliate_feed" && item.providerSlug === "shopee-affiliate-feed"
    );
    if (!connection) return undefined;
    const account = await this.marketplace.getAffiliateAccount(connection.slug);
    if (!account.affiliateId || account.status !== "active") return undefined;
    const offers = await this.marketplace.listActiveAffiliateOffersForProducts(account.id, [product.id]);
    return { product, offers: this.filterExecutableOffers(product.id, offers.filter((offer) => offer.affiliateAccountId === account.id)) };
  }

  async listCandidates(options: { resolveAffiliateLinks?: boolean } = {}): Promise<AutonomousExecutionCandidate[]> {
    const resolveAffiliateLinks = options.resolveAffiliateLinks ?? true;
    const connections = await this.marketplace.listConnections();
    const activeConnections = connections.filter((connection) => connection.enabled && connection.status === "active");
    const candidates: AutonomousExecutionCandidate[] = [];
    const seenProductIds = new Set<string>();

    for (const connection of activeConnections) {
      const remaining = this.maxProductsPerCycle - seenProductIds.size;
      if (remaining <= 0) break;
      const connectionLimit = Math.min(this.maxProductsPerConnection, remaining);
      try {
        const affiliateAccount = await this.marketplace.getAffiliateAccount(connection.slug);
        if (!affiliateAccount.affiliateId || affiliateAccount.status !== "active") continue;
        const products = connection.connectionMode === "affiliate_feed"
        ? await this.marketplace.listActiveProductsByMarketplace(connection.id, connectionLimit)
        : (await this.marketplace.discoverProducts(connection.slug, connectionLimit))
          .filter((product) => product.status === "active")
          .slice(0, connectionLimit);
      // Affiliate-feed offers are already persisted locally. Load the catalog once
      // per connection instead of re-reading every offer for every product.
      const affiliateFeedOffers = connection.connectionMode === "affiliate_feed" && products.length > 0
        ? await this.marketplace.listActiveAffiliateOffersForProducts(affiliateAccount.id, products.map((product) => product.id)).catch(() => [])
        : undefined;
      for (const product of products) {
        if (seenProductIds.has(product.id)) continue;
        if (seenProductIds.size >= this.maxProductsPerCycle) break;
        seenProductIds.add(product.id);
        try {
          const offers = connection.connectionMode === "affiliate_feed"
            ? (affiliateFeedOffers ?? [])
              .filter((offer) => offer.productId === product.id && offer.affiliateAccountId === affiliateAccount.id)
            : await this.marketplace.getOffers(connection.slug, product.externalProductId);
          const executableOffers = resolveAffiliateLinks
            ? await this.ensureAffiliateLinks(product.id, connection.slug, product.externalProductId, offers)
            : this.filterExecutableOffers(product.id, offers);
          candidates.push({ product, offers: executableOffers });
        } catch {
          candidates.push({ product, offers: [] });
        }
      }
      } catch {
        continue;
      }
    }

    return deduplicateCandidates(candidates);
  }

  private filterExecutableOffers(productId: string, offers: AffiliateOffer[]): AffiliateOffer[] {
    return offers.filter((offer) => offer.productId === productId && offer.status === "active" && offer.affiliateLinkStatus === "active" && Boolean(offer.affiliateUrl) && (!offer.affiliateLinkExpiresAt || new Date(offer.affiliateLinkExpiresAt).getTime() > Date.now()));
  }

  private async ensureAffiliateLinks(productId: string, connectionSlug: string, externalProductId: string, offers: AffiliateOffer[]): Promise<AffiliateOffer[]> {
    if (typeof this.marketplace.generateAffiliateLink !== "function") return this.filterExecutableOffers(productId, offers);

    const executable: AffiliateOffer[] = [];
    const now = Date.now();
    for (const offer of offers) {
      if (offer.productId !== productId || offer.status !== "active") continue;
      const linkUsable = offer.affiliateLinkStatus === "active" && Boolean(offer.affiliateUrl) && (!offer.affiliateLinkExpiresAt || new Date(offer.affiliateLinkExpiresAt).getTime() > now);
      if (linkUsable) {
        executable.push(offer);
        continue;
      }
      if (!offer.externalOfferId) continue;
      try {
        const linked = await this.marketplace.generateAffiliateLink(connectionSlug, externalProductId, offer.externalOfferId);
        const linkedExpiry = linked.affiliateLinkExpiresAt ? new Date(linked.affiliateLinkExpiresAt).getTime() : undefined;
        const linkedUsable = linked.productId === productId &&
          linked.status === "active" &&
          linked.affiliateLinkStatus === "active" &&
          Boolean(linked.affiliateUrl) &&
          (linkedExpiry === undefined || (Number.isFinite(linkedExpiry) && linkedExpiry > Date.now()));
        if (linkedUsable) executable.push(linked);
      } catch {
        // A provider may reject link generation for an individual offer; keep the cycle running and exclude that offer from execution.
      }
    }
    return executable;
  }
}

function deduplicateCandidates(candidates: AutonomousExecutionCandidate[]): AutonomousExecutionCandidate[] {
  const byProduct = new Map<string, AutonomousExecutionCandidate>();
  for (const candidate of candidates) {
    const existing = byProduct.get(candidate.product.id);
    if (!existing) {
      byProduct.set(candidate.product.id, candidate);
      continue;
    }
    byProduct.set(candidate.product.id, {
      product: mergeProduct(existing.product, candidate.product),
      offers: mergeOffers(existing.offers, candidate.offers)
    });
  }
  return [...byProduct.values()];
}

function mergeProduct(left: Product, right: Product): Product {
  return new Date(right.updatedAt).getTime() >= new Date(left.updatedAt).getTime() ? right : left;
}

function mergeOffers(left: AffiliateOffer[], right: AffiliateOffer[]): AffiliateOffer[] {
  const byId = new Map<string, AffiliateOffer>();
  for (const offer of [...left, ...right]) byId.set(offer.id, offer);
  return [...byId.values()];
}
