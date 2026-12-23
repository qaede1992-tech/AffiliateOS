import type { ContentPlatform, Product } from "@affiliateos/shared";
import { extractProductMediaCandidates, type ProductMediaCandidate } from "./product-media-discovery.js";
import { fetchPublicHttps } from "./public-https-fetch.js";
import type { ProductMediaAsset, ProductMediaIngestionPolicy, ProductMediaIngestionResult } from "./product-media-ingestion.js";
import { ProductMediaIngestionService } from "./product-media-ingestion.js";
import type { ProductMediaAssetRepository } from "./product-media-ingestion.js";
import type { ProductMediaStorageClient } from "./supabase-storage.js";
import { ProductPromoVideoRenderer, type ProductPromoVideoRenderResult } from "./product-promo-video-renderer.js";
import { hasCurrentVerifiedRights, hasShopeePublicListingAutoPublishEligibility, hasSnapshotBoundProductIdentity } from "./product-media-publication-rights.js";
import { evaluateProductMediaAssetReadiness } from "./media-readiness-evaluator.js";
import { createHash, randomUUID } from "node:crypto";
import { buildProductMediaSearchQuery, getOpenverseHttpFailureDetails, searchOpenverseProductMedia, type ProductMediaCatalogCandidate, type ProductMediaCatalogSearchOptions } from "./product-media-catalog-search.js";
import { buildWikimediaCommonsQueries, searchWikimediaCommonsProductMedia } from "./product-media-wikimedia-search.js";
import { searchShopeeImageCandidates } from "./shopee-image-search.js";
import { assertOpenverseAvailable, recordOpenverseFailure, recordOpenverseSuccess } from "./openverse-provider-circuit.js";
import { MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE, type ProductMediaCandidateRepository } from "./product-media-candidate.js";
import type { ProductMediaDiscoveryAttemptRepository, ProductMediaDiscoveryOutcome } from "./product-media-discovery-attempt.js";
import type { ExternalProductMediaCandidateService } from "./external-product-media-candidate.js";
import type { ProductMediaProviderCooldownRepository } from "./product-media-provider-cooldown.js";

export interface ProductMediaDiscoveryPolicy extends ProductMediaIngestionPolicy {
  maxProductPageBytes?: number;
  maxCandidates?: number;
  /** Explicit opt-in for bounded extraction from public Shopee product pages. */
  shopeePublicPageDiscoveryEnabled?: boolean;
  /** Allow only explicitly tagged Shopee page media through the rights gate after identity review. */
  shopeeScrapedMediaAutoPublishEnabled?: boolean;
}

export interface ProductMediaDiscoveryResult extends ProductMediaIngestionResult {
  productId: string;
  pageFetched: boolean;
  hasVideo: boolean;
  candidatesFound?: number;
}

const safeErrorType = (error: unknown): string =>
  error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
    ? error.name
    : "UnknownError";

/** Category-level similarity is not enough to put an asset into the human review queue. */
export const isReviewableProductMediaCandidate = (
  candidate: Pick<ProductMediaCatalogCandidate, "identityScore" | "identityStatus">
): boolean =>
  candidate.identityStatus !== "rejected" &&
  candidate.identityScore >= MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE;

const isLipstickOrganizerName = (name: string | null | undefined): boolean =>
  Boolean(name && /\b(?:rak|holder|organizer|organiser|stand|storage|tray)\b.{0,40}\b(?:lipstick|makeup|cosmetic)\b|\b(?:lipstick|makeup|cosmetic)\b.{0,40}\b(?:rak|holder|organizer|organiser|stand|storage|tray)\b/i.test(name));

const isStorageRackName = (name: string | null | undefined): boolean =>
  Boolean(name && /\b(?:rak\s+(?:susun|penyimpanan)|storage\s+rack|troli\s+plastik)\b|\b(?:organizer|organiser)\b.{0,40}\b(?:rak|rack|shelf|storage|troli)\b|\b(?:rak|rack|shelf|storage|troli)\b.{0,40}\b(?:organizer|organiser)\b/i.test(name));

const hasRecognizedProductCategoryInName = (name: string | null | undefined): boolean => {
  if (!name?.trim()) return false;
  const tokens = new Set(name.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/).filter(Boolean));
  // Keep the fallback allow-list narrow: "organizer" alone is deliberately
  // insufficient; storage-rack wording must identify the product class.
  return isLipstickOrganizerName(name) || isStorageRackName(name) ||
    ["crisper", "tray", "basket", "air", "fryer"].some((token) => tokens.has(token));
};

export const getProductMediaDiscoveryStrategyVersion = (
  name: string | null | undefined
): string | null =>
  isLipstickOrganizerName(name) ? "wikimedia-lipstick-organizer-v4"
    : isStorageRackName(name) ? "wikimedia-storage-rack-v7"
      : hasRecognizedProductCategoryInName(name) ? "wikimedia-name-category-v3" : null;

export const shouldSearchWikimediaVideoFallback = (
  candidates: ProductMediaCatalogCandidate[],
  identity: { name?: string | null; category?: string | null; model?: string | null; sku?: string | null }
): boolean =>
  // One Commons fallback is permitted after empty Openverse results when either
  // structured category or a tightly recognized product-type term is present.
  // Generic names remain single-provider to protect shared-pool egress.
  (candidates.length === 0 && (
    Boolean(identity.category?.trim()) || hasRecognizedProductCategoryInName(identity.name)
  )) ||
  (Boolean(identity.model?.trim() || identity.sku?.trim()) &&
    !candidates.some((candidate) => candidate.mediaKind === "video"));

/** Merge provider results without duplicate landing pages; prefer video leads. */
export const mergeWikimediaVideoFallbackCandidates = (
  primary: ProductMediaCatalogCandidate[],
  fallback: ProductMediaCatalogCandidate[],
  maxResults = 10
): ProductMediaCatalogCandidate[] => {
  const byLandingPage = new Map<string, ProductMediaCatalogCandidate>();
  for (const candidate of [...primary, ...fallback]) {
    if (!byLandingPage.has(candidate.landingPageUrl)) {
      byLandingPage.set(candidate.landingPageUrl, candidate);
    }
  }
  return [...byLandingPage.values()]
    .sort((left, right) =>
      Number(right.mediaKind === "video") - Number(left.mediaKind === "video") ||
      right.identityScore - left.identityScore
    )
    .slice(0, maxResults);
};

const isShopeeHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "shopee.co.id" || host.endsWith(".shopee.co.id") ||
    host === "shopee.com" || host.endsWith(".shopee.com");
};

const isShopeePublicPageAccessChallenge = (html: string): boolean => {
  const normalized = html.toLowerCase();
  const hasCaptchaMarker = /\b(?:captcha|hcaptcha|recaptcha)\b/.test(normalized);
  const hasVerificationMarker = /\b(?:verify|verification|security check)\b/.test(normalized);
  const hasChallengeFrame = /<iframe\b/.test(normalized);
  return hasCaptchaMarker && hasVerificationMarker && hasChallengeFrame;
};

const isShopeeOwnedMediaHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return isShopeeHost(host) || host === "susercontent.com" || host.endsWith(".susercontent.com") ||
    host === "shopeeusercontent.com" || host.endsWith(".shopeeusercontent.com");
};

const getShopeeCsvMediaImport = (
  product: Product,
  kind: "image" | "video"
): { provider: "shopee-affiliate-csv"; sourceReference?: string; importedAt: string } | undefined => {
  const mediaImport = product.discoverySignals?.mediaImport as Record<string, unknown> | undefined;
  const imported = mediaImport?.[kind] as Record<string, unknown> | undefined;
  if (imported?.source !== "shopee-affiliate-csv" ||
      typeof imported.importedAt !== "string" ||
      !Number.isFinite(Date.parse(imported.importedAt))) return undefined;
  const sourceReference = typeof imported.sourceReference === "string" && imported.sourceReference.trim()
    ? imported.sourceReference.trim().slice(0, 200)
    : undefined;
  return {
    provider: "shopee-affiliate-csv",
    ...(sourceReference ? { sourceReference } : {}),
    importedAt: imported.importedAt
  };
};

const hasUsableExplicitMediaUrl = (product: Product): boolean =>
  ([
    { kind: "image" as const, value: product.imageUrl },
    { kind: "video" as const, value: product.videoUrl }
  ]).some(({ kind, value }) => {
    if (!value?.trim()) return false;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password) return false;
      if (!isShopeeOwnedMediaHost(url.hostname)) return true;

      // Matching CSV field provenance makes approved public Shopee CDN media
      // an explicit source, avoiding redundant page and external-catalog discovery.
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      const approvedShopeeCdn = host === "susercontent.com" || host.endsWith(".susercontent.com") ||
        host === "shopeeusercontent.com" || host.endsWith(".shopeeusercontent.com");
      return approvedShopeeCdn && Boolean(getShopeeCsvMediaImport(product, kind));
    } catch {
      return false;
    }
  });

/**
 * Discovers public product media only after the caller has selected a candidate
 * using non-media affiliate criteria. It does not bypass login, CAPTCHA, or bot
 * protections. Public Shopee product-page extraction is an explicit, opt-in runtime
 * feature flag; it is disabled by default and uses bounded, host-allow-listed fetches.
 */
export class ProductMediaDiscoveryRunner {
  private readonly ingestion: ProductMediaIngestionService;
  private readonly bucketName: string;
  private readonly promoVideoRenderer: ProductPromoVideoRenderer;
  private shopeePublicPageChallengeCooldownUntil = 0;
  private braveImageSearchCooldownUntil = 0;

  constructor(
    storage: ProductMediaStorageClient,
    private readonly assets: ProductMediaAssetRepository,
    private readonly policy: ProductMediaDiscoveryPolicy,
    private readonly fetcher: typeof fetchPublicHttps = fetchPublicHttps,
    private readonly catalogCandidates?: ProductMediaCandidateRepository,
    private readonly catalogSearchOptions: ProductMediaCatalogSearchOptions = {},
    private readonly discoveryAttempts?: ProductMediaDiscoveryAttemptRepository,
    private readonly wikimediaFetchImpl: typeof fetch = fetch,
    private readonly externalCandidateIntake?: ExternalProductMediaCandidateService,
    private readonly providerCooldowns?: ProductMediaProviderCooldownRepository
  ) {
    this.bucketName = storage.bucketName;
    this.ingestion = new ProductMediaIngestionService(storage, assets, policy, fetcher);
    this.promoVideoRenderer = new ProductPromoVideoRenderer(storage, assets, {
      maxInputBytes: policy.maxImageBytes,
      maxOutputBytes: policy.maxVideoBytes
    });
  }

  async generatePromoVideo(product: Product): Promise<ProductPromoVideoRenderResult> {
    return this.promoVideoRenderer.render(product);
  }

  private async getCurrentIdentityHashes(productIds: string[]): Promise<Map<string, string>> {
    if (!this.assets.getCurrentProductIdentitySnapshots || productIds.length === 0) return new Map();
    const snapshots = await this.assets.getCurrentProductIdentitySnapshots(productIds);
    return new Map(snapshots.map((item) => [item.productId, item.hash]));
  }

  private hasCurrentVerifiedIdentity(
    asset: ProductMediaAsset,
    hashes: Map<string, string>,
    allowShopeePublicPageMedia = false
  ): boolean {
    const currentHash = hashes.get(asset.productId);
    const rightsEligible = hasCurrentVerifiedRights(asset) ||
      (allowShopeePublicPageMedia && hasShopeePublicListingAutoPublishEligibility(asset));
    return rightsEligible && hasSnapshotBoundProductIdentity(asset) &&
      Boolean(currentHash) && currentHash === asset.productIdentitySnapshotHash;
  }

  async hasStoredVideo(productId: string): Promise<boolean> {
    return (await this.assets.listByProduct(productId)).some((asset) => asset.bucket === this.bucketName && asset.kind === "video");
  }

  /**
   * Reads product media rows once and derives all autonomous publication
   * gates/readiness signals from the same persisted snapshot.
   */
  async getPublicationReadinessSnapshot(
    productIds: string[],
    platforms: ContentPlatform[] = ["instagram", "tiktok"]
  ): Promise<{
    publishableMediaProductIds: string[];
    publishableVideoProductIds: string[];
    storedVideoProductIds: string[];
    mediaReadinessScores: Record<string, number>;
  }> {
    const uniqueProductIds = [...new Set(productIds)];
    const mediaReadinessScores: Record<string, number> = {};
    if (uniqueProductIds.length === 0) {
      return {
        publishableMediaProductIds: [],
        publishableVideoProductIds: [],
        storedVideoProductIds: [],
        mediaReadinessScores
      };
    }

    const assets = this.assets.listByProducts
      ? await this.assets.listByProducts(uniqueProductIds)
      : (await Promise.all(uniqueProductIds.map((productId) => this.assets.listByProduct(productId)))).flat();
    const currentIdentityHashes = await this.getCurrentIdentityHashes(uniqueProductIds);
    const uniquePlatforms = [...new Set(platforms.filter((platform) => platform === "instagram" || platform === "tiktok"))];
    // The unverified-rights exception is deliberately Instagram-only. If a
    // cycle targets TikTok or multiple platforms, keep the existing verified-rights gate.
    const allowShopeePublicPageMedia = this.policy.shopeeScrapedMediaAutoPublishEnabled === true &&
      uniquePlatforms.length === 1 && uniquePlatforms[0] === "instagram";
    const publishableMedia = new Set<string>();
    const publishableVideos = new Set<string>();
    const storedVideos = new Set<string>();

    for (const asset of assets) {
      if (!uniqueProductIds.includes(asset.productId) || asset.bucket !== this.bucketName) continue;
      const verified = this.hasCurrentVerifiedIdentity(asset, currentIdentityHashes, allowShopeePublicPageMedia);
      if ((asset.kind === "image" || asset.kind === "video") && verified) {
        publishableMedia.add(asset.productId);
      }
      if (asset.kind === "video") {
        storedVideos.add(asset.productId);
        if (verified) publishableVideos.add(asset.productId);
      }
    }

    for (const productId of uniqueProductIds) {
      const verifiedAssets = assets.filter((asset) =>
        asset.productId === productId &&
        asset.bucket === this.bucketName &&
        (asset.kind === "image" || asset.kind === "video") &&
        this.hasCurrentVerifiedIdentity(asset, currentIdentityHashes, allowShopeePublicPageMedia)
      );
      if (verifiedAssets.length === 0 || uniquePlatforms.length === 0) {
        mediaReadinessScores[productId] = 0;
        continue;
      }
      const platformScores = uniquePlatforms.map((platform) => {
        const assetScores = verifiedAssets.map((asset) => {
          const readiness = evaluateProductMediaAssetReadiness(platform, asset);
          if (readiness.checks.length === 0) return 0;
          const points = readiness.checks.reduce((sum, item) =>
            sum + (item.status === "pass" ? 1 : item.status === "unknown" ? 0.35 : 0), 0);
          return (points / readiness.checks.length) * 100;
        });
        return Math.max(...assetScores);
      });
      mediaReadinessScores[productId] = Math.round(
        (platformScores.reduce((sum, score) => sum + score, 0) / platformScores.length) * 100
      ) / 100;
    }

    return {
      publishableMediaProductIds: uniqueProductIds.filter((id) => publishableMedia.has(id)),
      publishableVideoProductIds: uniqueProductIds.filter((id) => publishableVideos.has(id)),
      storedVideoProductIds: uniqueProductIds.filter((id) => storedVideos.has(id)),
      mediaReadinessScores
    };
  }

  async listPublishableMediaProductIds(productIds: string[]): Promise<string[]> {
    const uniqueProductIds = [...new Set(productIds)];
    if (uniqueProductIds.length === 0) return [];
    const assets = this.assets.listByProducts
      ? await this.assets.listByProducts(uniqueProductIds)
      : (await Promise.all(uniqueProductIds.map((productId) => this.assets.listByProduct(productId)))).flat();
    const currentIdentityHashes = await this.getCurrentIdentityHashes(uniqueProductIds);
    const ids = new Set(assets.filter((asset) =>
      asset.bucket === this.bucketName &&
      (asset.kind === "image" || asset.kind === "video") &&
      this.hasCurrentVerifiedIdentity(asset, currentIdentityHashes)
    ).map((asset) => asset.productId));
    return uniqueProductIds.filter((productId) => ids.has(productId));
  }

  /**
   * Produces a conservative 0-100 technical-readiness score from currently
   * rights-verified, persisted assets. Unknown checks receive partial credit,
   * never a pass; no verified asset yields zero.
   */
  async listMediaReadinessScores(
    productIds: string[],
    platforms: ContentPlatform[] = ["instagram", "tiktok"]
  ): Promise<Record<string, number>> {
    const uniqueProductIds = [...new Set(productIds)];
    const uniquePlatforms = [...new Set(platforms.filter((platform) => platform === "instagram" || platform === "tiktok"))];
    const result: Record<string, number> = {};
    if (uniqueProductIds.length === 0) return result;
    const assets = this.assets.listByProducts
      ? await this.assets.listByProducts(uniqueProductIds)
      : (await Promise.all(uniqueProductIds.map((productId) => this.assets.listByProduct(productId)))).flat();
    const currentIdentityHashes = await this.getCurrentIdentityHashes(uniqueProductIds);
    for (const productId of uniqueProductIds) {
      const verified = assets.filter((asset) =>
        asset.productId === productId &&
        asset.bucket === this.bucketName &&
        (asset.kind === "image" || asset.kind === "video") &&
        this.hasCurrentVerifiedIdentity(asset, currentIdentityHashes)
      );
      if (verified.length === 0 || uniquePlatforms.length === 0) {
        result[productId] = 0;
        continue;
      }
      const platformScores = uniquePlatforms.map((platform) => {
        const assetScores = verified.map((asset) => {
          const readiness = evaluateProductMediaAssetReadiness(platform, asset);
          if (readiness.checks.length === 0) return 0;
          const points = readiness.checks.reduce((sum, item) =>
            sum + (item.status === "pass" ? 1 : item.status === "unknown" ? 0.35 : 0), 0);
          return (points / readiness.checks.length) * 100;
        });
        return Math.max(...assetScores);
      });
      result[productId] = Math.round((platformScores.reduce((sum, score) => sum + score, 0) / platformScores.length) * 100) / 100;
    }
    return result;
  }

  async listVideoProductIds(productIds: string[]): Promise<string[]> {
    return this.listProductIdsWithVideo(productIds, false);
  }

  async listPublishableVideoProductIds(productIds: string[]): Promise<string[]> {
    return this.listProductIdsWithVideo(productIds, true);
  }

  private async listProductIdsWithVideo(productIds: string[], requireVerifiedRights: boolean): Promise<string[]> {
    const uniqueProductIds = [...new Set(productIds)];
    if (uniqueProductIds.length === 0) return [];

    const assets = this.assets.listByProducts
      ? await this.assets.listByProducts(uniqueProductIds)
      : (await Promise.all(uniqueProductIds.map((productId) => this.assets.listByProduct(productId)))).flat();
    const currentIdentityHashes = await this.getCurrentIdentityHashes(uniqueProductIds);
    const productIdsWithVideo = new Set(assets.filter((asset) =>
      asset.bucket === this.bucketName &&
      asset.kind === "video" &&
      (!requireVerifiedRights || this.hasCurrentVerifiedIdentity(asset, currentIdentityHashes))
    ).map((asset) => asset.productId));
    return uniqueProductIds.filter((productId) => productIdsWithVideo.has(productId));
  }


  private async isProviderCooldownActive(providerKey: string, url: string, skipped: Array<{ url: string; reason: string }>): Promise<boolean> {
    if (!this.providerCooldowns) return false;
    try {
      const active = await this.providerCooldowns.findActive(providerKey, new Date().toISOString());
      if (!active) return false;
      skipped.push({ url, reason: `${providerKey}_provider_cooldown_active_until_${active.pausedUntil}` });
      return true;
    } catch (error) {
      // Fail closed: a cooldown read failure must not trigger another external request.
      skipped.push({ url, reason: `${providerKey}_provider_cooldown_state_unavailable` });
      console.warn(JSON.stringify({
        event: "product_media_provider_cooldown_read_failed",
        provider: providerKey,
        errorType: safeErrorType(error)
      }));
      return true;
    }
  }

  private async pauseProvider(providerKey: string, reason: string, durationMs: number): Promise<void> {
    if (!this.providerCooldowns) return;
    const now = new Date();
    try {
      await this.providerCooldowns.pause({
        providerKey,
        reason,
        pausedUntil: new Date(now.getTime() + durationMs).toISOString(),
        now: now.toISOString()
      });
    } catch (error) {
      // Keep the process-local guard active even if persistent state cannot be written.
      console.error(JSON.stringify({
        event: "product_media_provider_cooldown_write_failed",
        provider: providerKey,
        errorType: safeErrorType(error)
      }));
    }
  }

  async discover(product: Product, nonMediaEligibilityPassed: boolean): Promise<ProductMediaDiscoveryResult> {
    const skipped: Array<{ url: string; reason: string }> = [];
    if (!nonMediaEligibilityPassed) {
      throw new Error("Product must pass non-media affiliate eligibility before discovery.");
    }
    const existing = await this.assets.listByProduct(product.id);
    const hasVerifiedExistingVideo = existing.some((asset) =>
      asset.bucket === this.bucketName && asset.kind === "video" && hasCurrentVerifiedRights(asset)
    );
    let currentIdentityHash: string | undefined;
    if (hasVerifiedExistingVideo && this.assets.getCurrentProductIdentitySnapshot) {
      try {
        currentIdentityHash = (await this.assets.getCurrentProductIdentitySnapshot(product.id))?.hash;
      } catch {
        // A failed identity read must not let a stale asset suppress discovery.
      }
    }
    if (currentIdentityHash && existing.some((asset) =>
      asset.bucket === this.bucketName &&
      asset.kind === "video" &&
      hasCurrentVerifiedRights(asset) &&
      hasSnapshotBoundProductIdentity(asset) &&
      asset.productIdentitySnapshotHash === currentIdentityHash
    )) {
      return { productId: product.id, pageFetched: false, hasVideo: true, stored: existing, skipped };
    }
    let pageUrl: URL;
    try { pageUrl = new URL(product.productUrl); } catch {
      return { productId: product.id, pageFetched: false, hasVideo: false, stored: existing, skipped: [{ url: product.productUrl, reason: "Product page URL is invalid." }] };
    }
    if (pageUrl.protocol !== "https:" || pageUrl.username || pageUrl.password) {
      return { productId: product.id, pageFetched: false, hasVideo: false, stored: existing, skipped: [{ url: product.productUrl, reason: "Product page must be a credential-free HTTPS URL." }] };
    }

    // Public Shopee page extraction is opt-in and limited to bounded, public HTTPS
    // fetches. It does not bypass login, CAPTCHA, or other access controls.
    if (isShopeeHost(pageUrl.hostname)) {
      const publicPageDiscoveryEnabled = this.policy.shopeePublicPageDiscoveryEnabled === true;
      const hasExplicitMedia = hasUsableExplicitMediaUrl(product);
      if (!publicPageDiscoveryEnabled) skipped.push({ url: pageUrl.toString(), reason: "Shopee product-page media extraction is disabled by configuration." });
      else if (hasExplicitMedia) skipped.push({ url: pageUrl.toString(), reason: "Shopee product-page fetch skipped because an explicit, provenance-attributed media URL is already available." });
      let shopeePublicPageFetched = false;

      if (publicPageDiscoveryEnabled && !hasExplicitMedia) {
      // Try a bounded fetch of the public product page before external catalog
      // discovery. No session cookies, script execution, or access-control bypass.
      const publicPageFingerprint = createHash("sha256").update(JSON.stringify({
        productId: product.id, productUrl: pageUrl.toString(),
        name: product.name.trim(), imageUrl: product.imageUrl ?? "", videoUrl: product.videoUrl ?? "",
      })).digest("hex");
      let publicPageLeaseUntil: string | undefined;
      let publicPageClaimed = false;
      if (this.discoveryAttempts) {
        const now = new Date();
        publicPageLeaseUntil = new Date(now.getTime() + 15 * 60_000).toISOString();
        try {
          publicPageClaimed = await this.discoveryAttempts.claim({
            productId: product.id, fingerprint: publicPageFingerprint,
            now: now.toISOString(), leaseUntil: publicPageLeaseUntil
          });
        } catch {
          skipped.push({ url: pageUrl.toString(), reason: "shopee_public_page_cooldown_unavailable" });
        }
      }
      const completePublicPageAttempt = async (outcome: ProductMediaDiscoveryOutcome): Promise<void> => {
        if (!this.discoveryAttempts || !publicPageLeaseUntil || !publicPageClaimed) return;
        const now = new Date();
        const cooldownMs = outcome === "success" ? 7 * 24 * 60 * 60_000
          : outcome === "no_results" ? 24 * 60 * 60_000 : 30 * 60_000;
        try {
          await this.discoveryAttempts.complete({
            productId: product.id, fingerprint: publicPageFingerprint,
            leaseUntil: publicPageLeaseUntil, outcome, now: now.toISOString(),
            nextRetryAt: new Date(now.getTime() + cooldownMs).toISOString()
          });
        } catch (error) {
          console.warn(JSON.stringify({
            event: "shopee_public_media_cooldown_complete_failed",
            productId: product.id, errorType: safeErrorType(error)
          }));
        }
      };
      const shopeeProviderPaused = await this.isProviderCooldownActive("shopee_public_listing", pageUrl.toString(), skipped);
      if (shopeeProviderPaused || this.shopeePublicPageChallengeCooldownUntil > Date.now()) {
        skipped.push({ url: pageUrl.toString(), reason: "shopee_public_page_host_challenge_cooldown_active" });
        await completePublicPageAttempt("no_results");
      } else if (!this.discoveryAttempts || publicPageClaimed) {
        try {
          const page = await this.fetcher(pageUrl.toString(), {
            maxBytes: this.policy.maxProductPageBytes ?? 2_000_000,
            timeoutMs: this.policy.timeoutMs,
            maxRedirects: this.policy.maxRedirects,
            allowedHosts: ["shopee.co.id", "shopee.com"]
          });
          shopeePublicPageFetched = true;
          const contentType = String(page.headers["content-type"] ?? "").toLowerCase();
          const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml+xml") || !contentType;
          if (isHtml) {
            const html = new TextDecoder().decode(page.bytes);
            const accessChallenge = isShopeePublicPageAccessChallenge(html);
            const extracted = accessChallenge ? [] : extractProductMediaCandidates(html, {
              pageUrl: page.url, maxCandidates: Math.min(this.policy.maxCandidates ?? 30, 100)
            });
            // Emit bounded diagnostics only: never log page HTML, candidate URLs,
            // query strings, or product content. These fields distinguish an empty
            // parser result from a non-HTML or unexpectedly small response.
            const sourceCounts = extracted.reduce<Record<string, number>>((counts, candidate) => {
              counts[candidate.source] = (counts[candidate.source] ?? 0) + 1;
              return counts;
            }, {});
            console.info(JSON.stringify({
              event: "shopee_public_page_extraction_diagnostics",
              productId: product.id,
              status: page.status,
              contentType: contentType.slice(0, 80) || "unknown",
              responseBytes: page.bytes.byteLength,
              accessChallenge,
              extractedCount: extracted.length,
              sourceCounts
            }));
            if (accessChallenge) {
              // A challenge is host-wide, not product-specific. Stop fetching other
              // Shopee pages in this process for 24 hours; keep independent catalog
              // providers available and never attempt to solve or bypass the challenge.
              this.shopeePublicPageChallengeCooldownUntil = Math.max(
                this.shopeePublicPageChallengeCooldownUntil,
                Date.now() + 24 * 60 * 60_000
              );
              await this.pauseProvider("shopee_public_listing", "access_challenge", 24 * 60 * 60_000);
              // Do not retry or bypass the Shopee access challenge. Apply the
              // longer no-results cooldown, then continue to the independent public
              // catalog fallback below; those results remain unverified review leads.
              skipped.push({ url: page.url, reason: "shopee_public_page_access_challenge" });
              // A detected access challenge is a stable no-result condition for this
              // public fetch path. Pause this product for 24 hours instead of retrying
              // every 30 minutes as if the failure were transient.
              await completePublicPageAttempt("no_results");
            } else {
              const candidates = extracted.filter((candidate) => {
              try {
                const host = new URL(candidate.url).hostname.toLowerCase();
                return (host === "susercontent.com" || host.endsWith(".susercontent.com") ||
                  host === "shopeeusercontent.com" || host.endsWith(".shopeeusercontent.com")) &&
                  (candidate.kind === "image" || candidate.kind === "video");
              } catch { return false; }
            }).map((candidate) => {
              // Stable UUID prevents the same public-page candidate from being
              // downloaded and stored again after its discovery cooldown expires.
              const digest = createHash("sha256").update(product.id + ":" + candidate.url).digest("hex");
              const candidateId = digest.slice(0, 8) + "-" + digest.slice(8, 12) + "-5" + digest.slice(13, 16) + "-8" + digest.slice(17, 20) + "-" + digest.slice(20, 32);
              return {
                ...candidate,
                // Persist an explicit, product-page-only provenance marker. This is
                // intentionally distinct from catalog providers and manual uploads.
                provenance: {
                  provider: "shopee-public-page",
                  candidateId,
                  landingPageUrl: page.url,
                  title: "Shopee public product page media",
                  query: "Shopee public product page extraction",
                  creator: null,
                  creatorUrl: null,
                  license: null,
                  licenseVersion: null,
                  licenseUrl: null,
                  sourcePublisher: null
                }
              };
            });
            if (candidates.length > 0) {
              if (!this.externalCandidateIntake) {
                skipped.push({ url: page.url, reason: "shopee_external_candidate_intake_unavailable" });
                await completePublicPageAttempt("provider_error");
              } else {
                let registered = 0;
                let registrationFailed = false;
                for (const [galleryIndex, candidate] of candidates.entries()) {
                  try {
                    await this.externalCandidateIntake.register(product.id, {
                      mediaKind: candidate.kind,
                      mediaUrl: candidate.url,
                      landingPageUrl: page.url,
                      title: candidate.title ?? "Judul sumber tidak tersedia",
                      sourcePublisher: "Shopee",
                      galleryIndex,
                      candidateId: candidate.provenance.candidateId
                    });
                    registered += 1;
                  } catch (error) {
                    registrationFailed = true;
                    skipped.push({
                      url: page.url,
                      reason: "shopee_candidate_registration_failed:" + safeErrorType(error)
                    });
                  }
                }
                // Only the gallery parsed from the exact shopid/itemid product
                // object is eligible for automatic identity review. Other page metadata
                // remains a candidate lead and is not silently treated as product media.
                const exactProductGallery = candidates.filter((candidate) => candidate.source === "shopee-json");
                let ingestedStored: ProductMediaAsset[] = [];
                let ingestionFailed = false;
                if (exactProductGallery.length > 0) {
                  const ingestion = await this.ingestion.ingest({
                    productId: product.id,
                    nonMediaEligibilityPassed: true,
                    candidates: exactProductGallery.map((candidate) => {
                      const digest = createHash("sha256").update(product.id + ":" + candidate.url).digest("hex");
                      const candidateId = digest.slice(0, 8) + "-" + digest.slice(8, 12) + "-5" + digest.slice(13, 16) + "-8" + digest.slice(17, 20) + "-" + digest.slice(20, 32);
                      return {
                        ...candidate,
                        provenance: {
                          provider: "shopee-public-page",
                          candidateId,
                          landingPageUrl: page.url,
                          title: "Shopee public product page media",
                          query: "Shopee exact product gallery extraction",
                          creator: null,
                          creatorUrl: null,
                          license: null,
                          licenseVersion: null,
                          licenseUrl: null,
                          sourcePublisher: "Shopee"
                        }
                      };
                    }),
                    transport: { allowedHosts: ["susercontent.com", "shopeeusercontent.com"] }
                  });
                  ingestedStored = ingestion.stored;
                  skipped.push(...ingestion.skipped);
                  ingestionFailed = ingestion.skipped.length > 0 && ingestion.stored.length === 0;
                  const currentIdentity = await this.assets.getCurrentProductIdentitySnapshot?.(product.id);
                  for (const asset of ingestedStored) {
                    if (asset.identityStatus === "rejected") continue;
                    const identityAlreadyCurrent = asset.identityStatus === "verified" &&
                      asset.identityReviewedBy === "system:shopee-public-page-identity-match" &&
                      Boolean(currentIdentity?.hash) &&
                      asset.productIdentitySnapshotHash === currentIdentity?.hash;
                    if (identityAlreadyCurrent || !currentIdentity || !this.assets.reviewIdentity) continue;
                    try {
                      const reviewed = await this.assets.reviewIdentity(asset.id, product.id, {
                        status: "verified",
                        actorId: "system:shopee-public-page-identity-match",
                        actorRole: "system",
                        reason: "Exact Shopee product gallery matched the current product listing identity snapshot.",
                        expectedProductIdentitySnapshotHash: currentIdentity.hash
                      });
                      if (reviewed) {
                        const index = ingestedStored.findIndex((item) => item.id === reviewed.id);
                        if (index >= 0) ingestedStored[index] = reviewed;
                      }
                    } catch (error) {
                      skipped.push({ url: page.url, reason: "shopee_system_identity_review_failed:" + safeErrorType(error) });
                    }
                  }
                }
                await completePublicPageAttempt(
                  registrationFailed || ingestionFailed ? "provider_error" :
                    ingestedStored.length > 0 || registered > 0 ? "success" : "no_results"
                );
                const stored = mergeStoredAssets(existing, ingestedStored);
                return {
                  productId: product.id,
                  pageFetched: true,
                  hasVideo: stored.some((asset) => asset.bucket === this.bucketName && asset.kind === "video"),
                  stored,
                  skipped,
                  candidatesFound: registered
                };
              }
              } else {
                await completePublicPageAttempt("no_results");
              }
            }
          } else {
            skipped.push({ url: page.url, reason: "shopee_public_page_non_html_response" });
            await completePublicPageAttempt("no_results");
          }
        } catch (error) {
          skipped.push({ url: pageUrl.toString(), reason: "shopee_public_page_fetch_failed:" + safeErrorType(error) });
          await completePublicPageAttempt("provider_error");
        }
      }

      }
      let candidatesFound = 0;
      // An explicitly supplied, non-Shopee HTTPS media URL is already a more
      // direct source than a catalog search. Avoid provider traffic and candidate
      // writes when ingestion can proceed from the supplied URL below.
      if (this.catalogCandidates && !hasUsableExplicitMediaUrl(product)) {
        const identity = {
          name: product.name,
          ...(product.category?.trim() ? { category: product.category } : {}),
          ...(product.discoverySignals?.productIdentity?.brand ? { brand: product.discoverySignals.productIdentity.brand } : {}),
          ...(product.discoverySignals?.productIdentity?.model ? { model: product.discoverySignals.productIdentity.model } : {}),
          ...(product.discoverySignals?.productIdentity?.sku ? { sku: product.discoverySignals.productIdentity.sku } : {}),
          ...(product.discoverySignals?.productIdentity?.variant ? { variant: product.discoverySignals.productIdentity.variant } : {})
        };
        const identityQuery = buildProductMediaSearchQuery(identity);
        // Version the pending-candidate guard as well as the cooldown fingerprint
        // when a targeted product search strategy changes. This lets the narrow
        // allow-listed cohort re-discover after query improvements without allowing
        // stale pending candidates from the previous strategy to suppress it.
        const strategyVersion = getProductMediaDiscoveryStrategyVersion(product.name);
        const pendingQueries = [...new Set([
          identityQuery,
          ...buildWikimediaCommonsQueries(identity).map((providerQuery) => providerQuery.slice(0, 200))
        ].filter((providerQuery) => providerQuery.length > 0))];
        const fingerprint = createHash("sha256").update(JSON.stringify({
          name: product.name.trim(),
          category: product.category?.trim() ?? "",
          productUrl: product.productUrl,
          imageUrl: product.imageUrl ?? "",
          videoUrl: product.videoUrl ?? "",
          query: identityQuery,
          ...(strategyVersion ? { strategyVersion } : {})
        })).digest("hex");
        // A pending candidate already represents completed discovery work. Re-querying
        // external catalogs while an operator review is outstanding adds provider
        // traffic and candidate writes without improving publication readiness.
        let hasPendingCandidate = false;
        let candidateLookupFailed = false;
        try {
          if (this.catalogCandidates) {
            // Suppress repeat work when either provider already has a pending candidate.
            // Persisted candidate queries are provider-specific; checking only the
            // Openverse query would repeatedly call Wikimedia while its result awaits review.
            // A changed identity produces different provider queries and is not blocked.
            if (this.catalogCandidates.hasPendingByProductAndQuery) {
              for (const providerQuery of pendingQueries) {
                if (await this.catalogCandidates.hasPendingByProductAndQuery(product.id, providerQuery)) {
                  hasPendingCandidate = true;
                  break;
                }
              }
            } else {
              const pendingCandidates = await this.catalogCandidates.listPendingByProduct(product.id, 100);
              const pendingQueriesSet = new Set(pendingQueries);
              hasPendingCandidate = pendingCandidates.some((candidate) => pendingQueriesSet.has(candidate.query));
            }
          }
        } catch (error) {
          candidateLookupFailed = true;
          skipped.push({ url: product.productUrl, reason: "catalog_pending_candidate_check_unavailable" });
          console.warn(JSON.stringify({
            event: "product_media_pending_candidate_check_failed",
            productId: product.id,
            errorType: safeErrorType(error)
          }));
        }
        let shouldSearch = !hasPendingCandidate && !candidateLookupFailed;
        let claimed = false;
        let leaseUntil: string | undefined;
        let catalogOutcome: ProductMediaDiscoveryOutcome = candidateLookupFailed ? "provider_error" : hasPendingCandidate ? "success" : "no_results";
        if (shouldSearch && this.discoveryAttempts) {
          const now = new Date();
          leaseUntil = new Date(now.getTime() + 15 * 60_000).toISOString();
          try {
            claimed = await this.discoveryAttempts.claim({
              productId: product.id,
              fingerprint,
              now: now.toISOString(),
              leaseUntil
            });
            shouldSearch = claimed;
          } catch (error) {
            shouldSearch = false;
            skipped.push({ url: product.productUrl, reason: "catalog_discovery_cooldown_unavailable" });
            console.warn(JSON.stringify({
              event: "product_media_discovery_cooldown_claim_failed",
              productId: product.id,
              errorType: safeErrorType(error)
            }));
          }
        }
        if (shouldSearch) {
          let discovered: ProductMediaCatalogCandidate[] = [];
          let discoveryProvider: "openverse" | "wikimedia_commons" = "openverse";
          let openverseFailure: string | undefined;
          let openverseFailureDetails: ReturnType<typeof getOpenverseHttpFailureDetails> = null;
          let openverseFallbackReason: "provider_error" | "empty_structured_identity" | undefined;
          let wikimediaFallbackAttempted = false;
          let discoveryFailed = false;
          // Use at most two additional, narrow category queries after the precise product-name query.
          // Structured model/SKU searches remain a single request; generic products remain bounded.
          try {
            try {
              assertOpenverseAvailable();
              const openversePaused = await this.isProviderCooldownActive("openverse", "https://api.openverse.org/v1/images/", skipped);
              if (openversePaused) throw new Error("Openverse provider cooldown is active.");
              discovered = await searchOpenverseProductMedia(identity, { ...this.catalogSearchOptions, maxResults: 10 });
              recordOpenverseSuccess();
              // Keep generic discovery to one provider request. Spend one bounded
              // Wikimedia request only when Openverse is empty and the product has
              // structured identifiers or a narrowly recognized product category/name.
              if (shouldSearchWikimediaVideoFallback(discovered, identity)) {
                const primaryCount = discovered.length;
                openverseFallbackReason = primaryCount === 0 ? "empty_structured_identity" : undefined;
                console.info(JSON.stringify({
                  event: "product_media_catalog_provider_fallback",
                  primaryProvider: "openverse",
                  fallbackProvider: "wikimedia_commons",
                  fallbackReason: primaryCount === 0 ? "empty_structured_identity" : "video_not_found",
                  productId: product.id,
                  primaryCandidateCount: primaryCount
                }));
                try {
                  wikimediaFallbackAttempted = true;
                  const fallbackCandidates = await searchWikimediaCommonsProductMedia(identity, {
                    providerCooldowns: this.providerCooldowns,
                    maxResults: 10,
                    maxRequests: primaryCount === 0 ? Math.min(3, (buildWikimediaCommonsQueries(identity).length || 1) * 2) : 2,
                    stopAfterFirstNonEmpty: primaryCount === 0,
                    fetchImpl: this.wikimediaFetchImpl
                  });
                  if (primaryCount === 0) discoveryProvider = "wikimedia_commons";
                  discovered = mergeWikimediaVideoFallbackCandidates(discovered, fallbackCandidates, 10);
                } catch (fallbackError) {
                  // Keep useful Openverse images if the optional video lookup fails.
                  if (primaryCount === 0) throw fallbackError;
                  console.warn(JSON.stringify({
                    event: "product_media_catalog_fallback_failed",
                    provider: "wikimedia_commons",
                    productId: product.id,
                    errorType: safeErrorType(fallbackError)
                  }));
                }
              }
            } catch (error) {
              if (wikimediaFallbackAttempted) {
                // The empty-Openverse fallback already ran and failed. Do not issue
                // a second Wikimedia request in the same discovery cycle.
                discoveryFailed = true;
                catalogOutcome = "provider_error";
                console.warn(JSON.stringify({
                  event: "product_media_catalog_fallback_failed",
                  provider: "wikimedia_commons",
                  productId: product.id,
                  errorType: safeErrorType(error)
                }));
                skipped.push({
                  url: "https://commons.wikimedia.org/w/api.php",
                  reason: "catalog_discovery_failed"
                });
              } else {
                openverseFailure = safeErrorType(error);
                openverseFallbackReason = "provider_error";
                openverseFailureDetails = getOpenverseHttpFailureDetails(error);
                recordOpenverseFailure(openverseFailureDetails);
                if (openverseFailureDetails?.status === 403) {
                  await this.pauseProvider("openverse", "http_403", 6 * 60 * 60_000);
                } else if (openverseFailureDetails?.status === 429) {
                  await this.pauseProvider("openverse", "http_429", 15 * 60_000);
                } else if (openverseFailureDetails?.status !== undefined &&
                  openverseFailureDetails.status >= 500 && openverseFailureDetails.status <= 599) {
                  await this.pauseProvider("openverse", "http_5xx", 2 * 60_000);
                }
                discoveryProvider = "wikimedia_commons";
                console.warn(JSON.stringify({
                  event: "product_media_catalog_provider_fallback",
                  primaryProvider: "openverse",
                  fallbackProvider: "wikimedia_commons",
                  productId: product.id,
                  errorType: openverseFailure,
                  ...(openverseFailureDetails ? {
                    failureDetails: {
                      endpoint: openverseFailureDetails.endpoint,
                      status: openverseFailureDetails.status,
                      contentType: openverseFailureDetails.contentType,
                      server: openverseFailureDetails.server,
                      cloudflareRayPresent: openverseFailureDetails.cloudflareRayPresent,
                      responseKind: openverseFailureDetails.responseKind
                    }
                  } : {})
                }));
                wikimediaFallbackAttempted = true;
                discovered = await searchWikimediaCommonsProductMedia(identity, {
                  providerCooldowns: this.providerCooldowns,
                  maxResults: 10,
                  maxRequests: Math.min(3, (buildWikimediaCommonsQueries(identity).length || 1) * 2),
                  stopAfterFirstNonEmpty: true,
                  fetchImpl: this.wikimediaFetchImpl
                });
              }
            }
          } catch (error) {
            discoveryFailed = true;
            catalogOutcome = "provider_error";
            console.warn(JSON.stringify({
              event: "product_media_catalog_search_failed",
              provider: discoveryProvider,
              productId: product.id,
              errorType: safeErrorType(error)
            }));
            skipped.push({
              url: discoveryProvider === "openverse" ? "https://api.openverse.org/v1/images/" : "https://commons.wikimedia.org/w/api.php",
              reason: "catalog_discovery_failed"
            });
          }
          let braveSearchHandled = false;
          if (!discoveryFailed && discovered.length === 0 && this.catalogSearchOptions.braveApiKey?.trim() && this.externalCandidateIntake) {
            let braveProviderRequestFailed = false;
            try {
              const bravePaused = this.braveImageSearchCooldownUntil > Date.now() ||
                await this.isProviderCooldownActive("brave_image_search", "https://api.search.brave.com/res/v1/images/search", skipped);
              if (bravePaused) throw new Error("Brave Image Search provider cooldown is active.");
              let shopeeCandidates: Awaited<ReturnType<typeof searchShopeeImageCandidates>>;
              try {
                shopeeCandidates = await searchShopeeImageCandidates(product.name, {
                  apiKey: this.catalogSearchOptions.braveApiKey,
                  endpoint: this.catalogSearchOptions.braveEndpoint,
                  fetchImpl: this.catalogSearchOptions.fetchImpl,
                  maxResults: 10,
                  timeoutMs: 6000
                });
              } catch (error) {
                braveProviderRequestFailed = true;
                throw error;
              }
              let registered = 0;
              for (const [galleryIndex, candidate] of shopeeCandidates.entries()) {
                await this.externalCandidateIntake.register(product.id, {
                  mediaKind: "image",
                  mediaUrl: candidate.mediaUrl,
                  landingPageUrl: candidate.landingPageUrl,
                  title: candidate.title,
                  sourcePublisher: candidate.sourcePublisher,
                  galleryIndex
                });
                registered++;
              }
              if (registered > 0) {
                candidatesFound = registered;
                catalogOutcome = "success";
                braveSearchHandled = true;
              }
              console.info(JSON.stringify({
                event: "product_media_shopee_image_search_completed",
                provider: "brave_image_search",
                productId: product.id,
                resultCount: shopeeCandidates.length,
                registeredCount: registered
              }));
            } catch (error) {
              catalogOutcome = "provider_error";
              discoveryFailed = true;
              if (braveProviderRequestFailed) {
                this.braveImageSearchCooldownUntil = Date.now() + 30 * 60_000;
                await this.pauseProvider("brave_image_search", "provider_error", 30 * 60_000);
              }
              console.warn(JSON.stringify({
                event: "product_media_shopee_image_search_failed",
                provider: "brave_image_search",
                productId: product.id,
                errorType: safeErrorType(error)
              }));
              skipped.push({ url: "https://api.search.brave.com/res/v1/images/search", reason: "shopee_image_search_failed" });
            }
          }
          if (!discoveryFailed && !braveSearchHandled) {
            const now = new Date().toISOString();
            const accepted = discovered.filter((candidate): candidate is (typeof discovered)[number] & {
              identityStatus: "strong_match" | "review_required"
            } => isReviewableProductMediaCandidate(candidate));
            const records = accepted.map((candidate) => ({
              id: randomUUID(),
              productId: product.id,
              provider: candidate.provider,
              candidateHash: createHash("sha256").update(candidate.mediaKind + "|" + candidate.landingPageUrl + "|" + (candidate.imageUrl ?? candidate.videoUrl ?? "")).digest("hex"),
              // Preserve the exact query that produced this candidate; provider adapters may
              // normalize identity differently from the runner's pending-review guard.
              query: candidate.searchQuery ?? identityQuery,
              title: candidate.title,
              mediaKind: candidate.mediaKind,
              imageUrl: candidate.imageUrl,
              videoUrl: candidate.videoUrl,
              landingPageUrl: candidate.landingPageUrl,
              creator: candidate.creator,
              creatorUrl: candidate.creatorUrl,
              license: candidate.license,
              licenseVersion: candidate.licenseVersion,
              licenseUrl: candidate.licenseUrl,
              sourcePublisher: candidate.sourcePublisher,
              identityScore: candidate.identityScore,
              identityStatus: candidate.identityStatus,
              identityReasons: candidate.identityReasons,
              reviewStatus: "pending" as const,
              rightsStatus: "unverified" as const,
              reviewedBy: null,
              reviewedAt: null,
              reviewReason: null,
              createdAt: now,
              updatedAt: now
            }));
            try {
              const saved = await this.catalogCandidates.saveMany(records);
              candidatesFound = accepted.length;
              catalogOutcome = accepted.length > 0 ? "success" : "no_results";
              const insertedCount = saved.length;
              const alreadyPresentCount = Math.max(0, accepted.length - insertedCount);
              console.info(JSON.stringify({
                event: "product_media_catalog_search_completed",
                provider: discoveryProvider,
                fallbackReason: openverseFailure ?? openverseFallbackReason,
                ...(openverseFailureDetails ? {
                  fallbackFailureDetails: {
                    endpoint: openverseFailureDetails.endpoint,
                    status: openverseFailureDetails.status,
                    contentType: openverseFailureDetails.contentType,
                    server: openverseFailureDetails.server,
                    cloudflareRayPresent: openverseFailureDetails.cloudflareRayPresent,
                    responseKind: openverseFailureDetails.responseKind
                  }
                } : {}),
                productId: product.id,
                resultCount: discovered.length,
                acceptedCount: accepted.length,
                filteredIdentityCount: Math.max(0, discovered.length - accepted.length),
                savedCount: insertedCount,
                alreadyPresentCount
              }));
            } catch (error) {
              catalogOutcome = "provider_error";
              console.warn(JSON.stringify({
                event: "product_media_catalog_persistence_failed",
                provider: discoveryProvider,
                productId: product.id,
                acceptedCount: accepted.length,
                errorType: safeErrorType(error)
              }));
              skipped.push({
                url: discoveryProvider === "openverse" ? "https://api.openverse.org/v1/images/" : "https://commons.wikimedia.org/w/api.php",
                reason: "catalog_persistence_failed"
              });
            }
          }
          if (this.discoveryAttempts && claimed && leaseUntil) {
            const now = new Date();
            const cooldownMs = catalogOutcome === "success" ? 7 * 24 * 60 * 60_000
              : catalogOutcome === "no_results" ? 24 * 60 * 60_000
              : 30 * 60_000;
            try {
              await this.discoveryAttempts.complete({
                productId: product.id,
                fingerprint,
                leaseUntil,
                outcome: catalogOutcome,
                now: now.toISOString(),
                nextRetryAt: new Date(now.getTime() + cooldownMs).toISOString()
              });
            } catch (error) {
              console.warn(JSON.stringify({
                event: "product_media_discovery_cooldown_complete_failed",
                productId: product.id,
                errorType: safeErrorType(error)
              }));
            }
          }
        } else if (hasPendingCandidate) {
          skipped.push({ url: product.productUrl, reason: "catalog_discovery_skipped_pending_review" });
          console.info(JSON.stringify({
            event: "product_media_catalog_search_skipped_pending_review",
            productId: product.id
          }));
        } else if (!candidateLookupFailed && this.discoveryAttempts && !claimed) {
          console.info(JSON.stringify({ event: "product_media_catalog_search_skipped_cooldown", productId: product.id }));
        }
      }
      const catalogCandidates: ProductMediaCandidate[] = [];
      const shopeeCsvMediaCandidates: ProductMediaCandidate[] = [];
      for (const candidate of [
        { kind: "video" as const, url: product.videoUrl },
        { kind: "image" as const, url: product.imageUrl }
      ]) {
        if (!candidate.url) continue;
        try {
          const mediaUrl = new URL(candidate.url);
          if (mediaUrl.protocol !== "https:" || mediaUrl.username || mediaUrl.password) {
            throw new Error("Explicit catalog media URLs must use credential-free HTTPS.");
          }
          const importProvenance = getShopeeCsvMediaImport(product, candidate.kind);
          if (isShopeeOwnedMediaHost(mediaUrl.hostname)) {
            // Shopee CDN files are accepted only when the exact media field was
            // imported from the Shopee affiliate CSV. Restrict downloads to the
            // dedicated public media CDNs; never fetch listing pages or arbitrary
            // Shopee subdomains as media. Rights remain unverified.
            const host = mediaUrl.hostname.toLowerCase().replace(/\.$/, "");
            const isShopeeCdn = host === "susercontent.com" || host.endsWith(".susercontent.com") ||
              host === "shopeeusercontent.com" || host.endsWith(".shopeeusercontent.com");
            if (!importProvenance || !isShopeeCdn) {
              skipped.push({
                url: mediaUrl.toString(),
                reason: "Shopee-hosted media requires matching Shopee CSV provenance and an approved public media CDN host."
              });
              continue;
            }
            shopeeCsvMediaCandidates.push({
              kind: candidate.kind,
              url: mediaUrl.toString(),
              source: "catalog",
              importProvenance
            });
            continue;
          }
          catalogCandidates.push({
            kind: candidate.kind,
            url: mediaUrl.toString(),
            source: "catalog",
            ...(importProvenance ? { importProvenance } : {})
          });
        } catch {
          skipped.push({ url: candidate.url, reason: "Explicit catalog media URL could not be validated." });
        }
      }
      const ingestionResults = [];
      if (catalogCandidates.length > 0) {
        ingestionResults.push(await this.ingestion.ingest({
          productId: product.id,
          nonMediaEligibilityPassed: true,
          candidates: catalogCandidates
        }));
      }
      if (shopeeCsvMediaCandidates.length > 0) {
        ingestionResults.push(await this.ingestion.ingest({
          productId: product.id,
          nonMediaEligibilityPassed: true,
          candidates: shopeeCsvMediaCandidates,
          transport: { allowedHosts: ["susercontent.com", "shopeeusercontent.com"] }
        }));
      }
      if (ingestionResults.length > 0) {
        const ingestedStored = ingestionResults.flatMap((result) => result.stored);
        const ingestedSkipped = ingestionResults.flatMap((result) => result.skipped);
        const stored = mergeStoredAssets(existing, ingestedStored);
        return {
          productId: product.id,
          pageFetched: shopeePublicPageFetched,
          hasVideo: stored.some((asset) => asset.bucket === this.bucketName && asset.kind === "video"),
          stored,
          skipped: [...skipped, ...ingestedSkipped],
          candidatesFound
        };
      }
      if (!publicPageDiscoveryEnabled) {
        skipped.push({ url: product.productUrl, reason: "Shopee product-page media extraction is disabled; only explicitly supplied catalog media can be ingested." });
      }
      return { productId: product.id, pageFetched: shopeePublicPageFetched, hasVideo: false, stored: existing, skipped, candidatesFound };
    }

    // Persist a per-product cooldown for generic product-page discovery as well as
    // the Shopee catalog-search cooldown above. This prevents repeated external
    // page fetches when a product has no usable media, while changed product identity
    // invalidates the cooldown through the fingerprint.
    const pageFingerprint = createHash("sha256").update(JSON.stringify({
      name: product.name.trim(),
      category: product.category?.trim() ?? "",
      productUrl: pageUrl.toString(),
      imageUrl: product.imageUrl ?? "",
      videoUrl: product.videoUrl ?? ""
    })).digest("hex");
    let pageLeaseUntil: string | undefined;
    let pageClaimed = false;
    if (this.discoveryAttempts) {
      const now = new Date();
      pageLeaseUntil = new Date(now.getTime() + 15 * 60_000).toISOString();
      try {
        pageClaimed = await this.discoveryAttempts.claim({
          productId: product.id,
          fingerprint: pageFingerprint,
          now: now.toISOString(),
          leaseUntil: pageLeaseUntil
        });
      } catch (error) {
        skipped.push({ url: product.productUrl, reason: "product_page_discovery_cooldown_unavailable" });
        console.warn(JSON.stringify({
          event: "product_media_page_discovery_cooldown_claim_failed",
          productId: product.id,
          errorType: safeErrorType(error)
        }));
        return { productId: product.id, pageFetched: false, hasVideo: false, stored: existing, skipped };
      }
      if (!pageClaimed) {
        skipped.push({ url: product.productUrl, reason: "product_page_discovery_cooldown_active" });
        console.info(JSON.stringify({
          event: "product_media_page_discovery_skipped_cooldown",
          productId: product.id
        }));
        return { productId: product.id, pageFetched: false, hasVideo: false, stored: existing, skipped };
      }
    }
    const completePageAttempt = async (outcome: ProductMediaDiscoveryOutcome): Promise<void> => {
      if (!this.discoveryAttempts || !pageLeaseUntil || !pageClaimed) return;
      const now = new Date();
      const cooldownMs = outcome === "success" ? 7 * 24 * 60 * 60_000
        : outcome === "no_results" ? 24 * 60 * 60_000
        : 30 * 60_000;
      try {
        await this.discoveryAttempts.complete({
          productId: product.id,
          fingerprint: pageFingerprint,
          leaseUntil: pageLeaseUntil,
          outcome,
          now: now.toISOString(),
          nextRetryAt: new Date(now.getTime() + cooldownMs).toISOString()
        });
      } catch (error) {
        console.warn(JSON.stringify({
          event: "product_media_page_discovery_cooldown_complete_failed",
          productId: product.id,
          errorType: safeErrorType(error)
        }));
      }
    };

    let pageOutcome: ProductMediaDiscoveryOutcome = "provider_error";
    try {
      const page = await this.fetcher(pageUrl.toString(), {
        maxBytes: this.policy.maxProductPageBytes ?? 2_000_000,
        timeoutMs: this.policy.timeoutMs,
        maxRedirects: this.policy.maxRedirects,
        blockedHostnames: ["shopee.co.id", "shopee.com"]
      });
      const contentType = String(page.headers["content-type"] ?? "").toLowerCase();
      if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
        pageOutcome = "no_results";
        await completePageAttempt(pageOutcome);
        return { productId: product.id, pageFetched: true, hasVideo: false, stored: existing, skipped: [{ url: page.url, reason: "Product page response is not HTML." }] };
      }
      const html = new TextDecoder().decode(page.bytes);
      const candidates = extractProductMediaCandidates(html, { pageUrl: page.url, maxCandidates: this.policy.maxCandidates ?? 30 });
      if (product.videoUrl) {
        try {
          const videoUrl = new URL(product.videoUrl);
          if (videoUrl.protocol === "https:" && !videoUrl.username && !videoUrl.password && !candidates.some((candidate) => candidate.kind === "video" && candidate.url === videoUrl.toString())) {
            candidates.unshift({ kind: "video", url: videoUrl.toString(), source: "html" });
          }
        } catch {
          skipped.push({ url: product.videoUrl, reason: "Existing product video URL is invalid." });
        }
      }
      if (!candidates.some((candidate) => candidate.kind === "video")) {
        skipped.push({ url: page.url, reason: "No public video candidate was found in product page metadata." });
      }
      const ingested = await this.ingestion.ingest({ productId: product.id, nonMediaEligibilityPassed: true, candidates });
      const stored = mergeStoredAssets(existing, ingested.stored);
      pageOutcome = candidates.length > 0 ? "success" : "no_results";
      await completePageAttempt(pageOutcome);
      return { productId: product.id, pageFetched: true, hasVideo: stored.some((asset) => asset.bucket === this.bucketName && asset.kind === "video"), stored, skipped: [...skipped, ...ingested.skipped] };
    } catch (error) {
      skipped.push({ url: pageUrl.toString(), reason: "product_page_discovery_failed:" + safeErrorType(error) });
      let fallbackStoredCount = 0;
      if (product.videoUrl) {
        try {
          const videoUrl = new URL(product.videoUrl);
          if (videoUrl.protocol === "https:" && !videoUrl.username && !videoUrl.password) {
            const fallback = await this.ingestion.ingest({ productId: product.id, nonMediaEligibilityPassed: true, candidates: [{ kind: "video", url: videoUrl.toString(), source: "html" }] });
            fallbackStoredCount = fallback.stored.length;
            skipped.push(...fallback.skipped);
          }
        } catch (fallbackError) {
          skipped.push({ url: product.videoUrl, reason: "fallback_video_ingestion_failed:" + safeErrorType(fallbackError) });
        }
      }
      const stored = await this.assets.listByProduct(product.id);
      pageOutcome = fallbackStoredCount > 0 ? "success" : "provider_error";
      await completePageAttempt(pageOutcome);
      return { productId: product.id, pageFetched: false, hasVideo: stored.some((asset) => asset.kind === "video"), stored, skipped };
    }
  }
}


function mergeStoredAssets(existing: ProductMediaAsset[], discovered: ProductMediaAsset[]): ProductMediaAsset[] {
  const byId = new Map<string, ProductMediaAsset>();
  for (const asset of [...existing, ...discovered]) byId.set(asset.id, asset);
  return [...byId.values()];
}
