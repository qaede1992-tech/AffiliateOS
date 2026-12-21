import type { EntityId } from "@affiliateos/shared";
import type { Affiliate, AffiliateAccount, AffiliateOffer, Campaign, CampaignOffer, Click, Commission, Content, ContentProduct, Conversion, MarketplaceConnection, Offer, Product, TrackingLink, SocialAccount } from "@affiliateos/shared";
import type { MediaAsset, MediaAssetRepository } from "./media-asset.js";
import type { PublicationJob } from "./publication-job.js";
import type { PublicationOperation, PublicationOperationRepository } from "./publication-operation.js";
import type { PublicationDispatchReservationRepository } from "./publication-dispatch-reservation.js";
import type { AutonomousRun, AutonomousRunRepository, AutonomousRunStatus } from "./autonomous-run.js";
import type { ShopeeAffiliateLinkIntake, ShopeeAffiliateLinkIntakeRepository } from "./shopee-affiliate-link-intake.js";
import type { ProductMediaAssetRepository } from "./product-media-ingestion.js";
import type { ProductMediaCandidateRepository } from "./product-media-candidate.js";
import type { ProductMediaDiscoveryAttemptRepository } from "./product-media-discovery-attempt.js";
import type { ProductMediaProviderCooldownRepository } from "./product-media-provider-cooldown.js";

export interface ContentRepository extends Repository<Content> { listPage?(input: { afterId?: string; limit: number; campaignId?: string }): Promise<Content[]>; }
export interface ContentProductRepository { listByContent(contentId: EntityId): Promise<ContentProduct[]>; replaceForContent(contentId: EntityId, items: ContentProduct[]): Promise<ContentProduct[]>; }
export class InMemoryShopeeAffiliateLinkIntakeRepository implements ShopeeAffiliateLinkIntakeRepository {
  private readonly rows = new Map<string, ShopeeAffiliateLinkIntake>();
  async findByUrlHash(hash: string) { return [...this.rows.values()].find((row) => row.normalizedUrlHash === hash); }
  async findByProductIdentity(shopId: string, itemId: string) { return [...this.rows.values()].find((row) => row.shopId === shopId && row.itemId === itemId); }
  async findManyByProductIdentities(identities: Array<{ shopId: string; itemId: string }>) { const keys = new Set(identities.map(({ shopId, itemId }) => `${shopId}:${itemId}`)); return [...this.rows.values()].filter((row) => row.shopId && row.itemId && keys.has(`${row.shopId}:${row.itemId}`)); }
  async findById(id: string) { return this.rows.get(id); }
  async saveIfAbsent(intake: ShopeeAffiliateLinkIntake) {
    const existingByUrl = [...this.rows.values()].find((row) => row.normalizedUrlHash === intake.normalizedUrlHash);
    if (existingByUrl) return existingByUrl;
    if (intake.shopId && intake.itemId) {
      const existingByProduct = [...this.rows.values()].find((row) => row.shopId === intake.shopId && row.itemId === intake.itemId);
      if (existingByProduct) return existingByProduct;
    }
    this.rows.set(intake.id, intake);
    return intake;
  }
  async update(intake: ShopeeAffiliateLinkIntake) { this.rows.set(intake.id, intake); return intake; }
  async listStaleResolving(cutoff: string, limit: number) {
    return [...this.rows.values()]
      .filter((row) => row.status === "resolving" && row.updatedAt < cutoff)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(0, limit);
  }
  async nextStaleResolvingAt() {
    const timestamps = [...this.rows.values()]
      .filter((row) => row.status === "resolving")
      .map((row) => Date.parse(row.updatedAt))
      .filter(Number.isFinite);
    return timestamps.length > 0
      ? new Date(Math.min(...timestamps) + 5 * 60_000).toISOString()
      : undefined;
  }
  async updateIfResolving(id: string, expectedUpdatedAt: string, intake: ShopeeAffiliateLinkIntake) {
    const current = this.rows.get(id);
    if (!current || current.status !== "resolving" || current.updatedAt !== expectedUpdatedAt) return undefined;
    this.rows.set(id, intake);
    return intake;
  }
  async claimStaleResolving(id: string, expectedUpdatedAt: string, claimedAt: string) {
    const current = this.rows.get(id);
    if (!current || current.status !== "resolving" || current.updatedAt !== expectedUpdatedAt) return false;
    this.rows.set(id, { ...current, updatedAt: claimedAt });
    return true;
  }
}
export interface Repository<T extends { id: EntityId }> { list(): Promise<T[]>; findById(id: EntityId): Promise<T | undefined>; save(entity: T): Promise<T>; }
export class InMemoryRepository<T extends { id: EntityId }> {
  private readonly entities = new Map<EntityId, T>();
  async list(): Promise<T[]> { return [...this.entities.values()]; }
  async findById(id: EntityId): Promise<T | undefined> { return this.entities.get(id); }
  async save(entity: T): Promise<T> { this.entities.set(entity.id, entity); return entity; }
  async listPage(input: { afterId?: string; limit: number; campaignId?: string }): Promise<T[]> { return [...this.entities.values()].filter((item) => (!input.afterId || item.id > input.afterId) && (!input.campaignId || (item as { campaignId?: string }).campaignId === input.campaignId)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, input.limit); }
}
export class InMemoryContentProductRepository implements ContentProductRepository {
  private readonly entities = new Map<string, ContentProduct>();
  async listByContent(contentId: string) { return [...this.entities.values()].filter((item) => item.contentId === contentId).sort((a, b) => a.position - b.position); }
  async replaceForContent(contentId: string, items: ContentProduct[]) { for (const key of [...this.entities.keys()]) if (this.entities.get(key)?.contentId === contentId) this.entities.delete(key); for (const item of items) this.entities.set(`${contentId}:${item.productId}`, item); return items; }
}
export class InMemoryCommissionRepository extends InMemoryRepository<Commission> implements CommissionRepository { async findByConversionId(conversionId: EntityId) { return (await this.list()).find((commission) => commission.conversionId === conversionId); } }
export class InMemoryMarketplaceConnectionRepository extends InMemoryRepository<import("@affiliateos/shared").MarketplaceConnection> implements MarketplaceConnectionRepository { async findBySlug(slug: string) { return (await this.list()).find((connection) => connection.slug === slug); } }
export class InMemoryProductCatalogRepository extends InMemoryRepository<Product> implements ProductCatalogRepository { override async listPage(input: { afterId?: string; limit: number; query?: string }) { const query = input.query?.trim().toLocaleLowerCase("id-ID") ?? ""; return (await this.list()).filter((product) => (!input.afterId || product.id > input.afterId) && (!query || product.name.toLocaleLowerCase("id-ID").includes(query) || product.externalProductId.toLocaleLowerCase("id-ID").includes(query))).sort((a, b) => a.id.localeCompare(b.id)).slice(0, input.limit); } async listByMarketplace(marketplaceId: string, status: Product["status"], limit: number) { return (await this.list()).filter((product) => product.marketplaceId === marketplaceId && product.status === status).slice(0, limit); } override async save(entity: Product): Promise<Product> { const existing = await this.findById(entity.id); const referenceNumber = entity.referenceNumber ?? existing?.referenceNumber ?? Math.max(0, ...(await this.list()).map((product) => product.referenceNumber ?? 0)) + 1; return super.save({ ...entity, referenceNumber }); } async findByMarketplaceProduct(marketplaceId: string, externalProductId: string) { return (await this.list()).find((product) => product.marketplaceId === marketplaceId && product.externalProductId === externalProductId); } async findManyByMarketplaceProducts(marketplaceId: string, externalProductIds: string[]) { if (!externalProductIds.length) return []; const ids = new Set(externalProductIds); return (await this.list()).filter((product) => product.marketplaceId === marketplaceId && ids.has(product.externalProductId)); } async upsertManyByMarketplaceProduct(entities: Product[]) { const saved: Product[] = []; const marketplaceIds = new Set(entities.map((entity) => entity.marketplaceId)); const existingByKey = new Map((await this.list()).filter((product) => marketplaceIds.has(product.marketplaceId)).map((product) => [`${product.marketplaceId}:${product.externalProductId}`, product])); for (const entity of entities) { const existing = existingByKey.get(`${entity.marketplaceId}:${entity.externalProductId}`); const persisted = await this.save(existing ? { ...entity, id: existing.id, createdAt: existing.createdAt, referenceNumber: entity.referenceNumber ?? existing.referenceNumber } : entity); saved.push(persisted); existingByKey.set(`${persisted.marketplaceId}:${persisted.externalProductId}`, persisted); } return saved; } }
export class InMemoryAffiliateOfferRepository extends InMemoryRepository<AffiliateOffer> implements AffiliateOfferRepository { override async listPage(input: { after?: { createdAt: string; id: string }; limit: number }) { return (await this.list()).filter((offer) => !input.after || offer.createdAt > input.after.createdAt || (offer.createdAt === input.after.createdAt && offer.id > input.after.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).slice(0, input.limit); } async listActiveByAccountAndProducts(affiliateAccountId: string, productIds: string[]) { const ids = new Set(productIds); return (await this.list()).filter((offer) => offer.affiliateAccountId === affiliateAccountId && offer.status === "active" && ids.has(offer.productId)); } async findByConversionOfferId(conversionOfferId: string) { return (await this.list()).find((offer) => offer.conversionOfferId === conversionOfferId); } async findByAccountOffer(affiliateAccountId: string, externalOfferId: string) { return (await this.list()).find((offer) => offer.affiliateAccountId === affiliateAccountId && offer.externalOfferId === externalOfferId); } async findByAccountOffers(affiliateAccountId: string, externalOfferIds: string[]) { const ids = new Set(externalOfferIds); return (await this.list()).filter((offer) => offer.affiliateAccountId === affiliateAccountId && offer.externalOfferId !== undefined && ids.has(offer.externalOfferId)); } async saveManyById(entities: AffiliateOffer[]) { const saved: AffiliateOffer[] = []; for (const entity of entities) saved.push(await this.save(entity)); return saved; } }
export class InMemoryAffiliateAccountRepository extends InMemoryRepository<import("@affiliateos/shared").AffiliateAccount> implements AffiliateAccountRepository { async findByMarketplace(marketplaceId: string) { const accounts = (await this.list()).filter((account) => account.marketplaceId === marketplaceId); return accounts.find((account) => account.status === "active") ?? accounts[0]; } }
export class InMemoryCampaignOfferRepository implements CampaignOfferRepository {
  private readonly entities = new Map<string, CampaignOffer>();
  async listByCampaign(campaignId: EntityId) { return [...this.entities.values()].filter((item) => item.campaignId === campaignId); }
  async find(campaignId: EntityId, affiliateOfferId: EntityId) { return this.entities.get(`${campaignId}:${affiliateOfferId}`); }
  async save(entity: CampaignOffer) { this.entities.set(`${entity.campaignId}:${entity.affiliateOfferId}`, entity); return entity; }
  async remove(campaignId: EntityId, affiliateOfferId: EntityId) { this.entities.delete(`${campaignId}:${affiliateOfferId}`); }
}
export class InMemoryClickRepository extends InMemoryRepository<Click> implements ClickRepository {
  async listByTrackingLink(trackingLinkId: EntityId) { return (await this.list()).filter((item) => item.trackingLinkId === trackingLinkId); }
  async findByIdempotencyKey(trackingLinkId: EntityId, idempotencyKey: string) { return (await this.listByTrackingLink(trackingLinkId)).find((click) => click.idempotencyKey === idempotencyKey); }
  async countByTrackingLink(trackingLinkId: EntityId) { return (await this.listByTrackingLink(trackingLinkId)).length; }
}
export class InMemoryConversionRepository extends InMemoryRepository<Conversion> implements ConversionRepository { async findByIdempotencyKey(idempotencyKey: string) { return (await this.list()).find((conversion) => conversion.idempotencyKey === idempotencyKey); } }
export class InMemoryTrackingLinkRepository extends InMemoryRepository<TrackingLink> implements TrackingLinkRepository { async findByCode(code: string) { return (await this.list()).find((link) => link.code === code); } async findActiveForOffer(affiliateOfferId: EntityId, destinationUrl: string, campaignId?: EntityId) { return (await this.list()).find((link) => link.affiliateOfferId === affiliateOfferId && link.status === "active" && link.destinationUrl === destinationUrl && (!campaignId || link.campaignId === campaignId)); } async listByCampaign(campaignId: EntityId) { return (await this.list()).filter((link) => link.campaignId === campaignId); } }
export class InMemorySocialAccountRepository extends InMemoryRepository<SocialAccount> implements SocialAccountRepository { async findByPlatformAccount(platform: string, accountReference: string) { return (await this.list()).find((account) => account.platform === platform && account.accountReference === accountReference); } }
export class InMemoryMediaAssetRepository implements MediaAssetRepository {
  private readonly assets = new Map<EntityId, MediaAsset>();
  async listByContent(contentId: EntityId) { return [...this.assets.values()].filter((asset) => asset.contentId === contentId); }
  async findById(id: EntityId) { return this.assets.get(id); }
  async save(asset: MediaAsset) { this.assets.set(asset.id, asset); return asset; }
}
export class InMemoryPublicationJobRepository {
  private readonly jobs = new Map<EntityId, PublicationJob>();
  async list() { return [...this.jobs.values()]; }
  async listPendingApprovalPage(after: { scheduledAt: string; id: string } | undefined, limit: number) {
    return [...this.jobs.values()]
      .filter((job) => job.status === "pending_approval" && (!after || job.scheduledAt > after.scheduledAt || (job.scheduledAt === after.scheduledAt && job.id > after.id)))
      .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt) || a.id.localeCompare(b.id))
      .slice(0, Math.max(0, limit));
  }
  async nextWakeAt(lockTimeoutMs: number) {
    let earliest = Number.POSITIVE_INFINITY;
    const retryDelay = (attempt: number) => Math.min(3600000, 60000 * 2 ** Math.max(0, attempt - 1));
    for (const job of this.jobs.values()) {
      const scheduled = Date.parse(job.scheduledAt);
      if (!Number.isFinite(scheduled)) continue;
      if (job.status === "pending") earliest = Math.min(earliest, scheduled);
      else if (job.status === "failed" && job.attemptCount < 8) {
        const retry = Date.parse(job.updatedAt) + retryDelay(job.attemptCount);
        if (Number.isFinite(retry)) earliest = Math.min(earliest, Math.max(scheduled, retry));
      } else if (job.status === "processing" && job.lockedAt) {
        const locked = Date.parse(job.lockedAt);
        if (Number.isFinite(locked)) earliest = Math.min(earliest, Math.max(scheduled, locked + lockTimeoutMs));
      }
    }
    return Number.isFinite(earliest) ? new Date(earliest) : undefined;
  }
  async listClaimable(now: Date, lockTimeoutMs: number, limit: number) {
    const retryDelay = (attempt: number) => Math.min(3600000, 60000 * 2 ** Math.max(0, attempt - 1));
    return [...this.jobs.values()].filter((job) => {
      const scheduled = Date.parse(job.scheduledAt);
      const locked = job.lockedAt ? Date.parse(job.lockedAt) : undefined;
      const freshLock = locked !== undefined && now.getTime() - locked < lockTimeoutMs;
      const claimable = job.status === "pending" ||
        (job.status === "failed" && job.attemptCount < 8 && Date.parse(job.updatedAt) + retryDelay(job.attemptCount) <= now.getTime()) ||
        (job.status === "processing" && !freshLock);
      return scheduled <= now.getTime() && claimable && !freshLock;
    }).sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt)).slice(0, Math.max(0, limit));
  }
  async findById(id: EntityId) { return this.jobs.get(id); }
  async findByIdempotencyKey(key: string) { for (const job of this.jobs.values()) if (job.idempotencyKey === key) return job; return undefined; }
  async save(job: PublicationJob) { this.jobs.set(job.id, job); return job; }
  async saveIfAbsent(job: PublicationJob) { const existing = this.findByIdempotencyKeySync(job.idempotencyKey); if (existing) return existing; this.jobs.set(job.id, job); return job; }
  private findByIdempotencyKeySync(key: string) { for (const job of this.jobs.values()) if (job.idempotencyKey === key) return job; return undefined; }
  async transition(id: EntityId, expected: PublicationJob["status"][], job: PublicationJob) {
    const current = this.jobs.get(id);
    if (!current || !expected.includes(current.status)) return undefined;
    const next: PublicationJob = {
      ...current,
      status: job.status,
      attemptCount: job.attemptCount,
      scheduledAt: job.scheduledAt,
      lockedAt: job.lockedAt,
      externalPostId: job.externalPostId,
      lastError: job.lastError,
      confirmedAt: job.confirmedAt,
      updatedAt: job.updatedAt
    };
    this.jobs.set(id, next);
    return next;
  }
  async claimDue(id: EntityId, nowDate: Date, lockTimeoutMs: number) { const job = this.jobs.get(id); if (!job || job.status === "succeeded" || job.status === "awaiting_confirmation") return undefined; const scheduled = new Date(job.scheduledAt).getTime(); const locked = job.lockedAt ? new Date(job.lockedAt).getTime() : undefined; const lockFresh = locked !== undefined && nowDate.getTime() - locked < lockTimeoutMs; if (scheduled > nowDate.getTime() || lockFresh) return undefined; const claimed: PublicationJob = { ...job, status: "processing", attemptCount: job.attemptCount + 1, lockedAt: nowDate.toISOString(), updatedAt: nowDate.toISOString() }; this.jobs.set(id, claimed); return claimed; }
}
export class InMemoryPublicationOperationRepository implements PublicationOperationRepository {
  private readonly operations = new Map<EntityId, PublicationOperation>();
  async list() { return [...this.operations.values()]; }
  async findEarliestReconciliationUpdatedAt() {
    return [...this.operations.values()]
      .filter((operation) => operation.status === "accepted" || operation.status === "processing")
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0]?.updatedAt;
  }
  async listReconciliationCandidates(updatedBefore: Date, limit: number) {
    return [...this.operations.values()]
      .filter((operation) => (operation.status === "accepted" || operation.status === "processing") && Date.parse(operation.updatedAt) <= updatedBefore.getTime())
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .slice(0, Math.max(0, limit));
  }
  async listByJobId(jobId: EntityId) {
    return [...this.operations.values()]
      .filter((operation) => operation.jobId === jobId)
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  }
  async findById(id: EntityId) { return this.operations.get(id); }
  async findByProviderOperation(provider: string, providerOperationId: string) { return [...this.operations.values()].find((operation) => operation.provider === provider && operation.providerOperationId === providerOperationId); }
  async save(operation: PublicationOperation) { this.operations.set(operation.id, operation); return operation; }
  async transition(id: EntityId, expected: PublicationOperation["status"][], operation: PublicationOperation) {
    const current = this.operations.get(id);
    if (!current || !expected.includes(current.status)) return undefined;
    const next: PublicationOperation = {
      ...current,
      status: operation.status,
      externalPostId: operation.externalPostId,
      lastError: operation.lastError,
      updatedAt: operation.updatedAt
    };
    this.operations.set(id, next);
    return next;
  }
}
export class InMemoryAutonomousRunRepository implements AutonomousRunRepository {
  private readonly runs = new Map<EntityId, AutonomousRun>();
  async findByIdempotencyKey(key: string) { return [...this.runs.values()].find((run) => run.idempotencyKey === key); }
  async findById(id: EntityId) { return this.runs.get(id); }
  async save(run: AutonomousRun) { this.runs.set(run.id, run); return run; }
  async saveIfAbsent(run: AutonomousRun) { const existing = await this.findByIdempotencyKey(run.idempotencyKey); if (existing) return existing; this.runs.set(run.id, run); return run; }
  async transition(id: EntityId, expected: AutonomousRunStatus[], run: AutonomousRun) {
    const current = this.runs.get(id);
    if (!current || !expected.includes(current.status)) return undefined;
    const next: AutonomousRun = {
      ...current,
      status: run.status,
      campaignId: run.campaignId,
      attemptCount: run.attemptCount,
      nextAttemptAt: run.nextAttemptAt,
      lastError: run.lastError,
      updatedAt: run.updatedAt
    };
    this.runs.set(id, next);
    return next;
  }
}
export interface PublicShopCatalogItem {
  id: string;
  referenceNumber?: number | null;
  name: string;
  category?: string | null;
  priceCents?: number | null;
  currency?: string | null;
  ratingMilli?: number | null;
  reviewCount?: number | null;
  trackingCode: string;
  imageUrl?: string | null;
  videoUrl?: string | null;
}
export interface PublicShopCatalogPage {
  data: PublicShopCatalogItem[];
  hasMore: boolean;
  page: number;
  pageSize: number;
}
export interface PublicShopCatalogRepository {
  listPage(input: { query: string; page: number; pageSize: number }): Promise<PublicShopCatalogPage>;
}
export interface RepositorySet {
  storyPublicationConfirmations?: import("./story-publication-confirmation.js").StoryPublicationConfirmationRepository;
  publicShopCatalog?: PublicShopCatalogRepository;
  shopeeAffiliateLinkIntakes?: ShopeeAffiliateLinkIntakeRepository; productMediaCandidates?: ProductMediaCandidateRepository; productMediaDiscoveryAttempts?: ProductMediaDiscoveryAttemptRepository; productMediaProviderCooldowns?: ProductMediaProviderCooldownRepository;
  affiliates: Repository<Affiliate>; offers: Repository<Offer>; conversions: ConversionRepository; commissions: CommissionRepository;
  marketplaceConnections: MarketplaceConnectionRepository; affiliateAccounts: AffiliateAccountRepository; products: ProductCatalogRepository; affiliateOffers: AffiliateOfferRepository;
  campaigns: CampaignRepository; campaignOffers: CampaignOfferRepository; trackingLinks: TrackingLinkRepository; clicks: ClickRepository;
  contents: ContentRepository; contentProducts: ContentProductRepository; mediaAssets: MediaAssetRepository; productMediaAssets?: ProductMediaAssetRepository; socialAccounts: SocialAccountRepository; publicationJobs: PublicationJobRepository; publicationOperations: PublicationOperationRepository; publicationDispatchReservations?: PublicationDispatchReservationRepository; autonomousRuns?: AutonomousRunRepository;
}
export interface ConversionRepository extends Repository<Conversion> { findByIdempotencyKey(idempotencyKey: string): Promise<Conversion | undefined>; }
export interface CommissionRepository extends Repository<Commission> { findByConversionId(conversionId: EntityId): Promise<Commission | undefined>; }
export interface MarketplaceConnectionRepository extends Repository<import("@affiliateos/shared").MarketplaceConnection> { findBySlug(slug: string): Promise<import("@affiliateos/shared").MarketplaceConnection | undefined>; }
export interface ProductCatalogRepository extends Repository<Product> { listPage?(input: { afterId?: string; limit: number; query?: string }): Promise<Product[]>; findByMarketplaceProduct(marketplaceId: string, externalProductId: string): Promise<Product | undefined>; findManyByMarketplaceProducts?(marketplaceId: string, externalProductIds: string[]): Promise<Product[]>; listByMarketplace(marketplaceId: string, status: Product["status"], limit: number): Promise<Product[]>; upsertManyByMarketplaceProduct?(entities: Product[]): Promise<Product[]>; }
export interface AffiliateAccountRepository extends Repository<import("@affiliateos/shared").AffiliateAccount> { findByMarketplace(marketplaceId: string): Promise<import("@affiliateos/shared").AffiliateAccount | undefined>; }
export interface AffiliateOfferRepository extends Repository<AffiliateOffer> { listPage?(input: { after?: { createdAt: string; id: string }; limit: number }): Promise<AffiliateOffer[]>; listVerificationRows?(input: { after?: { createdAt: string; id: string }; limit: number }): Promise<Array<AffiliateOffer & { affiliateId?: string; affiliateName?: string; affiliateAccountName?: string; marketplaceSlug?: string; productExternalId?: string; productName?: string; productUrl?: string }>>; listVerificationDetails?(): Promise<Array<{ offer: AffiliateOffer; account?: AffiliateAccount; affiliate?: Affiliate; product?: Product; connection?: MarketplaceConnection }>>; findByConversionOfferId(conversionOfferId: string): Promise<AffiliateOffer | undefined>; findByAccountOffer(affiliateAccountId: string, externalOfferId: string): Promise<AffiliateOffer | undefined>; listActiveByAccountAndProducts(affiliateAccountId: string, productIds: string[]): Promise<AffiliateOffer[]>; findByAccountOffers?(affiliateAccountId: string, externalOfferIds: string[]): Promise<AffiliateOffer[]>; saveManyById?(entities: AffiliateOffer[]): Promise<AffiliateOffer[]>; }
export interface CampaignRepository extends Repository<Campaign> { listPage?(input: { afterId?: string; limit: number }): Promise<Campaign[]>; }
export interface CampaignOfferRepository { listByCampaign(campaignId: EntityId): Promise<CampaignOffer[]>; find(campaignId: EntityId, affiliateOfferId: EntityId): Promise<CampaignOffer | undefined>; save(entity: CampaignOffer): Promise<CampaignOffer>; remove(campaignId: EntityId, affiliateOfferId: EntityId): Promise<void>; }
export interface TrackingLinkRepository extends Repository<TrackingLink> { findActiveForOffer(affiliateOfferId: EntityId, destinationUrl: string, campaignId?: EntityId): Promise<TrackingLink | undefined>; listPage?(input: { afterId?: string; limit: number; campaignId?: string }): Promise<TrackingLink[]>; findByCode(code: string): Promise<TrackingLink | undefined>; listByCampaign(campaignId: EntityId): Promise<TrackingLink[]>; }
export interface ClickRepository extends Repository<Click> { countByTrackingLinks?(trackingLinkIds: string[]): Promise<Record<string, number>>; listByTrackingLink(trackingLinkId: EntityId): Promise<Click[]>; findByIdempotencyKey(trackingLinkId: EntityId, idempotencyKey: string): Promise<Click | undefined>; countByTrackingLink(trackingLinkId: EntityId): Promise<number>; }
export interface SocialAccountRepository extends Repository<SocialAccount> { findByPlatformAccount(platform: string, accountReference: string): Promise<SocialAccount | undefined>; }
export interface PublicationJobRepository extends Repository<PublicationJob> { listPendingApprovalPage?(after: { scheduledAt: string; id: string } | undefined, limit: number): Promise<PublicationJob[]>; findByIdempotencyKey(key: string): Promise<PublicationJob | undefined>; saveIfAbsent?(job: PublicationJob): Promise<PublicationJob>; claimDue?(id: EntityId, now: Date, lockTimeoutMs: number): Promise<PublicationJob | undefined>; transition?(id: EntityId, expected: PublicationJob["status"][], job: PublicationJob): Promise<PublicationJob | undefined>; }
export interface TransactionManager { run<T>(work: (repositories: Pick<RepositorySet, "conversions" | "commissions">) => Promise<T>): Promise<T>; runMarketplaceImport?<T>(work: (repositories: Pick<RepositorySet, "affiliates" | "offers" | "marketplaceConnections" | "affiliateAccounts" | "products" | "affiliateOffers">) => Promise<T>): Promise<T>; }
