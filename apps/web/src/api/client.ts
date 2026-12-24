import type { Affiliate, AffiliateOffer, AnalyticsOverview, Campaign, CampaignAnalytics, CampaignOffer, Click, Commission, Content, Conversion, CreateAffiliateRequest, CreateConversionRequest, CreateCampaignRequest, CreateContentRequest, CreateOfferRequest, CreateSocialAccountRequest, CreateTrackingLinkRequest, ListResponse, MarketplaceConnectionView, MarketplaceProviderInfo, Offer, Product, RecordClickRequest, SocialAccountView, SocialOAuthStartRequest, SocialOAuthStartResponse, TrackingLink, TrackingLinkStats, UpdateCampaignRequest, ImportShopeeAffiliateFeedRequest, ImportShopeeAffiliateFeedResult, UpdateContentRequest, UpdateSocialAccountRequest } from "@affiliateos/shared";

const apiOrigin = (import.meta.env.VITE_API_URL as string | undefined)?.trim().replace(/\/$/, "") ?? "";
const url = (path: string) => `${apiOrigin}${path}`;
export const trackingRedirectUrl = (code: string): string | undefined => apiOrigin ? `${apiOrigin}/r/${encodeURIComponent(code)}` : undefined;
export const socialOAuthRedirectUri = () => new URL("/api/v1/social-accounts/oauth/callback", apiOrigin || window.location.origin).toString();
let loginPromise: Promise<void> | null = null;

async function loginWithPrompt(): Promise<void> {
  if (loginPromise) return loginPromise;
  loginPromise = (async () => {
    const token = window.prompt("AffiliateOS authentication token:");
    if (!token) throw new Error("Authentication is required.");
    await request("/api/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token })
    }, true);
  })().finally(() => { loginPromise = null; });
  return loginPromise;
}

async function request<T>(path: string, init: RequestInit = {}, skipAuthRetry = false): Promise<T> {
  const response = await fetch(url(path), { ...init, credentials: "include" });
  if (!response.ok) {
    if (response.status === 401 && !skipAuthRetry && path !== "/api/v1/auth/login") {
      await loginWithPrompt();
      return request<T>(path, init, true);
    }
    const error = (await response.json().catch(() => null)) as { message?: string; error?: string } | null;
    const requestError = new Error(error?.message ?? `Request failed: ${response.status}`);
    (requestError as Error & { status?: number; code?: string; details?: unknown }).status = response.status;
    (requestError as Error & { status?: number; code?: string; details?: unknown }).code = error?.error;
    (requestError as Error & { status?: number; code?: string; details?: unknown }).details = error;
    throw requestError;
  }
  return response.status === 204 ? (undefined as T) : response.json() as Promise<T>;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body: unknown) => request<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const patch = <T>(path: string, body: unknown) => request<T>(path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const put = <T>(path: string, body: unknown) => request<T>(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const remove = (path: string) => request<void>(path, { method: "DELETE" });

type AuthMeResponse = { authenticated: true; operatorId: string; role: string };
let authMeInFlight: Promise<AuthMeResponse> | null = null;
const getCurrentOperator = (): Promise<AuthMeResponse> => {
  if (authMeInFlight) return authMeInFlight;
  authMeInFlight = get<AuthMeResponse>("/api/v1/auth/me").finally(() => {
    authMeInFlight = null;
  });
  return authMeInFlight;
};

// Coalesce short-lived dashboard reads across panels. Never cache signed previews,
// rights/review audit histories, or mutation responses.
let productsCache: { expiresAt: number; promise: Promise<ListResponse<Product>> } | null = null;
const productPagesCache = new Map<string, { expiresAt: number; promise: Promise<CollectionPage<Product>> }>();
const invalidateProductsCache = () => {
  productsCache = null;
  productPagesCache.clear();
};
const listProducts = (): Promise<ListResponse<Product>> => {
  if (productsCache && productsCache.expiresAt > Date.now()) return productsCache.promise;
  const promise = get<ListResponse<Product>>("/api/v1/products");
  const entry = { expiresAt: Date.now() + 15_000, promise };
  productsCache = entry;
  void promise.catch(() => { if (productsCache === entry) productsCache = null; });
  return promise;
};
const listProductsPage = (path: string): Promise<CollectionPage<Product>> => {
  const cached = productPagesCache.get(path);
  if (cached && cached.expiresAt > Date.now()) {
    productPagesCache.delete(path);
    productPagesCache.set(path, cached);
    return cached.promise;
  }
  const promise = get<CollectionPage<Product>>(path);
  const entry = { expiresAt: Date.now() + 15_000, promise };
  productPagesCache.set(path, entry);
  while (productPagesCache.size > 32) {
    const oldestKey = productPagesCache.keys().next().value as string | undefined;
    if (!oldestKey || oldestKey === path) break;
    productPagesCache.delete(oldestKey);
  }
  void promise.catch(() => { if (productPagesCache.get(path) === entry) productPagesCache.delete(path); });
  return promise;
};

const productMediaAssetsCache = new Map<string, { expiresAt: number; promise: Promise<ListResponse<ProductMediaAssetView>> }>();
const invalidateProductMediaAssetsCache = (productId: string) => { productMediaAssetsCache.delete(productId); };
const listProductMediaAssets = (productId: string): Promise<ListResponse<ProductMediaAssetView>> => {
  const cached = productMediaAssetsCache.get(productId);
  if (cached && cached.expiresAt > Date.now()) {
    productMediaAssetsCache.delete(productId);
    productMediaAssetsCache.set(productId, cached);
    return cached.promise;
  }
  const promise = get<ListResponse<ProductMediaAssetView>>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets`);
  const entry = { expiresAt: Date.now() + 10_000, promise };
  productMediaAssetsCache.set(productId, entry);
  while (productMediaAssetsCache.size > 32) {
    const oldestKey = productMediaAssetsCache.keys().next().value as string | undefined;
    if (!oldestKey || oldestKey === productId) break;
    productMediaAssetsCache.delete(oldestKey);
  }
  void promise.catch(() => { if (productMediaAssetsCache.get(productId) === entry) productMediaAssetsCache.delete(productId); });
  return promise;
};

export type ProductMediaRightsBasis = "explicit_permission" | "license" | "public_domain" | "user_owned" | "platform_authorization";
export type MediaTechnicalReadinessStatus = "ready" | "review_required" | "not_ready";
export interface MediaTechnicalReadinessCheck { key: string; status: "pass" | "fail" | "unknown"; detail: string }
export interface MediaTechnicalReadinessView {
  platform: "instagram" | "tiktok"; mediaAssetId: string; status: MediaTechnicalReadinessStatus;
  checks: MediaTechnicalReadinessCheck[]; limitations: string[];
}
export interface ProductMediaAssetView {
  id: string; productId: string; kind: "image" | "video"; bucket: string; objectKey: string;
  mimeType: string; byteSize: number; width?: number | null; height?: number | null;
  durationMs?: number | null; hasAudio?: boolean | null; sha256: string; sourceUrl: string; sourcePublisher: string | null;
  sourceProvider?: string | null; sourceCandidateId?: string | null; identityStatus?: string | null; identityReviewedBy?: string | null; identityReviewedAt?: string | null; identityReviewReason?: string | null; sourceLandingPageUrl?: string | null; sourceTitle?: string | null;
  sourceCreator?: string | null; sourceCreatorUrl?: string | null; sourceLicense?: string | null; sourceLicenseVersion?: string | null; sourceLicenseUrl?: string | null;
  rightsStatus: "unverified" | "verified" | "revoked"; rightsBasis: ProductMediaRightsBasis | null;
  rightsEvidenceUrl: string | null; rightsVerifiedAt: string | null; createdAt: string;
  technicalReadiness: { instagram: MediaTechnicalReadinessView; tiktok: MediaTechnicalReadinessView };
}
export type ProductMediaRightsReviewInput =
  | { status: "verified"; rightsBasis: ProductMediaRightsBasis; rightsEvidenceUrl: string; sourcePublisher: string; reason: string }
  | { status: "revoked"; reason: string };

export interface ProductMediaCandidateView {
  id: string; productId: string; provider: string; candidateHash: string; query: string; title: string;
  mediaKind: "image" | "video"; imageUrl: string | null; videoUrl: string | null; landingPageUrl: string; creator: string | null; creatorUrl: string | null;
  license: string | null; licenseVersion: string | null; licenseUrl: string | null; sourcePublisher: string | null;
  identityScore: number; identityStatus: "strong_match" | "review_required"; identityReasons: string[];
  reviewStatus: "pending" | "approved" | "rejected"; rightsStatus: "unverified" | "verified" | "revoked";
  reviewedBy: string | null; reviewedAt: string | null; reviewReason: string | null; createdAt: string; updatedAt: string;
}
export interface ProductMediaCandidateReviewAuditView {
  id: string; candidateId: string; productId: string; actorId: string; actorRole: "admin";
  action: "approve" | "reject"; reason: string; previousStatus: "pending";
  newStatus: "approved" | "rejected"; createdAt: string;
}
export interface ProductMediaRightsAuditView {
  id: string; assetId: string; productId: string; actorId: string; actorRole: string;
  action: "verify" | "revoke"; reason: string; previousRightsStatus: string; newRightsStatus: string;
  rightsBasis: ProductMediaRightsBasis | null; rightsEvidenceUrl: string | null; sourcePublisher: string | null; createdAt: string;
}
export interface AffiliateOfferVerificationPage { data: AffiliateOfferVerification[]; nextCursor: string | null; hasMore: boolean }
export interface CollectionPage<T> { data: T[]; nextCursor: string | null; hasMore: boolean }

export interface AffiliateOfferVerification extends AffiliateOffer {
  affiliateId?: string;
  affiliateName?: string;
  affiliateAccountName?: string;
  marketplaceSlug?: string;
  productExternalId?: string;
  productName?: string;
  productUrl?: string;
}

export const api = {
  login: (token: string) => request<{ authenticated: true; operatorId: string; role: string }>("/api/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) }, true),
  logout: () => post<{ authenticated: false }>("/api/v1/auth/logout", {}),
  me: getCurrentOperator,
  affiliates: () => get<ListResponse<Affiliate>>("/api/v1/affiliates"), createAffiliate: (input: CreateAffiliateRequest) => post<Affiliate>("/api/v1/affiliates", input),
  offers: () => get<ListResponse<Offer>>("/api/v1/offers"), createOffer: (input: CreateOfferRequest) => post<Offer>("/api/v1/offers", input),
  conversions: () => get<ListResponse<Conversion>>("/api/v1/conversions"), createConversion: (input: CreateConversionRequest) => post<Conversion>("/api/v1/conversions", input), commissions: () => get<ListResponse<Commission>>("/api/v1/commissions"),
  productMediaAssets: (productId: string) => listProductMediaAssets(productId),
  generateProductAbstractIllustration: async (productId: string) => { const result = await post<{ generated: boolean; asset: ProductMediaAssetView; reason?: string }>(`/api/v1/products/${encodeURIComponent(productId)}/media-illustration-generate`, {}); invalidateProductMediaAssetsCache(productId); return result; },
  generateIllustrativeProductVideo: async (productId: string) => { const result = await post<{ generated: boolean; asset: ProductMediaAssetView; reason?: string }>(`/api/v1/products/${encodeURIComponent(productId)}/illustrative-video-generate`, {}); invalidateProductMediaAssetsCache(productId); return result; },
  uploadProductMedia: async (productId: string, kind: "image" | "video", file: File, provenance: { sourcePublisher?: string; sourceLandingPageUrl?: string; sourceLicense?: string; sourceLicenseUrl?: string } = {}) => { const asset = await request<{ id: string; productId: string; kind: "image" | "video"; rightsStatus: "unverified"; sourceProvider: "user_upload" }>(`/api/v1/products/${encodeURIComponent(productId)}/media-upload?kind=${kind}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Media-Mime-Type": file.type, ...(provenance.sourcePublisher ? { "X-Media-Source-Publisher": provenance.sourcePublisher } : {}), ...(provenance.sourceLandingPageUrl ? { "X-Media-Source-Landing-Page-Url": provenance.sourceLandingPageUrl } : {}), ...(provenance.sourceLicense ? { "X-Media-Source-License": provenance.sourceLicense } : {}), ...(provenance.sourceLicenseUrl ? { "X-Media-Source-License-Url": provenance.sourceLicenseUrl } : {}) }, body: file }); invalidateProductMediaAssetsCache(productId); return asset; },
  registerExternalProductMediaCandidate: (productId: string, input: { mediaKind: "image" | "video"; mediaUrl: string; landingPageUrl: string; title: string; sourcePublisher?: string; galleryIndex?: number }) => post<ProductMediaCandidateView>(`/api/v1/products/${encodeURIComponent(productId)}/media-candidates/external`, input),
  productMediaCandidates: (productId: string, status: "pending" | "approved" | "rejected" = "pending") => get<ListResponse<ProductMediaCandidateView>>(`/api/v1/products/${encodeURIComponent(productId)}/media-candidates?status=${encodeURIComponent(status)}`),
  reviewProductMediaCandidate: (productId: string, candidateId: string, input: { status: "approved" | "rejected"; reason: string }) => patch<ProductMediaCandidateView>(`/api/v1/products/${encodeURIComponent(productId)}/media-candidates/${encodeURIComponent(candidateId)}/review`, input),
  productMediaCandidateReviewAudits: (productId: string, candidateId: string, limit = 25) => get<ListResponse<ProductMediaCandidateReviewAuditView>>(`/api/v1/products/${encodeURIComponent(productId)}/media-candidates/${encodeURIComponent(candidateId)}/review-audits?limit=${encodeURIComponent(String(limit))}`),
  importProductMediaCandidate: async (productId: string, candidateId: string) => { const result = await post<{ asset: Omit<ProductMediaAssetView, "technicalReadiness">; alreadyImported: boolean }>(`/api/v1/products/${encodeURIComponent(productId)}/media-candidates/${encodeURIComponent(candidateId)}/import`, {}); invalidateProductMediaAssetsCache(productId); return result; },
  productMediaRightsAudits: (productId: string, assetId: string) => get<ListResponse<ProductMediaRightsAuditView>>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets/${encodeURIComponent(assetId)}/rights-audits`),
  productMediaIdentityAudits: (productId: string, assetId: string) => get<ListResponse<{ id: string; assetId: string; productId: string; actorId: string; actorRole: string; action: "verify" | "reject"; reason: string; previousIdentityStatus: string; newIdentityStatus: string; createdAt: string }>>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets/${encodeURIComponent(assetId)}/identity-audits`),
  reviewProductMediaIdentity: async (productId: string, assetId: string, input: { status: "verified" | "rejected"; reason: string }) => { const asset = await patch<ProductMediaAssetView>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets/${encodeURIComponent(assetId)}/identity-review`, input); invalidateProductMediaAssetsCache(productId); return asset; },
  productMediaPreview: (productId: string, assetId: string) => get<{ url: string; expiresInSeconds: number }>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets/${encodeURIComponent(assetId)}/preview`),
  reviewProductMediaRights: async (productId: string, assetId: string, input: ProductMediaRightsReviewInput) => { const asset = await patch<ProductMediaAssetView>(`/api/v1/products/${encodeURIComponent(productId)}/media-assets/${encodeURIComponent(assetId)}/rights`, input); invalidateProductMediaAssetsCache(productId); return asset; },
  marketplaceProviders: () => get<ListResponse<MarketplaceProviderInfo>>("/api/v1/marketplaces/providers"), marketplaceConnections: () => get<ListResponse<MarketplaceConnectionView>>("/api/v1/marketplaces"), marketplaceSetEnabled: (connectionSlug: string, enabled: boolean) => put<MarketplaceConnectionView>(`/api/v1/marketplaces/${encodeURIComponent(connectionSlug)}/enabled`, enabled ? { enabled: true, confirmation: "CONFIRM_MARKETPLACE_CONNECTION" } : { enabled: false }), products: () => listProducts(), productsPage: (input: { cursor?: string; limit?: number; query?: string } = {}) => { const params = new URLSearchParams(); if (input.cursor) params.set("cursor", input.cursor); if (input.limit !== undefined) params.set("limit", String(input.limit)); if (input.query) params.set("query", input.query); return listProductsPage(`/api/v1/products/page?${params.toString()}`); }, updateProductMedia: async (productId: string, input: { imageUrl?: string; videoUrl?: string }) => { const product = await patch<Product>(`/api/v1/products/${encodeURIComponent(productId)}/media`, input); invalidateProductsCache(); return product; }, updateProductIdentity: async (productId: string, input: { brand?: string | null; model?: string | null; sku?: string | null; variant?: string | null }) => { const product = await patch<Product>(`/api/v1/products/${encodeURIComponent(productId)}/identity`, input); invalidateProductsCache(); return product; }, affiliateOffers: () => get<ListResponse<AffiliateOffer>>("/api/v1/affiliate-offers"), affiliateOffersPage: (input: { cursor?: string; limit?: number } = {}) => { const params = new URLSearchParams(); if (input.cursor) params.set("cursor", input.cursor); if (input.limit !== undefined) params.set("limit", String(input.limit)); return get<CollectionPage<AffiliateOffer>>(`/api/v1/affiliate-offers/page?${params.toString()}`); }, affiliateOfferVerification: (input: { cursor?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (input.limit !== undefined) params.set("limit", String(input.limit));
    if (input.cursor) params.set("cursor", input.cursor);
    return get<AffiliateOfferVerificationPage>(`/api/v1/affiliate-offers/verification?${params.toString()}`);
  },
  campaigns: () => get<ListResponse<Campaign>>("/api/v1/campaigns"), campaignsPage: (input: { cursor?: string; limit?: number } = {}) => get<CollectionPage<Campaign>>(`/api/v1/campaigns/page?${new URLSearchParams({ ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.limit ? { limit: String(input.limit) } : {}) }).toString()}`), campaign: (campaignId: string) => get<Campaign>(`/api/v1/campaigns/${campaignId}`), createCampaign: (input: CreateCampaignRequest) => post<Campaign>("/api/v1/campaigns", input), updateCampaign: (campaignId: string, input: UpdateCampaignRequest) => patch<Campaign>(`/api/v1/campaigns/${campaignId}`, input),
  campaignOffers: (campaignId: string) => get<ListResponse<CampaignOffer>>(`/api/v1/campaigns/${campaignId}/offers`), attachCampaignOffer: (campaignId: string, affiliateOfferId: string) => post<CampaignOffer>(`/api/v1/campaigns/${campaignId}/offers/${affiliateOfferId}`, {}), detachCampaignOffer: (campaignId: string, affiliateOfferId: string) => remove(`/api/v1/campaigns/${campaignId}/offers/${affiliateOfferId}`),
  trackingLinksPage: (input: { cursor?: string; limit?: number; campaignId?: string } = {}) => get<ListResponse<TrackingLink> & { nextCursor?: string; hasMore: boolean }>(`/api/v1/tracking-links/page?${new URLSearchParams({ ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.campaignId ? { campaignId: input.campaignId } : {}) }).toString()}`), trackingLinkStatsBatch: (ids: string[]) => post<ListResponse<TrackingLinkStats>>("/api/v1/tracking-links/stats-batch", { ids }), trackingLinks: (campaignId?: string) => get<ListResponse<TrackingLink>>(campaignId ? `/api/v1/tracking-links?campaignId=${encodeURIComponent(campaignId)}` : "/api/v1/tracking-links"), createTrackingLink: (input: CreateTrackingLinkRequest) => post<TrackingLink>("/api/v1/tracking-links", input), recordClick: (trackingLinkId: string, input: RecordClickRequest = {}) => post<Click>(`/api/v1/tracking-links/${trackingLinkId}/clicks`, input), trackingLinkStats: (trackingLinkId: string) => get<TrackingLinkStats>(`/api/v1/tracking-links/${trackingLinkId}/stats`),
  analyticsOverview: () => get<AnalyticsOverview>("/api/v1/analytics/overview"),
  autonomousStatus: () => get<{ running: boolean; active: boolean; lastStartedAt?: string; lastCompletedAt?: string; lastResult?: unknown; lastError?: string }>("/api/v1/autonomous/status"),
  autonomousRuns: (limit = 50) => get<ListResponse<{ id: string; idempotencyKey: string; productId: string; offerId: string; status: "accepted" | "processing" | "completed" | "failed"; attemptCount: number; campaignId?: string; lastError?: string; nextAttemptAt?: string; updatedAt: string }>>(`/api/v1/autonomous/runs?limit=${encodeURIComponent(String(limit))}`),
  autonomousDecisionAudits: (limit = 100) => get<ListResponse<{ auditId: string; cycleId: string; productId: string; marketplaceId: string; selected: boolean; selectionMode?: "exploration" | "exploitation"; score: number; policy: Record<string, unknown>; reasons: string[]; category?: string; audienceSegments?: string[]; createdAt: string; outcome?: { offerId?: string; status: "completed" | "failed"; campaignId?: string; error?: string; observedAt: string; analytics?: { clickCount: number; attributedConversionCount: number; attributedRevenueCents: number; attributedCommissionCents: number; conversionRate: number } } }>>(`/api/v1/autonomous/decision-audits?limit=${encodeURIComponent(String(limit))}`),
  runAutonomousCycle: () => post<{ status: string; result?: unknown; error?: string }>("/api/v1/autonomous/cycles/run", {}), campaignAnalytics: (campaignId: string) => get<CampaignAnalytics>(`/api/v1/analytics/campaigns/${campaignId}`),
  publicationJobs: () => get<ListResponse<import("@affiliateos/shared").PublicationJob>>("/api/v1/publication-jobs"),
  pendingPublicationJobsPage: (input: { cursor?: string; limit?: number } = {}) => get<CollectionPage<import("@affiliateos/shared").PublicationJob>>(`/api/v1/publication-jobs/pending-approval/page?${new URLSearchParams({ ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.limit ? { limit: String(input.limit) } : {}) }).toString()}`),
  publicationJob: (jobId: string) => get<import("@affiliateos/shared").PublicationJobDetail>(`/api/v1/publication-jobs/${encodeURIComponent(jobId)}`),
  confirmPublicationJob: (jobId: string, approval: import("@affiliateos/shared").TikTokPublicationApproval) => post<import("@affiliateos/shared").PublicationJob>(`/api/v1/publication-jobs/${encodeURIComponent(jobId)}/confirm`, approval),
  tiktokCreatorInfo: (socialAccountId: string) => get<{ creatorNickname?: string; privacyLevelOptions: string[]; commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxVideoPostDurationSec?: number }>(`/api/v1/social-accounts/${encodeURIComponent(socialAccountId)}/tiktok/creator-info`),
  instagramStoryHandoff: (contentId: string) => get<{ contentId: string; mode: "manual_link_sticker"; manualLinkStickerRequired: true; apiCanAttachLinkSticker: false; media: { assetId?: string; kind?: "image" | "video"; imageAssetId?: string; videoAssetId?: string; widthPx?: number; heightPx?: number; readyForStoryAspectRatio: boolean; attachedImageCount: number; attachedVideoCount: number }; products: Array<{ productId: string; affiliateOfferId?: string; linkStatus: "missing_offer" | "unavailable" | "tracking_link_missing" | "ready"; trackingPath?: string }> }>(`/api/v1/content/${encodeURIComponent(contentId)}/story/handoff`),
  instagramStoryManualConfirmation: (contentId: string) => get<{ status: "user_confirmed"; verification: "not_verified_by_instagram"; confirmation: { contentId: string; confirmedAt: string; source: "manual_operator"; externalStoryId?: string } } | null>(`/api/v1/content/${encodeURIComponent(contentId)}/story/manual-confirmation`), confirmInstagramStoryManualPublication: (contentId: string, externalStoryId?: string) => post<{ status: "user_confirmed"; verification: "not_verified_by_instagram"; confirmation: { contentId: string; confirmedAt: string; source: "manual_operator"; externalStoryId?: string } }>(`/api/v1/content/${encodeURIComponent(contentId)}/story/manual-confirmation`, externalStoryId ? { externalStoryId } : {}),
  contentPage: (input: { cursor?: string; limit?: number; campaignId?: string } = {}) => get<ListResponse<Content> & { nextCursor?: string; hasMore: boolean }>(`/api/v1/content/page?${new URLSearchParams({ ...(input.cursor ? { cursor: input.cursor } : {}), ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.campaignId ? { campaignId: input.campaignId } : {}) }).toString()}`), content: (campaignId?: string) => get<ListResponse<Content>>(campaignId ? `/api/v1/content?campaignId=${encodeURIComponent(campaignId)}` : "/api/v1/content"), createContent: (input: CreateContentRequest) => post<Content>("/api/v1/content", input), getContent: (contentId: string) => get<Content>(`/api/v1/content/${contentId}`), updateContent: (contentId: string, input: UpdateContentRequest) => patch<Content>(`/api/v1/content/${contentId}`, input),
  attachProductMedia: (contentId: string, kinds: Array<"image" | "video">) => post<{ content: Content; attachedMediaAssetIds: string[] }>(`/api/v1/content/${encodeURIComponent(contentId)}/product-media`, { kinds }),
  uploadMedia: (contentId: string, kind: "image" | "thumbnail" | "video", file: File) => request<{ id: string; contentId: string; kind: string; mimeType: string; byteSize: number }>(`/api/v1/content/media-upload?contentId=${encodeURIComponent(contentId)}&kind=${encodeURIComponent(kind)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Media-Mime-Type": file.type }, body: file }),
  socialAccounts: () => get<ListResponse<SocialAccountView>>("/api/v1/social-accounts"), socialAccount: (socialAccountId: string) => get<SocialAccountView>(`/api/v1/social-accounts/${socialAccountId}`), createSocialAccount: (input: CreateSocialAccountRequest) => post<SocialAccountView>("/api/v1/social-accounts", input), updateSocialAccount: (socialAccountId: string, input: UpdateSocialAccountRequest) => patch<SocialAccountView>(`/api/v1/social-accounts/${socialAccountId}`, input), startSocialOAuth: (input: SocialOAuthStartRequest) => post<SocialOAuthStartResponse>("/api/v1/social-accounts/oauth/start", input), publisherReadiness: () => get<ListResponse<{ platform: string; status: string; reason?: string }>>("/api/v1/publishers/readiness"), createMarketplaceConnection: (input: { name: string; slug: string; providerSlug: string; credentialReference?: string; configuration?: Record<string, unknown> }) => post<MarketplaceConnectionView>("/api/v1/marketplaces", input), importShopeeAffiliateFeed: async (input: ImportShopeeAffiliateFeedRequest) => { const result = await post<ImportShopeeAffiliateFeedResult>("/api/v1/marketplaces/shopee-affiliate-feed/import", input); invalidateProductsCache(); return result; }, importShopeeAffiliateCsv: async (input: { affiliateId: string; csv: string; sourceReference?: string }) => { const result = await post<ImportShopeeAffiliateFeedResult>("/api/v1/marketplaces/shopee-affiliate-feed/import-csv", input); invalidateProductsCache(); return result; }, marketplaceTest: (slug: string) => post<MarketplaceConnectionView>(`/api/v1/marketplaces/${encodeURIComponent(slug)}/test`, {}), bindMarketplaceAffiliate: (slug: string, affiliateId: string) => put<unknown>(`/api/v1/marketplaces/${encodeURIComponent(slug)}/affiliate-account`, { affiliateId }), discoverMarketplaceProducts: async (slug: string) => { const result = await post<ListResponse<Product>>(`/api/v1/marketplaces/${encodeURIComponent(slug)}/products/discover`, {}); invalidateProductsCache(); return result; }
};