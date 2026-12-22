import { z } from "zod";
import { isPublicMediaUrl } from "../domain/media-asset.js";

const nonEmptyText = z.string().trim().min(1);
const entityId = z.string().uuid();
const isoTimestamp = z.string().datetime({ offset: true });
export const affiliateOfferVerificationQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(512).optional() }).strict();
export const productCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(512).optional(), query: z.string().trim().max(200).default("") }).strict();
export const affiliateOfferCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(512).optional() }).strict();
export const campaignCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(512).optional() }).strict();
export const contentCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: entityId.optional(), campaignId: entityId.optional() }).strict();
export const trackingLinkCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: entityId.optional(), campaignId: entityId.optional() }).strict();
export const trackingLinkStatsBatchSchema = z.object({ ids: z.array(entityId).max(50) }).strict();
const postgresTimestampPattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}(?::?\d{2})?$/;
const normalizeProductTimestamp = (value: string): string => value
  .replace(" ", "T")
  .replace(/([+-]\d{2})(\d{2})$/, "$1:$2")
  .replace(/([+-]\d{2})$/, "$1:00");
const postgresTimestamp = z.string().regex(postgresTimestampPattern).refine(
  (value) => isoTimestamp.safeParse(normalizeProductTimestamp(value)).success,
  { message: "Invalid ISO datetime" }
);
const productTimestamp = z.union([isoTimestamp, postgresTimestamp]).transform((value) =>
  new Date(normalizeProductTimestamp(value)).toISOString()
);

const validDateRange = (value: { startAt?: string; endAt?: string }) => !value.startAt || !value.endAt || Date.parse(value.startAt) <= Date.parse(value.endAt);
export const createAffiliateSchema = z.object({ name: nonEmptyText.max(200), email: z.string().email().max(320) });
export const createOfferSchema = z.object({ name: nonEmptyText.max(200), status: z.enum(["active", "inactive"]), commissionRateBps: z.number().int().min(0).max(10000) });
export const createConversionSchema = z.object({ affiliateId: entityId, offerId: entityId, affiliateOfferId: entityId.optional(), amountCents: z.number().int().positive().max(2147483647), occurredAt: isoTimestamp.optional(), idempotencyKey: z.string().trim().min(8).max(200).optional() });
export const conversionIdSchema = z.object({ conversionId: entityId }); export const autonomousRunIdSchema = z.object({ runId: entityId }); export const autonomousRunQuerySchema = z.object({ status: z.enum(["accepted", "processing", "completed", "failed"]).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }); export const createConversionAttributionSchema = z.object({ trackingLinkId: entityId });
export const scoreProductSchema = z.object({ product: z.object({ id: entityId, marketplaceId: entityId, externalProductId: nonEmptyText.max(255), name: nonEmptyText.max(500), description: z.string().max(10000).nullish().transform((value) => value ?? undefined), category: z.string().max(255).nullish().transform((value) => value ?? undefined), priceCents: z.number().int().nonnegative(), originalPriceCents: z.number().int().nonnegative().nullish().transform((value) => value ?? undefined), currency: z.string().length(3), ratingMilli: z.number().int().min(0).max(5000).nullish().transform((value) => value ?? undefined), reviewCount: z.number().int().nonnegative(), soldCount: z.number().int().nonnegative(), imageUrl: z.string().url().nullish().transform((value) => value ?? undefined), productUrl: z.string().url(), status: z.enum(["active", "inactive", "archived"]), createdAt: productTimestamp, updatedAt: productTimestamp }), commissionRateBps: z.number().int().min(0).max(10000).default(0), audienceRelevance: z.number().min(0).max(1).default(0) });
export const marketplaceSlugSchema = z.object({ connectionSlug: z.string().trim().min(1).max(100) }); export const marketplaceProductParamsSchema = marketplaceSlugSchema.extend({ externalProductId: nonEmptyText.max(255) }); export const marketplaceSearchSchema = marketplaceSlugSchema.extend({ query: nonEmptyText.max(200) }); export const marketplaceLinkSchema = marketplaceProductParamsSchema.extend({ externalOfferId: nonEmptyText.max(255) });
const safeConfiguration = z.record(z.string(), z.unknown()).default({}); export const createMarketplaceConnectionSchema = z.object({ name: nonEmptyText.max(100), slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,99}$/), providerSlug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,99}$/), credentialReference: z.string().trim().min(3).max(255).optional(), configuration: safeConfiguration, enabled: z.literal(false).default(false) }); export const updateMarketplaceConnectionSchema = z.object({ name: nonEmptyText.max(100).optional(), credentialReference: z.string().trim().min(3).max(255).optional(), configuration: safeConfiguration.optional() }).refine((value) => Object.keys(value).length > 0, "At least one connection field is required."); export const bindAffiliateAccountSchema = z.object({ affiliateId: z.string().uuid() }); export const marketplaceEnableSchema = z.discriminatedUnion("enabled", [z.object({ enabled: z.literal(false) }), z.object({ enabled: z.literal(true), confirmation: z.literal("CONFIRM_MARKETPLACE_CONNECTION") })]);
export const manualInstagramDraftSchema = z.object({ productId: entityId, affiliateOfferId: entityId }).strict();
export const createCampaignSchema = z.object({ isTest: z.boolean().optional(), name: nonEmptyText.max(200), objective: nonEmptyText.max(100), status: z.enum(["draft", "scheduled", "active", "paused", "completed", "archived"]).default("draft"), startAt: isoTimestamp.optional(), endAt: isoTimestamp.optional(), audience: z.record(z.string(), z.unknown()).default({}) }).refine(validDateRange, "startAt must be before endAt"); export const updateCampaignSchema = z.object({ name: nonEmptyText.max(200), objective: nonEmptyText.max(100), status: z.enum(["draft", "scheduled", "active", "paused", "completed", "archived"]).optional(), startAt: isoTimestamp.optional(), endAt: isoTimestamp.optional(), audience: z.record(z.string(), z.unknown()).optional() }).partial().refine((value) => Object.keys(value).length > 0, "At least one campaign field is required."); export const campaignIdSchema = z.object({ campaignId: entityId }); export const campaignOfferParamsSchema = z.object({ campaignId: entityId, affiliateOfferId: entityId }); export const trackingLinkQuerySchema = z.object({ campaignId: entityId.optional() }); export const createTrackingLinkSchema = z.object({ affiliateOfferId: entityId, campaignId: entityId.optional(), code: z.string().trim().regex(/^[A-Za-z0-9_-]{4,100}$/).optional(), destinationUrl: z.string().url().max(2048) }); export const trackingLinkIdSchema = z.object({ trackingLinkId: entityId }); export const recordClickSchema = z.object({ occurredAt: isoTimestamp.optional(), idempotencyKey: z.string().trim().min(8).max(200).optional(), metadata: z.record(z.string(), z.unknown()).default({}) });
const contentPlatform = z.enum(["tiktok", "instagram", "facebook", "youtube-shorts", "x", "threads"]); const contentStatus = z.enum(["draft", "scheduled", "published", "failed", "archived"]); const contentFields = { productId: entityId.optional(), campaignId: entityId.optional(), platform: contentPlatform, contentType: nonEmptyText.max(50), title: z.string().trim().max(500).optional(), caption: z.string().max(5000).optional(), script: z.string().max(10000).optional(), cta: z.string().max(500).optional(), status: contentStatus.optional(), scheduledAt: isoTimestamp.optional(), publishedAt: isoTimestamp.optional(), socialAccountId: entityId.optional(), mediaAssetIds: z.array(entityId).max(50).optional() }; export const contentQuerySchema = z.object({ campaignId: entityId.optional() }); export const contentStoryProductsSchema = z.object({ products: z.array(z.object({ productId: entityId, affiliateOfferId: entityId.optional(), position: z.number().int().min(0), role: z.enum(["primary", "recommendation", "alternative", "comparison"]) })).max(50) }); export const contentIdSchema = z.object({ contentId: entityId }); export const confirmInstagramStoryPublicationSchema = z.object({ externalStoryId: z.string().trim().min(1).max(500).optional() }).strict(); export const scheduleContentSchema = z.object({ scheduledAt: isoTimestamp, accountId: entityId.optional() }); export const attachProductMediaSchema = z.object({ kinds: z.array(z.enum(["image", "video"])).min(1).max(2).refine((kinds) => new Set(kinds).size === kinds.length, "Media kinds must be unique.") }); export const createContentSchema = z.object({ ...contentFields }).refine((value) => !value.scheduledAt || !value.publishedAt || Date.parse(value.scheduledAt) <= Date.parse(value.publishedAt), "scheduledAt must be before publishedAt"); export const updateContentSchema = z.object({ ...contentFields, platform: contentPlatform.optional(), contentType: nonEmptyText.max(50).optional() }).partial().refine((value) => Object.keys(value).length > 0, "At least one content field is required.").refine((value) => !value.scheduledAt || !value.publishedAt || Date.parse(value.scheduledAt) <= Date.parse(value.publishedAt), "scheduledAt must be before publishedAt");
const socialStatus = z.enum(["active", "inactive", "pending", "error"]); const platform = z.string().trim().min(1).max(50); const accountReference = z.string().trim().min(1).max(255); export const socialAccountIdSchema = z.object({ socialAccountId: entityId }); export const createSocialAccountSchema = z.object({ platform, accountReference, status: socialStatus.optional(), connection: safeConfiguration, credentialReference: z.string().trim().min(3).max(255).optional() }); export const updateSocialAccountSchema = z.object({ platform: platform.optional(), accountReference: accountReference.optional(), status: socialStatus.optional(), connection: safeConfiguration.optional(), credentialReference: z.string().trim().min(3).max(255).optional() }).refine((value) => Object.keys(value).length > 0, "At least one social account field is required.");
export const socialCredentialRotationSchema = z.object({ credentialReference: z.string().trim().min(3).max(255) });
export const socialOAuthStartSchema = z.object({ platform, redirectUri: z.string().url().max(2048) }); export const socialOAuthCallbackSchema = z.object({ code: nonEmptyText.max(4096), state: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(instagram|tiktok)$/i) });

export const autonomousDecisionAuditQuerySchema = z.object({ cycleId: z.string().trim().min(1).max(200).optional(), marketplaceId: z.string().uuid().optional(), productId: z.string().uuid().optional(), selected: z.enum(["true","false"]).transform((value) => value === "true").optional(), limit: z.coerce.number().int().min(1).max(500).default(100) });

const shopeeAffiliateFeedItemSchema = z.object({ externalProductId: nonEmptyText.max(255), externalOfferId: nonEmptyText.max(255).optional(), name: nonEmptyText.max(500), description: z.string().max(10000).optional(), category: z.string().max(255).optional(), priceCents: z.number().int().nonnegative(), originalPriceCents: z.number().int().nonnegative().optional(), currency: z.string().regex(/^[A-Za-z]{3}$/), ratingMilli: z.number().int().min(0).max(5000).optional(), reviewCount: z.number().int().nonnegative().optional(), soldCount: z.number().int().nonnegative().optional(), imageUrl: z.string().url().max(2048).optional(), videoUrl: z.string().url().max(2048).optional(), productUrl: z.string().url().max(2048), affiliateUrl: z.string().url().max(2048), availability: z.enum(["in_stock", "out_of_stock", "limited", "unknown"]).default("unknown"), commissionRateBps: z.number().int().min(0).max(10000).optional(), commissionAmountCents: z.number().int().nonnegative().optional(), metadata: z.record(z.string(), z.unknown()).default({}) }).refine((value) => value.originalPriceCents === undefined || value.originalPriceCents >= value.priceCents, "originalPriceCents must be greater than or equal to priceCents").refine((value) => value.commissionAmountCents === undefined || value.commissionAmountCents <= value.priceCents, "commissionAmountCents cannot exceed priceCents").refine((value) => value.commissionRateBps !== undefined || value.commissionAmountCents !== undefined, "A verified commission rate or amount is required before importing a Shopee offer.");
export const importShopeeAffiliateFeedSchema = z.object({ affiliateId: entityId, items: z.array(shopeeAffiliateFeedItemSchema).min(1).max(1000), sourceReference: z.string().trim().min(1).max(255).optional() });
export const importShopeeAffiliateCsvSchema = z.object({ affiliateId: entityId, csv: z.string().min(1).max(1_048_576), sourceReference: z.string().trim().min(1).max(255).optional() });
const productMediaUrl = z.string().trim().url().max(2048).refine(isPublicMediaUrl, "Product media URLs must be credential-free public HTTPS URLs.");
export const productMediaParamsSchema = z.object({ productId: entityId });
export const generateProductImageSchema = z.object({ referenceAssetId: entityId, style: z.enum(["studio", "lifestyle", "minimal"]) });
export const productMediaRightsParamsSchema = z.object({ productId: entityId, assetId: entityId });
export const deleteProductMediaSchema = z.object({ reason: nonEmptyText.max(1000) }).strict();

const externalMediaCandidateUrl = z.string().trim().url().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}, "External media URLs must use credential-free HTTPS.");
export const externalProductMediaCandidateSchema = z.object({
  mediaKind: z.enum(["image", "video"]),
  mediaUrl: externalMediaCandidateUrl,
  landingPageUrl: externalMediaCandidateUrl,
  title: nonEmptyText.max(500),
  sourcePublisher: nonEmptyText.max(255).optional(),
  galleryIndex: z.number().int().min(0).max(100).optional()
});

export const productMediaCandidateListQuerySchema = z.object({ status: z.enum(["pending", "approved", "rejected"]).optional() });
export const productMediaCandidateReviewParamsSchema = z.object({ productId: entityId, candidateId: entityId });
export const reviewProductMediaCandidateSchema = z.object({ status: z.enum(["approved", "rejected"]), reason: nonEmptyText.min(20).max(1000) });
const productMediaRightsEvidenceUrl = z.string().trim().url().max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}, "Rights evidence must use credential-free HTTPS.");
const productMediaRightsReason = nonEmptyText.max(1000);
export const updateProductMediaRightsSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("verified"),
    rightsBasis: z.enum(["explicit_permission", "license", "public_domain", "user_owned", "platform_authorization"]),
    rightsEvidenceUrl: productMediaRightsEvidenceUrl,
    sourcePublisher: nonEmptyText.max(255),
    reason: productMediaRightsReason
  }),
  z.object({ status: z.literal("revoked"), reason: productMediaRightsReason })
]);
export const updateProductMediaSchema = z.object({ imageUrl: productMediaUrl.nullable().optional(), videoUrl: productMediaUrl.nullable().optional() }).refine((value) => Object.keys(value).length > 0, "At least one media field is required.");
export const updateProductIdentitySchema = z.object({ brand: z.string().trim().max(120).nullable().optional(), model: z.string().trim().max(120).nullable().optional(), sku: z.string().trim().max(120).nullable().optional(), variant: z.string().trim().max(120).nullable().optional() }).strict().refine((value) => Object.keys(value).length > 0, "At least one product identity field is required.");
export const marketplaceConversionSyncSchema = z.object({ since: isoTimestamp });
export const shopeeCommissionReportSchema = z.object({
  sourceReference: nonEmptyText.max(255),
  rows: z.array(z.object({
    rowKey: nonEmptyText.max(255),
    trackingReference: nonEmptyText.max(255),
    amountCents: z.number().int().nonnegative().max(2147483647),
    commissionCents: z.number().int().nonnegative().max(2147483647).optional(),
    occurredAt: isoTimestamp,
    status: z.enum(["pending", "approved", "rejected"]).default("approved"),
    externalConversionId: z.string().trim().min(1).max(255).optional()
  })).min(1).max(1000)
});

export const publicationJobCollectionQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(25), cursor: z.string().min(1).max(512).optional() }).strict();
export const publicationJobIdSchema = z.object({ jobId: entityId });

export const tiktokPublicationApprovalSchema = z.object({
  privacyLevel: z.string().trim().min(1).max(50),
  disableComment: z.boolean(),
  disableDuet: z.boolean(),
  disableStitch: z.boolean(),
  commercialDisclosureEnabled: z.boolean(),
  brandOrganicToggle: z.boolean(),
  brandContentToggle: z.boolean(),
  title: z.string().max(2200).optional(),
  description: z.string().max(4000).optional(),
  musicUsageConfirmed: z.literal(true),
  previewConfirmed: z.literal(true)
}).superRefine((value, context) => {
  if (value.commercialDisclosureEnabled && !value.brandOrganicToggle && !value.brandContentToggle) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["brandOrganicToggle"], message: "Select Your Brand, Branded Content, or both when commercial disclosure is enabled." });
  }
  if (value.brandContentToggle && !["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS"].includes(value.privacyLevel)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["privacyLevel"], message: "Branded content must be public or friends-only." });
  }
});

export const createShopeeAffiliateLinkIntakeSchema = z.object({
  affiliateUrl: z.string().trim().url().max(2048).refine((value) => {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase();
      return url.protocol === "https:" && !url.username && !url.password &&
        (host === "shopee.co.id" || host.endsWith(".shopee.co.id") || host === "shopee.com" || host.endsWith(".shopee.com"));
    } catch { return false; }
  }, "Only credential-free Shopee HTTPS links are supported.")
});
export const shopeeAffiliateLinkIntakeParamsSchema = z.object({ intakeId: entityId });

export const reviewProductMediaIdentitySchema = z.object({ status: z.enum(["verified", "rejected"]), reason: nonEmptyText.min(20).max(1000) });

export const publicShopQuerySchema = z.object({
  query: z.string().trim().max(200).default(""),
  page: z.coerce.number().int().min(1).max(100).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(24)
});


const autonomousPlatformSchema = z.enum(["instagram", "tiktok"]);
export const autonomousPlatformsQuerySchema = z.object({
  platforms: z.string().trim().min(1).max(32).optional(),
  includeCompletedOpportunities: z.enum(["true", "false"]).optional()
}).strict().transform(({ platforms, includeCompletedOpportunities }) => ({
  ...(platforms ? { platforms: [...new Set(platforms.split(",").map((value) => value.trim()).filter(Boolean))] } : {}),
  ...(includeCompletedOpportunities !== undefined
    ? { excludeCompletedOpportunities: includeCompletedOpportunities !== "true" }
    : {})
})).pipe(z.object({
  platforms: z.array(autonomousPlatformSchema).min(1).max(2).optional(),
  excludeCompletedOpportunities: z.boolean().optional()
}).strict());

export const autonomousCycleRunSchema = z.object({
  platforms: z.array(autonomousPlatformSchema).min(1).max(2).optional(),
  includeCompletedOpportunities: z.literal(true).optional(),
  productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
  idempotencyNamespace: z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9:_-]+$/).optional()
}).strict().transform(({ platforms, includeCompletedOpportunities, productIds, idempotencyNamespace }) => ({
  ...(platforms ? { platforms } : {}),
  ...(productIds ? { productIds } : {}),
  ...(idempotencyNamespace ? { idempotencyNamespace } : {}),
  ...(includeCompletedOpportunities ? { excludeCompletedOpportunities: false as const } : {})
})).pipe(z.object({
  platforms: z.array(autonomousPlatformSchema).min(1).max(2).optional(),
  productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
  idempotencyNamespace: z.string().min(1).max(200).optional(),
  excludeCompletedOpportunities: z.literal(false).optional()
}).strict());
