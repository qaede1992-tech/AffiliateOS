import { and, asc, count, eq, gt, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { Affiliate, AffiliateAccount, AffiliateOffer, Campaign, CampaignOffer, ContentProduct, Click, Commission, Content, Conversion, MarketplaceConnection, Offer, Product, SocialAccount, TrackingLink } from "@affiliateos/shared";
import type { MediaAsset, MediaAssetRepository } from "../domain/media-asset.js";
import type { CampaignRepository } from "../domain/repository.js";
import { affiliateAccounts, affiliateOffers, affiliates, campaigns, campaignOffers, clicks, commissions, content as contentTable, conversions, marketplaces, offers, products, socialAccounts, trackingLinks, mediaAssets, contentProducts, shopeeAffiliateLinkIntakes } from "./schema.js";
import { DrizzlePublicationJobRepository } from "./publication-job-repository.js";
import { DrizzlePublicationOperationRepository } from "./publication-operation-repository.js";
import { DrizzlePublicationDispatchReservationRepository } from "./publication-dispatch-reservation-repository.js";
import { DrizzleProductMediaAssetRepository } from "./product-media-asset-repository.js";
import { DrizzleProductMediaCandidateRepository } from "./product-media-candidate-repository.js";
import { DrizzleProductMediaDiscoveryAttemptRepository } from "./product-media-discovery-attempt-repository.js";
import { DrizzleProductMediaProviderCooldownRepository } from "./product-media-provider-cooldown-repository.js";
import { DrizzleStoryPublicationConfirmationRepository } from "./story-publication-confirmation-repository.js";
import type { ShopeeAffiliateLinkIntake, ShopeeAffiliateLinkIntakeRepository } from "../domain/shopee-affiliate-link-intake.js";
import type { AffiliateAccountRepository, AffiliateOfferRepository, CampaignOfferRepository, ClickRepository, CommissionRepository, ContentProductRepository, ConversionRepository, MarketplaceConnectionRepository, ProductCatalogRepository, PublicationJobRepository, Repository, RepositorySet, SocialAccountRepository, TrackingLinkRepository, TransactionManager, PublicShopCatalogRepository } from "../domain/repository.js";

type DatabaseExecutor = any;
const toAffiliate = (row: typeof affiliates.$inferSelect): Affiliate => ({ id: row.id, name: row.name, email: row.email, status: row.status as Affiliate["status"], createdAt: row.createdAt });
const toOffer = (row: typeof offers.$inferSelect): Offer => ({ id: row.id, name: row.name, status: row.status as Offer["status"], commissionRateBps: row.commissionRateBps, createdAt: row.createdAt });
const toConversion = (row: typeof conversions.$inferSelect): Conversion => ({ id: row.id, affiliateOfferId: row.affiliateOfferId ?? undefined, affiliateId: row.affiliateId, offerId: row.offerId, amountCents: row.amountCents, status: row.status as Conversion["status"], occurredAt: row.occurredAt, idempotencyKey: row.idempotencyKey ?? undefined });
const toCommission = (row: typeof commissions.$inferSelect): Commission => ({ id: row.id, conversionId: row.conversionId, affiliateId: row.affiliateId, amountCents: row.amountCents, status: row.status as Commission["status"], createdAt: row.createdAt });
const toConnection = (row: typeof marketplaces.$inferSelect): MarketplaceConnection => ({ id: row.id, name: row.name, slug: row.slug, providerSlug: row.providerSlug, connectionMode: row.connectionMode as MarketplaceConnection["connectionMode"], status: row.status as MarketplaceConnection["status"], enabled: row.enabled, credentialReference: row.credentialReference ?? undefined, configuration: row.configuration, healthStatus: row.healthStatus as MarketplaceConnection["healthStatus"], healthError: row.healthError ?? undefined, healthMetadata: row.healthMetadata, lastCheckedAt: row.lastCheckedAt ?? undefined, lastSuccessfulCheckAt: row.lastSuccessfulCheckAt ?? undefined, lastSuccessfulSyncAt: row.lastSuccessfulSyncAt ?? undefined, createdAt: row.createdAt, updatedAt: row.updatedAt });
const toAccount = (row: typeof affiliateAccounts.$inferSelect): AffiliateAccount => ({ id: row.id, marketplaceId: row.marketplaceId, affiliateId: row.affiliateId ?? undefined, name: row.name, externalReference: row.externalReference ?? undefined, status: row.status as AffiliateAccount["status"], credentialReference: row.credentialReference ?? undefined, configuration: row.configuration, createdAt: row.createdAt, updatedAt: row.updatedAt });
export const toProduct = (row: typeof products.$inferSelect): Product => ({ id: row.id, referenceNumber: row.referenceNumber, marketplaceId: row.marketplaceId, externalProductId: row.externalProductId, name: row.name, description: row.description ?? undefined, category: row.category ?? undefined, priceCents: row.priceCents, originalPriceCents: row.originalPriceCents ?? undefined, currency: row.currency, ratingMilli: row.ratingMilli ?? undefined, reviewCount: row.reviewCount, soldCount: row.soldCount, discoverySignals: row.discoverySignals == null ? undefined : row.discoverySignals as Product["discoverySignals"], imageUrl: row.imageUrl ?? undefined, videoUrl: row.videoUrl ?? undefined, productUrl: row.productUrl, status: row.status as Product["status"], createdAt: row.createdAt, updatedAt: row.updatedAt });
const toAffiliateOffer = (row: typeof affiliateOffers.$inferSelect): AffiliateOffer => ({ id: row.id, productId: row.productId, conversionOfferId: row.conversionOfferId ?? undefined, affiliateAccountId: row.affiliateAccountId, externalOfferId: row.externalOfferId ?? undefined, priceCents: row.priceCents ?? undefined, currency: row.currency ?? undefined, commissionRateBps: row.commissionRateBps ?? undefined, commissionAmountCents: row.commissionAmountCents ?? undefined, availability: row.availability as AffiliateOffer["availability"], availabilityMetadata: row.availabilityMetadata, affiliateUrl: row.affiliateUrl ?? undefined, affiliateLinkExpiresAt: row.affiliateLinkExpiresAt ?? undefined, affiliateLinkStatus: row.affiliateLinkStatus as AffiliateOffer["affiliateLinkStatus"], status: row.status as AffiliateOffer["status"], createdAt: row.createdAt, updatedAt: row.updatedAt });
const toCampaign = (row: typeof campaigns.$inferSelect): Campaign => ({ id: row.id, ...(row.isTest ? { isTest: true } : {}), name: row.name, objective: row.objective, status: row.status as Campaign["status"], startAt: row.startAt ?? undefined, endAt: row.endAt ?? undefined, audience: row.audience, createdAt: row.createdAt, updatedAt: row.updatedAt });
const toTrackingLink = (row: typeof trackingLinks.$inferSelect): TrackingLink => ({ id: row.id, affiliateOfferId: row.affiliateOfferId, campaignId: row.campaignId ?? undefined, code: row.code, destinationUrl: row.destinationUrl, status: row.status as TrackingLink["status"], createdAt: row.createdAt, updatedAt: row.updatedAt });
const toClick = (row: typeof clicks.$inferSelect): Click => ({ id: row.id, trackingLinkId: row.trackingLinkId, idempotencyKey: row.idempotencyKey ?? undefined, occurredAt: row.occurredAt, metadata: row.metadata });
export const toContent = (row: typeof contentTable.$inferSelect, mediaAssetIds: string[] = []): Content => ({ id: row.id, productId: row.productId ?? undefined, campaignId: row.campaignId ?? undefined, socialAccountId: row.socialAccountId ?? undefined, mediaAssetIds: mediaAssetIds.length ? mediaAssetIds : undefined, platform: row.platform as Content["platform"], contentType: row.contentType, title: row.title ?? undefined, caption: row.caption ?? undefined, script: row.script ?? undefined, cta: row.cta ?? undefined, status: row.status as Content["status"], scheduledAt: row.scheduledAt ?? undefined, publishedAt: row.publishedAt ?? undefined, createdAt: row.createdAt, updatedAt: row.updatedAt });
const toContentProduct = (row: typeof contentProducts.$inferSelect): ContentProduct => ({ contentId: row.contentId, productId: row.productId, affiliateOfferId: row.affiliateOfferId ?? undefined, position: row.position, role: row.role as ContentProduct["role"], createdAt: row.createdAt });
const toSocialAccount = (row: typeof socialAccounts.$inferSelect): SocialAccount => ({ id: row.id, platform: row.platform, accountReference: row.accountReference, status: row.status as SocialAccount["status"], connection: row.connection, credentialReference: row.credentialReference ?? undefined, createdAt: row.createdAt, updatedAt: row.updatedAt });
const toMediaAsset = (row: typeof mediaAssets.$inferSelect): MediaAsset => ({ id: row.id, contentId: row.contentId, kind: row.kind as MediaAsset["kind"], source: row.source as MediaAsset["source"], reference: row.reference, mimeType: row.mimeType ?? undefined, byteSize: row.byteSize ?? undefined, durationSeconds: row.durationSeconds ?? undefined, widthPx: row.widthPx ?? undefined, heightPx: row.heightPx ?? undefined, hasAudio: row.hasAudio ?? undefined, createdAt: row.createdAt, updatedAt: row.updatedAt });

class DrizzleRepository<T extends { id: string }, Row extends { id: string }> {
  constructor(protected readonly db: DatabaseExecutor, protected readonly table: any, private readonly toDomain: (row: Row) => T, protected readonly toRow: (entity: T) => Row) {}
  async list(): Promise<T[]> { const rows = await this.db.select().from(this.table); return rows.map(this.toDomain); }
  async findById(id: string): Promise<T | undefined> { const rows = await this.db.select().from(this.table).where(eq(this.table.id, id)).limit(1); const row = rows[0] as Row | undefined; return row ? this.toDomain(row) : undefined; }
  async save(entity: T): Promise<T> { await this.db.insert(this.table).values(this.toRow(entity)); return entity; }
}
class DrizzleMarketplaceConnectionRepository extends DrizzleRepository<MarketplaceConnection, typeof marketplaces.$inferSelect> implements MarketplaceConnectionRepository { constructor(db: DatabaseExecutor) { super(db, marketplaces, toConnection, (entity) => ({ ...entity, credentialReference: entity.credentialReference ?? null } as any)); } async findBySlug(slug: string) { const rows = await this.db.select().from(marketplaces).where(eq(marketplaces.slug, slug)).limit(1); return rows[0] ? toConnection(rows[0]) : undefined; } override async save(entity: MarketplaceConnection) { if (await this.findById(entity.id)) await this.db.update(marketplaces).set(this.toRow(entity)).where(eq(marketplaces.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleProductCatalogRepository extends DrizzleRepository<Product, typeof products.$inferSelect> implements ProductCatalogRepository { constructor(db: DatabaseExecutor) { super(db, products, toProduct, (entity) => ({ ...entity, ratingMilli: entity.ratingMilli ?? null } as any)); } async listPage(input: { afterId?: string; limit: number; query?: string }) { const conditions = []; if (input.afterId) conditions.push(gt(products.id, input.afterId)); const query = input.query?.trim(); if (query) { const pattern = `%${query.replace(/[\\%_]/g, (value) => `\\${value}`)}%`; conditions.push(or(ilike(products.name, pattern), ilike(products.externalProductId, pattern))); } const rows = await this.db.select().from(products).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(products.id)).limit(Math.max(1, Math.min(51, input.limit))); return rows.map(toProduct); } async listByMarketplace(marketplaceId: string, status: Product["status"], limit: number) { const rows = await this.db.select().from(products).where(and(eq(products.marketplaceId, marketplaceId), eq(products.status, status))).limit(Math.max(1, Math.min(500, limit))); return rows.map(toProduct); } async findByMarketplaceProduct(marketplaceId: string, externalProductId: string) { const rows = await this.db.select().from(products).where(and(eq(products.marketplaceId, marketplaceId), eq(products.externalProductId, externalProductId))).limit(1); return rows[0] ? toProduct(rows[0]) : undefined; } async findManyByMarketplaceProducts(marketplaceId: string, externalProductIds: string[]) { if (!externalProductIds.length) return []; const uniqueIds = [...new Set(externalProductIds)]; const rows = []; for (let offset = 0; offset < uniqueIds.length; offset += 500) { const chunk = uniqueIds.slice(offset, offset + 500); const batch = await this.db.select().from(products).where(and(eq(products.marketplaceId, marketplaceId), inArray(products.externalProductId, chunk))); rows.push(...batch); } return rows.map(toProduct); } override async save(entity: Product) { const row = this.toRow(entity); const update = { ...row } as any; delete update.id; const rows = await this.db.insert(products).values(row).onConflictDoUpdate({ target: products.id, set: update }).returning(); return rows[0] ? toProduct(rows[0]) : entity; } async upsertManyByMarketplaceProduct(entities: Product[]) { if (!entities.length) return []; const values = entities.map((entity) => this.toRow(entity)); const rows = await this.db.insert(products).values(values).onConflictDoUpdate({ target: [products.marketplaceId, products.externalProductId], set: { name: sql.raw("excluded.name"), description: sql.raw("COALESCE(excluded.description, products.description)"), category: sql.raw("COALESCE(excluded.category, products.category)"), priceCents: sql.raw("excluded.price_cents"), originalPriceCents: sql.raw("COALESCE(excluded.original_price_cents, products.original_price_cents)"), currency: sql.raw("excluded.currency"), ratingMilli: sql.raw("excluded.rating_milli"), reviewCount: sql.raw("excluded.review_count"), soldCount: sql.raw("excluded.sold_count"), discoverySignals: sql.raw("COALESCE(excluded.discovery_signals, products.discovery_signals)"), imageUrl: sql.raw("COALESCE(excluded.image_url, products.image_url)"), videoUrl: sql.raw("COALESCE(excluded.video_url, products.video_url)"), productUrl: sql.raw("excluded.product_url"), status: sql.raw("excluded.status"), updatedAt: sql.raw("excluded.updated_at") } }).returning(); return rows.map(toProduct); } }
class DrizzleAffiliateAccountRepository extends DrizzleRepository<AffiliateAccount, typeof affiliateAccounts.$inferSelect> implements AffiliateAccountRepository { constructor(db: DatabaseExecutor) { super(db, affiliateAccounts, toAccount, (entity) => ({ ...entity, affiliateId: entity.affiliateId ?? null, externalReference: entity.externalReference ?? null, credentialReference: entity.credentialReference ?? null } as any)); } async findByMarketplace(marketplaceId: string) { const rows = await this.db.select().from(affiliateAccounts).where(eq(affiliateAccounts.marketplaceId, marketplaceId)).orderBy(sql`CASE WHEN ${affiliateAccounts.status} = 'active' THEN 0 ELSE 1 END`, affiliateAccounts.createdAt).limit(1); return rows[0] ? toAccount(rows[0]) : undefined; } override async save(entity: AffiliateAccount) { if (await this.findById(entity.id)) await this.db.update(affiliateAccounts).set(this.toRow(entity)).where(eq(affiliateAccounts.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleAffiliateOfferRepository extends DrizzleRepository<AffiliateOffer, typeof affiliateOffers.$inferSelect> implements AffiliateOfferRepository {
  async listPage(input: { after?: { createdAt: string; id: string }; limit: number }) { const cursorCondition = input.after ? or(gt(affiliateOffers.createdAt, input.after.createdAt), and(eq(affiliateOffers.createdAt, input.after.createdAt), gt(affiliateOffers.id, input.after.id))) : undefined; const rows = await this.db.select().from(affiliateOffers).where(cursorCondition).orderBy(asc(affiliateOffers.createdAt), asc(affiliateOffers.id)).limit(Math.max(1, Math.min(51, input.limit))); return rows.map(toAffiliateOffer); }
  async listVerificationRows(input: { after?: { createdAt: string; id: string }; limit: number }) {
    const cursorCondition = input.after
      ? or(
          gt(affiliateOffers.createdAt, input.after.createdAt),
          and(eq(affiliateOffers.createdAt, input.after.createdAt), gt(affiliateOffers.id, input.after.id))
        )
      : undefined;
    const query = this.db.select({
      offer: affiliateOffers,
      affiliateId: affiliates.id,
      affiliateName: affiliates.name,
      affiliateAccountName: affiliateAccounts.name,
      marketplaceSlug: marketplaces.slug,
      productExternalId: products.externalProductId,
      productName: products.name,
      productUrl: products.productUrl
    }).from(affiliateOffers)
      .leftJoin(affiliateAccounts, eq(affiliateOffers.affiliateAccountId, affiliateAccounts.id))
      .leftJoin(affiliates, eq(affiliateAccounts.affiliateId, affiliates.id))
      .leftJoin(marketplaces, eq(affiliateAccounts.marketplaceId, marketplaces.id))
      .leftJoin(products, eq(affiliateOffers.productId, products.id));
    const rows = await (cursorCondition ? query.where(cursorCondition) : query)
      .orderBy(asc(affiliateOffers.createdAt), asc(affiliateOffers.id))
      .limit(Math.max(1, Math.min(51, input.limit)));
    return rows.map((row: any) => ({
      ...toAffiliateOffer(row.offer),
      affiliateId: row.affiliateId ?? undefined,
      affiliateName: row.affiliateName ?? undefined,
      affiliateAccountName: row.affiliateAccountName ?? undefined,
      marketplaceSlug: row.marketplaceSlug ?? undefined,
      productExternalId: row.productExternalId ?? undefined,
      productName: row.productName ?? undefined,
      productUrl: row.productUrl ?? undefined
    }));
  }
  constructor(db: DatabaseExecutor) { super(db, affiliateOffers, toAffiliateOffer, (entity) => ({ ...entity, conversionOfferId: entity.conversionOfferId ?? null, externalOfferId: entity.externalOfferId ?? null, priceCents: entity.priceCents ?? null, currency: entity.currency ?? null, commissionRateBps: entity.commissionRateBps ?? null, commissionAmountCents: entity.commissionAmountCents ?? null, affiliateUrl: entity.affiliateUrl ?? null, affiliateLinkExpiresAt: entity.affiliateLinkExpiresAt ?? null } as any)); } async listVerificationDetails() { const rows = await this.db.select({ offer: affiliateOffers, account: affiliateAccounts, affiliate: affiliates, product: products, connection: marketplaces }).from(affiliateOffers).leftJoin(affiliateAccounts, eq(affiliateOffers.affiliateAccountId, affiliateAccounts.id)).leftJoin(affiliates, eq(affiliateAccounts.affiliateId, affiliates.id)).leftJoin(products, eq(affiliateOffers.productId, products.id)).leftJoin(marketplaces, eq(affiliateAccounts.marketplaceId, marketplaces.id)); return rows.map((row: any) => ({ offer: toAffiliateOffer(row.offer), ...(row.account ? { account: toAccount(row.account) } : {}), ...(row.affiliate ? { affiliate: toAffiliate(row.affiliate) } : {}), ...(row.product ? { product: toProduct(row.product) } : {}), ...(row.connection ? { connection: toConnection(row.connection) } : {}) })); } async listActiveByAccountAndProducts(affiliateAccountId: string, productIds: string[]) { if (!productIds.length) return []; const rows = await this.db.select().from(affiliateOffers).where(and(eq(affiliateOffers.affiliateAccountId, affiliateAccountId), eq(affiliateOffers.status, "active"), inArray(affiliateOffers.productId, productIds))); return rows.map(toAffiliateOffer); } async findByConversionOfferId(conversionOfferId: string) { const rows = await this.db.select().from(affiliateOffers).where(eq(affiliateOffers.conversionOfferId, conversionOfferId)).limit(1); return rows[0] ? toAffiliateOffer(rows[0]) : undefined; } async findByAccountOffer(affiliateAccountId: string, externalOfferId: string) { const rows = await this.db.select().from(affiliateOffers).where(and(eq(affiliateOffers.affiliateAccountId, affiliateAccountId), eq(affiliateOffers.externalOfferId, externalOfferId))).limit(1); return rows[0] ? toAffiliateOffer(rows[0]) : undefined; } async findByAccountOffers(affiliateAccountId: string, externalOfferIds: string[]) { if (!externalOfferIds.length) return []; const rows = await this.db.select().from(affiliateOffers).where(and(eq(affiliateOffers.affiliateAccountId, affiliateAccountId), inArray(affiliateOffers.externalOfferId, externalOfferIds))); return rows.map(toAffiliateOffer); } override async save(entity: AffiliateOffer) { const row = this.toRow(entity); const update = { ...row } as any; delete update.id; const rows = await this.db.insert(affiliateOffers).values(row).onConflictDoUpdate({ target: affiliateOffers.id, set: update }).returning(); return rows[0] ? toAffiliateOffer(rows[0]) : entity; } async saveManyById(entities: AffiliateOffer[]) { if (!entities.length) return []; const values = entities.map((entity) => this.toRow(entity)); const rows = await this.db.insert(affiliateOffers).values(values).onConflictDoUpdate({ target: affiliateOffers.id, set: { productId: sql.raw("excluded.product_id"), conversionOfferId: sql.raw("excluded.conversion_offer_id"), externalOfferId: sql.raw("excluded.external_offer_id"), priceCents: sql.raw("excluded.price_cents"), currency: sql.raw("excluded.currency"), commissionRateBps: sql.raw("excluded.commission_rate_bps"), commissionAmountCents: sql.raw("excluded.commission_amount_cents"), availability: sql.raw("excluded.availability"), availabilityMetadata: sql.raw("excluded.availability_metadata"), affiliateUrl: sql.raw("excluded.affiliate_url"), affiliateLinkExpiresAt: sql.raw("excluded.affiliate_link_expires_at"), affiliateLinkStatus: sql.raw("excluded.affiliate_link_status"), status: sql.raw("excluded.status"), createdAt: sql.raw("excluded.created_at"), updatedAt: sql.raw("excluded.updated_at") } }).returning(); return rows.map(toAffiliateOffer); } }
class DrizzleCampaignRepository extends DrizzleRepository<Campaign, typeof campaigns.$inferSelect> implements CampaignRepository { constructor(db: DatabaseExecutor) { super(db, campaigns, toCampaign, (entity) => ({ ...entity, startAt: entity.startAt ?? null, endAt: entity.endAt ?? null } as any)); } async listPage(input: { afterId?: string; limit: number }) { const rows = await this.db.select().from(campaigns).where(input.afterId ? gt(campaigns.id, input.afterId) : undefined).orderBy(asc(campaigns.id)).limit(Math.max(1, Math.min(51, input.limit))); return rows.map(toCampaign); } override async save(entity: Campaign) { if (await this.findById(entity.id)) await this.db.update(campaigns).set(this.toRow(entity)).where(eq(campaigns.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleCampaignOfferRepository implements CampaignOfferRepository { constructor(private readonly db: DatabaseExecutor) {} async listByCampaign(campaignId: string) { return this.db.select().from(campaignOffers).where(eq(campaignOffers.campaignId, campaignId)); } async find(campaignId: string, affiliateOfferId: string) { const rows = await this.db.select().from(campaignOffers).where(and(eq(campaignOffers.campaignId, campaignId), eq(campaignOffers.affiliateOfferId, affiliateOfferId))).limit(1); return rows[0]; } async save(entity: CampaignOffer) { await this.db.insert(campaignOffers).values(entity); return entity; } async remove(campaignId: string, affiliateOfferId: string) { await this.db.delete(campaignOffers).where(and(eq(campaignOffers.campaignId, campaignId), eq(campaignOffers.affiliateOfferId, affiliateOfferId))); } }
class DrizzleTrackingLinkRepository extends DrizzleRepository<TrackingLink, typeof trackingLinks.$inferSelect> implements TrackingLinkRepository { constructor(db: DatabaseExecutor) { super(db, trackingLinks, toTrackingLink, (entity) => ({ ...entity, campaignId: entity.campaignId ?? null } as any)); } async findByCode(code: string) { const rows = await this.db.select().from(trackingLinks).where(eq(trackingLinks.code, code)).limit(1); return rows[0] ? toTrackingLink(rows[0]) : undefined; } async findActiveForOffer(affiliateOfferId: string, destinationUrl: string, campaignId?: string) { const conditions = [eq(trackingLinks.affiliateOfferId, affiliateOfferId), eq(trackingLinks.destinationUrl, destinationUrl), eq(trackingLinks.status, "active"), ...(campaignId ? [eq(trackingLinks.campaignId, campaignId)] : [])]; const rows = await this.db.select().from(trackingLinks).where(and(...conditions)).limit(1); return rows[0] ? toTrackingLink(rows[0]) : undefined; } async listByCampaign(campaignId: string) { const rows = await this.db.select().from(trackingLinks).where(eq(trackingLinks.campaignId, campaignId)); return rows.map(toTrackingLink); } async listPage(input: { afterId?: string; limit: number; campaignId?: string }) { const conditions = [ ...(input.afterId ? [gt(trackingLinks.id, input.afterId)] : []), ...(input.campaignId ? [eq(trackingLinks.campaignId, input.campaignId)] : []) ]; const rows = await this.db.select().from(trackingLinks).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(trackingLinks.id)).limit(input.limit); return rows.map(toTrackingLink); } override async save(entity: TrackingLink) { if (await this.findById(entity.id)) await this.db.update(trackingLinks).set(this.toRow(entity)).where(eq(trackingLinks.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleClickRepository extends DrizzleRepository<Click, typeof clicks.$inferSelect> implements ClickRepository { constructor(db: DatabaseExecutor) { super(db, clicks, toClick, (entity) => ({ ...entity, idempotencyKey: entity.idempotencyKey ?? null } as any)); } async listByTrackingLink(trackingLinkId: string) { return (await this.db.select().from(clicks).where(eq(clicks.trackingLinkId, trackingLinkId))).map(toClick); } async findByIdempotencyKey(trackingLinkId: string, idempotencyKey: string) { const rows = await this.db.select().from(clicks).where(and(eq(clicks.trackingLinkId, trackingLinkId), eq(clicks.idempotencyKey, idempotencyKey))).limit(1); return rows[0] ? toClick(rows[0]) : undefined; } async countByTrackingLink(trackingLinkId: string) { const rows = await this.db.select({ count: count() }).from(clicks).where(eq(clicks.trackingLinkId, trackingLinkId)); return Number(rows[0]?.count ?? 0); } async countByTrackingLinks(trackingLinkIds: string[]) { if (!trackingLinkIds.length) return {}; const rows = await this.db.select({ trackingLinkId: clicks.trackingLinkId, count: count() }).from(clicks).where(inArray(clicks.trackingLinkId, trackingLinkIds)).groupBy(clicks.trackingLinkId); return Object.fromEntries(rows.map((row: { trackingLinkId: string; count: number }) => [row.trackingLinkId, Number(row.count)])); } }
class DrizzleConversionRepository extends DrizzleRepository<Conversion, typeof conversions.$inferSelect> implements ConversionRepository { constructor(db: DatabaseExecutor) { super(db, conversions, toConversion, (entity) => ({ ...entity, affiliateOfferId: entity.affiliateOfferId ?? null, idempotencyKey: entity.idempotencyKey ?? null } as any)); } async findByIdempotencyKey(idempotencyKey: string) { const rows = await this.db.select().from(conversions).where(eq(conversions.idempotencyKey, idempotencyKey)).limit(1); return rows[0] ? toConversion(rows[0]) : undefined; } override async save(entity: Conversion) { if (await this.findById(entity.id)) await this.db.update(conversions).set(this.toRow(entity)).where(eq(conversions.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleCommissionRepository extends DrizzleRepository<Commission, typeof commissions.$inferSelect> implements CommissionRepository { constructor(db: DatabaseExecutor) { super(db, commissions, toCommission, (entity) => ({ ...entity } as any)); } async findByConversionId(conversionId: string) { const rows = await this.db.select().from(commissions).where(eq(commissions.conversionId, conversionId)).limit(1); return rows[0] ? toCommission(rows[0]) : undefined; } override async save(entity: Commission) { if (await this.findById(entity.id)) await this.db.update(commissions).set(this.toRow(entity)).where(eq(commissions.id, entity.id)); else await super.save(entity); return entity; } }
class DrizzleContentRepository extends DrizzleRepository<Content, typeof contentTable.$inferSelect> {
  constructor(db: DatabaseExecutor) {
    super(db, contentTable, toContent, (entity) => ({
      ...entity,
      productId: entity.productId ?? null,
      campaignId: entity.campaignId ?? null,
      socialAccountId: entity.socialAccountId ?? null,
      title: entity.title ?? null,
      caption: entity.caption ?? null,
      script: entity.script ?? null,
      cta: entity.cta ?? null,
      scheduledAt: entity.scheduledAt ?? null,
      publishedAt: entity.publishedAt ?? null
    } as any));
  }

  private async hydrateMediaAssetIds(rows: Array<typeof contentTable.$inferSelect>): Promise<Content[]> {
    if (!rows.length) return [];
    const assets = await this.db
      .select({ id: mediaAssets.id, contentId: mediaAssets.contentId })
      .from(mediaAssets)
      .where(inArray(mediaAssets.contentId, rows.map((row) => row.id)));
    const idsByContent = new Map<string, string[]>();
    for (const asset of assets) {
      idsByContent.set(asset.contentId, [...(idsByContent.get(asset.contentId) ?? []), asset.id]);
    }
    return rows.map((row) => toContent(row, idsByContent.get(row.id) ?? []));
  }

  override async list(): Promise<Content[]> {
    const rows = await this.db.select().from(contentTable);
    return this.hydrateMediaAssetIds(rows);
  }

  async listPage(input: { afterId?: string; limit: number; campaignId?: string }): Promise<Content[]> {
    const conditions = [ ...(input.afterId ? [gt(contentTable.id, input.afterId)] : []), ...(input.campaignId ? [eq(contentTable.campaignId, input.campaignId)] : []) ];
    const rows = await this.db.select().from(contentTable).where(conditions.length ? and(...conditions) : undefined).orderBy(asc(contentTable.id)).limit(input.limit);
    return this.hydrateMediaAssetIds(rows);
  }

  override async findById(id: string): Promise<Content | undefined> {
    const rows = await this.db.select().from(contentTable).where(eq(contentTable.id, id)).limit(1);
    if (!rows[0]) return undefined;
    return (await this.hydrateMediaAssetIds([rows[0]]))[0];
  }

  override async save(entity: Content) {
    if (await this.findById(entity.id)) {
      await this.db.update(contentTable).set(this.toRow(entity)).where(eq(contentTable.id, entity.id));
    } else {
      await super.save(entity);
    }
    return entity;
  }
}
class DrizzleMediaAssetRepository extends DrizzleRepository<MediaAsset, typeof mediaAssets.$inferSelect> implements MediaAssetRepository {
  constructor(db: DatabaseExecutor) { super(db, mediaAssets, toMediaAsset, (entity) => ({ ...entity, durationSeconds: entity.durationSeconds ?? null, widthPx: entity.widthPx ?? null, heightPx: entity.heightPx ?? null, hasAudio: entity.hasAudio ?? null } as any)); }
  async listByContent(contentId: string) { return (await this.db.select().from(mediaAssets).where(eq(mediaAssets.contentId, contentId))).map(toMediaAsset); }
  override async save(entity: MediaAsset) { if (await this.findById(entity.id)) await this.db.update(mediaAssets).set(this.toRow(entity)).where(eq(mediaAssets.id, entity.id)); else await super.save(entity); return entity; }
}
class DrizzleContentProductRepository implements ContentProductRepository {
  constructor(private readonly db: DatabaseExecutor) {}
  async listByContent(contentId: string) { return (await this.db.select().from(contentProducts).where(eq(contentProducts.contentId, contentId))).map(toContentProduct); }
  async replaceForContent(contentId: string, items: ContentProduct[]) {
    return this.db.transaction(async (tx: DatabaseExecutor) => {
      await tx.delete(contentProducts).where(eq(contentProducts.contentId, contentId));
      if (items.length) await tx.insert(contentProducts).values(items.map((item) => ({ ...item, affiliateOfferId: item.affiliateOfferId ?? null })));
      return items;
    });
  }
}
class DrizzleSocialAccountRepository extends DrizzleRepository<SocialAccount, typeof socialAccounts.$inferSelect> { constructor(db: DatabaseExecutor) { super(db, socialAccounts, toSocialAccount, (entity) => ({ ...entity, credentialReference: entity.credentialReference ?? null } as any)); } async findByPlatformAccount(platform: string, accountReference: string) { const rows = await this.db.select().from(socialAccounts).where(and(eq(socialAccounts.platform, platform), eq(socialAccounts.accountReference, accountReference))).limit(1); return rows[0] ? toSocialAccount(rows[0]) : undefined; } override async save(entity: SocialAccount) { if (await this.findById(entity.id)) await this.db.update(socialAccounts).set(this.toRow(entity)).where(eq(socialAccounts.id, entity.id)); else await super.save(entity); return entity; } }


export class DrizzleShopeeAffiliateLinkIntakeRepository implements ShopeeAffiliateLinkIntakeRepository {
  constructor(private readonly db: DatabaseExecutor) {}
  private map(row: typeof shopeeAffiliateLinkIntakes.$inferSelect): ShopeeAffiliateLinkIntake {
    return { id: row.id, marketplaceSlug: "shopee-affiliate-feed", affiliateUrl: row.affiliateUrl, normalizedUrlHash: row.normalizedUrlHash,
      ...(row.canonicalProductUrl ? { canonicalProductUrl: row.canonicalProductUrl } : {}),
      ...(row.shopId ? { shopId: row.shopId } : {}), ...(row.itemId ? { itemId: row.itemId } : {}),
      status: row.status as ShopeeAffiliateLinkIntake["status"], ...(row.reason ? { reason: row.reason } : {}),
      sourceMetadata: row.sourceMetadata, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }
  async findByUrlHash(hash: string) { const rows = await this.db.select().from(shopeeAffiliateLinkIntakes).where(eq(shopeeAffiliateLinkIntakes.normalizedUrlHash, hash)).limit(1); return rows[0] ? this.map(rows[0]) : undefined; }
  async findByProductIdentity(shopId: string, itemId: string) { const rows = await this.db.select().from(shopeeAffiliateLinkIntakes).where(and(eq(shopeeAffiliateLinkIntakes.shopId, shopId), eq(shopeeAffiliateLinkIntakes.itemId, itemId))).limit(1); return rows[0] ? this.map(rows[0]) : undefined; }
  async findManyByProductIdentities(identities: Array<{ shopId: string; itemId: string }>) {
    const rows: Array<typeof shopeeAffiliateLinkIntakes.$inferSelect> = [];
    for (let offset = 0; offset < identities.length; offset += 200) {
      const chunk = identities.slice(offset, offset + 200);
      const predicate = or(...chunk.map(({ shopId, itemId }) =>
        and(eq(shopeeAffiliateLinkIntakes.shopId, shopId), eq(shopeeAffiliateLinkIntakes.itemId, itemId))
      ));
      if (!predicate) continue;
      rows.push(...await this.db.select().from(shopeeAffiliateLinkIntakes).where(predicate));
    }
    return rows.map((row) => this.map(row));
  }
  async findById(id: string) { const rows = await this.db.select().from(shopeeAffiliateLinkIntakes).where(eq(shopeeAffiliateLinkIntakes.id, id)).limit(1); return rows[0] ? this.map(rows[0]) : undefined; }
  async saveIfAbsent(entity: ShopeeAffiliateLinkIntake) {
    const values = { ...entity, canonicalProductUrl: entity.canonicalProductUrl ?? null, shopId: entity.shopId ?? null, itemId: entity.itemId ?? null, reason: entity.reason ?? null };
    const rows = await this.db.insert(shopeeAffiliateLinkIntakes).values(values).onConflictDoNothing().returning();
    if (rows[0]) return this.map(rows[0]);
    const existingByUrl = await this.findByUrlHash(entity.normalizedUrlHash);
    if (existingByUrl) return existingByUrl;
    if (entity.shopId && entity.itemId) {
      const existingByProduct = await this.findByProductIdentity(entity.shopId, entity.itemId);
      if (existingByProduct) return existingByProduct;
    }
    throw new Error("Shopee affiliate link intake conflicted with an existing row that could not be resolved.");
  }
  async update(entity: ShopeeAffiliateLinkIntake) {
    const values = { ...entity, canonicalProductUrl: entity.canonicalProductUrl ?? null, shopId: entity.shopId ?? null, itemId: entity.itemId ?? null, reason: entity.reason ?? null };
    const rows = await this.db.update(shopeeAffiliateLinkIntakes).set(values).where(eq(shopeeAffiliateLinkIntakes.id, entity.id)).returning();
    return rows[0] ? this.map(rows[0]) : entity;
  }
  async listStaleResolving(cutoff: string, limit: number) {
    const rows = await this.db.select().from(shopeeAffiliateLinkIntakes)
      .where(and(eq(shopeeAffiliateLinkIntakes.status, "resolving"), lt(shopeeAffiliateLinkIntakes.updatedAt, cutoff)))
      .orderBy(asc(shopeeAffiliateLinkIntakes.updatedAt))
      .limit(limit);
    return rows.map((row: typeof shopeeAffiliateLinkIntakes.$inferSelect) => this.map(row));
  }
  async nextStaleResolvingAt() {
    const rows = await this.db.select({
      nextAt: sql<Date | null>`min(${shopeeAffiliateLinkIntakes.updatedAt} + interval '5 minutes')`
    }).from(shopeeAffiliateLinkIntakes)
      .where(eq(shopeeAffiliateLinkIntakes.status, "resolving"));
    const nextAt = rows[0]?.nextAt;
    return nextAt ? new Date(String(nextAt)).toISOString() : undefined;
  }
  async updateIfResolving(id: string, expectedUpdatedAt: string, entity: ShopeeAffiliateLinkIntake) {
    const values = { ...entity, canonicalProductUrl: entity.canonicalProductUrl ?? null, shopId: entity.shopId ?? null, itemId: entity.itemId ?? null, reason: entity.reason ?? null };
    const rows = await this.db.update(shopeeAffiliateLinkIntakes).set(values).where(and(
      eq(shopeeAffiliateLinkIntakes.id, id),
      eq(shopeeAffiliateLinkIntakes.status, "resolving"),
      eq(shopeeAffiliateLinkIntakes.updatedAt, expectedUpdatedAt)
    )).returning();
    return rows[0] ? this.map(rows[0]) : undefined;
  }
  async claimStaleResolving(id: string, expectedUpdatedAt: string, claimedAt: string) {
    const rows = await this.db.update(shopeeAffiliateLinkIntakes)
      .set({ updatedAt: claimedAt })
      .where(and(
        eq(shopeeAffiliateLinkIntakes.id, id),
        eq(shopeeAffiliateLinkIntakes.status, "resolving"),
        eq(shopeeAffiliateLinkIntakes.updatedAt, expectedUpdatedAt)
      ))
      .returning({ id: shopeeAffiliateLinkIntakes.id });
    return rows.length > 0;
  }
}

class DrizzlePublicShopCatalogRepository implements PublicShopCatalogRepository {
  constructor(private readonly db: DatabaseExecutor) {}
  async listPage(input: { query: string; page: number; pageSize: number }) {
    if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 100) {
      throw new RangeError("Public Shop page must be between 1 and 100.");
    }
    if (!Number.isSafeInteger(input.pageSize) || input.pageSize < 1 || input.pageSize > 50) {
      throw new RangeError("Public Shop page size must be between 1 and 50.");
    }
    const offset = (input.page - 1) * input.pageSize;
    const query = input.query.trim();
    const numericQuery = /^\d+$/.test(query);
    const numericValue = numericQuery ? Number(query) : Number.NaN;
    const numeric = Number.isSafeInteger(numericValue) && numericValue <= 2_147_483_647 ? numericValue : null;
    const pattern = `%${query.replace(/[\\%_]/g, (value) => `\\${value}`)}%`;
    const result = await this.db.execute(sql`
      WITH eligible AS (
        SELECT DISTINCT ON (p.id) p.id, p.reference_number, p.name, p.category, p.image_url, p.video_url,
          COALESCE(ao.price_cents, p.price_cents) AS price_cents,
          COALESCE(ao.currency, p.currency) AS currency, p.rating_milli, p.review_count, tl.code AS tracking_code,
          publication.latest_published_at IS NOT NULL AS has_published_content,
          publication.latest_published_at
        FROM products p
        JOIN affiliate_offers ao ON ao.product_id = p.id
        JOIN LATERAL (
          SELECT t.code FROM tracking_links t
          WHERE t.affiliate_offer_id = ao.id AND t.status = 'active' AND t.destination_url = ao.affiliate_url
          ORDER BY t.created_at DESC, t.id DESC LIMIT 1
        ) tl ON true
        LEFT JOIN LATERAL (
          SELECT MAX(published_content.published_at) AS latest_published_at
          FROM content published_content
          LEFT JOIN content_products published_content_product
            ON published_content_product.content_id = published_content.id
          WHERE published_content.status = 'published'
            AND published_content.published_at IS NOT NULL
            AND (published_content.product_id = p.id OR published_content_product.product_id = p.id)
        ) publication ON true
        WHERE p.status = 'active' AND ao.status = 'active'
          AND ao.affiliate_link_status = 'active' AND ao.affiliate_url IS NOT NULL
          AND (ao.affiliate_link_expires_at IS NULL OR ao.affiliate_link_expires_at > now())
          AND (${query} = '' OR (${numericQuery} AND ${numeric}::integer IS NOT NULL AND p.reference_number = ${numeric})
            OR (NOT ${numericQuery} AND p.name ILIKE ${pattern} ESCAPE E'\\\\'))
        ORDER BY p.id, ao.created_at DESC, ao.id DESC
      ),
      page_rows AS (
        SELECT * FROM eligible
        ORDER BY has_published_content DESC, latest_published_at DESC NULLS LAST,
          reference_number ASC NULLS LAST, id ASC
        LIMIT ${input.pageSize + 1} OFFSET ${offset}
      )
      SELECT * FROM page_rows
    `);
    const rows = Array.isArray(result) ? result : (result as { rows?: Record<string, unknown>[] }).rows ?? [];
    const hasMore = rows.length > input.pageSize;
    const data = rows.slice(0, input.pageSize).filter((row: Record<string, unknown>) => row.id != null).map((row: Record<string, unknown>) => ({
      id: String(row.id), referenceNumber: row.reference_number == null ? null : Number(row.reference_number), name: String(row.name),
      category: row.category == null ? null : String(row.category), priceCents: row.price_cents == null ? null : Number(row.price_cents),
      currency: row.currency == null ? null : String(row.currency), ratingMilli: row.rating_milli == null ? null : Number(row.rating_milli),
      reviewCount: row.review_count == null ? null : Number(row.review_count), trackingCode: String(row.tracking_code),
      imageUrl: row.image_url == null ? undefined : String(row.image_url), videoUrl: row.video_url == null ? undefined : String(row.video_url)
    }));
    return { data, hasMore, page: input.page, pageSize: input.pageSize };
  }
}
const createRepositories = (db: DatabaseExecutor): RepositorySet => ({
  publicShopCatalog: new DrizzlePublicShopCatalogRepository(db),
  shopeeAffiliateLinkIntakes: new DrizzleShopeeAffiliateLinkIntakeRepository(db),
  productMediaAssets: new DrizzleProductMediaAssetRepository(db),
  productMediaCandidates: new DrizzleProductMediaCandidateRepository(db),
  productMediaDiscoveryAttempts: new DrizzleProductMediaDiscoveryAttemptRepository(db),
  productMediaProviderCooldowns: new DrizzleProductMediaProviderCooldownRepository(db),
  storyPublicationConfirmations: new DrizzleStoryPublicationConfirmationRepository(db),
  affiliates: new DrizzleRepository(db, affiliates, toAffiliate, (entity: Affiliate) => ({ id: entity.id, name: entity.name, email: entity.email, status: entity.status, createdAt: entity.createdAt })),
  offers: new DrizzleRepository(db, offers, toOffer, (entity: Offer) => ({ id: entity.id, name: entity.name, status: entity.status, commissionRateBps: entity.commissionRateBps, createdAt: entity.createdAt })),
  conversions: new DrizzleConversionRepository(db),
  commissions: new DrizzleCommissionRepository(db),
  marketplaceConnections: new DrizzleMarketplaceConnectionRepository(db), affiliateAccounts: new DrizzleAffiliateAccountRepository(db), products: new DrizzleProductCatalogRepository(db), affiliateOffers: new DrizzleAffiliateOfferRepository(db),
  campaigns: new DrizzleCampaignRepository(db), campaignOffers: new DrizzleCampaignOfferRepository(db), trackingLinks: new DrizzleTrackingLinkRepository(db), clicks: new DrizzleClickRepository(db),
  contents: new DrizzleContentRepository(db), contentProducts: new DrizzleContentProductRepository(db), mediaAssets: new DrizzleMediaAssetRepository(db), socialAccounts: new DrizzleSocialAccountRepository(db), publicationJobs: new DrizzlePublicationJobRepository(db), publicationOperations: new DrizzlePublicationOperationRepository(db), publicationDispatchReservations: new DrizzlePublicationDispatchReservationRepository(db)
});
export class DrizzleTransactionManager implements TransactionManager { constructor(private readonly db: DatabaseExecutor) {} run<T>(work: (repositories: Pick<RepositorySet, "conversions" | "commissions">) => Promise<T>): Promise<T> { return this.db.transaction(async (transaction: DatabaseExecutor) => { const repositories = createRepositories(transaction); return work({ conversions: repositories.conversions, commissions: repositories.commissions }); }); } runMarketplaceImport<T>(work: (repositories: Pick<RepositorySet, "affiliates" | "offers" | "marketplaceConnections" | "affiliateAccounts" | "products" | "affiliateOffers">) => Promise<T>): Promise<T> { return this.db.transaction(async (transaction: DatabaseExecutor) => { const repositories = createRepositories(transaction); return work({ affiliates: repositories.affiliates, offers: repositories.offers, marketplaceConnections: repositories.marketplaceConnections, affiliateAccounts: repositories.affiliateAccounts, products: repositories.products, affiliateOffers: repositories.affiliateOffers }); }); }
}
export const createPostgresRepositories = (db: DatabaseExecutor): RepositorySet => createRepositories(db);
