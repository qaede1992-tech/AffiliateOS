import type { AffiliateOffer, Product } from "@affiliateos/shared";
import type { AutonomousDecisionAuditReader } from "./autonomous-decision-audit.js";
import type { PreMediaEligibilityRepository } from "./pre-media-eligibility.js";
import { MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE, MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE, type ProductMediaCandidateRecord, type ProductMediaCandidateRepository } from "./product-media-candidate.js";
import type { ProductMediaAsset, ProductMediaAssetRepository, ProductMediaIngestionService } from "./product-media-ingestion.js";
import { hashProductMediaIdentitySnapshot, isProductMediaIdentitySnapshot } from "./product-media-identity-snapshot.js";

export class ProductMediaCandidateImportError extends Error {
  constructor(
    readonly code: "CANDIDATE_NOT_FOUND" | "CANDIDATE_NOT_APPROVED" | "PRODUCT_NOT_ELIGIBLE" | "PRODUCT_NOT_RECENTLY_SELECTED" | "AFFILIATE_OFFER_UNAVAILABLE" | "MEDIA_ASSET_RIGHTS_REVOKED" | "MEDIA_ASSET_IDENTITY_REJECTED" | "MEDIA_CANDIDATE_IDENTITY_SNAPSHOT_MISSING" | "MEDIA_CANDIDATE_IDENTITY_STALE" | "MEDIA_IMPORT_FAILED",
    message: string,
    readonly statusCode: number
  ) {
    super(message);
    this.name = "ProductMediaCandidateImportError";
  }
}

export interface ProductMediaCandidateImportResult {
  asset: ProductMediaAsset;
  alreadyImported: boolean;
}

export interface ProductMediaCandidateImportDependencies {
  candidates: ProductMediaCandidateRepository;
  assets: ProductMediaAssetRepository;
  ingestion: ProductMediaIngestionService;
  audits: AutonomousDecisionAuditReader;
  preMediaEligibility?: Pick<PreMediaEligibilityRepository, "listLatestByProduct">;
  findProductById(productId: string): Promise<Product | undefined>;
  findAffiliateOfferById(offerId: string): Promise<AffiliateOffer | undefined>;
  now?: () => Date;
  selectionMaxAgeMs?: number;
}

const isUsableAffiliateOffer = (offer: AffiliateOffer, productId: string, now: Date): boolean => {
  const metadata = offer.availabilityMetadata ?? {};
  const explicitlyIneligible = ["affiliateEligible", "commissionEligible", "isEligible"].some((key) => metadata[key] === false);
  if (explicitlyIneligible || offer.productId !== productId || offer.status !== "active" || offer.affiliateLinkStatus !== "active" || !offer.affiliateUrl) return false;
  try {
    const url = new URL(offer.affiliateUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  } catch {
    return false;
  }
  if (!offer.affiliateLinkExpiresAt) return true;
  const expiry = Date.parse(offer.affiliateLinkExpiresAt);
  return Number.isFinite(expiry) && expiry > now.getTime();
};

/**
 * Imports only admin-approved image or video candidates for products with a recent
 * successful autonomous selection and a currently executable affiliate offer.
 * Importing never verifies rights or makes the resulting asset publishable.
 */
export class ProductMediaCandidateImportService {
  private readonly now: () => Date;
  private readonly selectionMaxAgeMs: number;

  constructor(private readonly dependencies: ProductMediaCandidateImportDependencies) {
    this.now = dependencies.now ?? (() => new Date());
    this.selectionMaxAgeMs = dependencies.selectionMaxAgeMs ?? 24 * 60 * 60 * 1000;
  }

  async importApprovedCandidate(productId: string, candidateId: string): Promise<ProductMediaCandidateImportResult> {
    const { candidates, assets, ingestion, audits } = this.dependencies;
    if (!candidates.findById) {
      throw new ProductMediaCandidateImportError("MEDIA_IMPORT_FAILED", "Candidate lookup is not configured.", 503);
    }
    const candidate = await candidates.findById(candidateId);
    if (!candidate || candidate.productId !== productId) {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_FOUND", "The media candidate was not found for this product.", 404);
    }
    if (candidate.provider !== "external_public_listing" && candidate.identityScore < MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE && !(candidate.identityStatus === "review_required" && candidate.identityScore >= MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE)) {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_APPROVED", "The candidate does not meet the minimum product identity threshold.", 409);
    }
    if (candidate.reviewStatus !== "approved") {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_APPROVED", "Only an administrator-approved media candidate can be imported.", 409);
    }
    if (candidate.rightsStatus === "revoked") {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_APPROVED", "A candidate with revoked rights cannot be imported.", 409);
    }
    if (!candidate.reviewedBy || !candidate.reviewedAt || !candidate.reviewReason?.trim()) {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_APPROVED", "The candidate is missing its administrator review record.", 409);
    }

    const now = this.now();
    const product = await this.dependencies.findProductById(productId);
    if (!product || product.status !== "active") {
      throw new ProductMediaCandidateImportError("PRODUCT_NOT_ELIGIBLE", "The product is no longer active.", 409);
    }

    let eligibleOfferId: string | undefined;
    if (this.dependencies.preMediaEligibility) {
      const latestEvidence = (await this.dependencies.preMediaEligibility.listLatestByProduct(productId, 1))[0];
      const evidenceAge = latestEvidence ? now.getTime() - Date.parse(latestEvidence.createdAt) : Number.POSITIVE_INFINITY;
      if (!latestEvidence || latestEvidence.eligible !== true || latestEvidence.productId !== productId || latestEvidence.marketplaceId !== product.marketplaceId
        || !latestEvidence.offerId || !Number.isFinite(evidenceAge) || evidenceAge < 0 || evidenceAge > this.selectionMaxAgeMs) {
        throw new ProductMediaCandidateImportError("PRODUCT_NOT_RECENTLY_SELECTED", "The product does not have recent preliminary non-media eligibility evidence.", 409);
      }
      eligibleOfferId = latestEvidence.offerId;
    } else {
      const latestDecision = (await audits.list({ productId, limit: 1 }))[0];
      const decisionAge = latestDecision ? now.getTime() - Date.parse(latestDecision.createdAt) : Number.POSITIVE_INFINITY;
      const successfulOutcome = latestDecision?.outcome;
      if (!latestDecision || !latestDecision.selected || successfulOutcome?.status !== "completed"
        || !successfulOutcome.offerId || !successfulOutcome.campaignId
        || !Number.isFinite(decisionAge) || decisionAge < 0 || decisionAge > this.selectionMaxAgeMs) {
        throw new ProductMediaCandidateImportError("PRODUCT_NOT_RECENTLY_SELECTED", "The product does not have a recent successfully executed autonomous selection.", 409);
      }
      eligibleOfferId = successfulOutcome.offerId;
    }

    const eligibleOffer = eligibleOfferId
      ? await this.dependencies.findAffiliateOfferById(eligibleOfferId)
      : undefined;
    if (!eligibleOffer || !isUsableAffiliateOffer(eligibleOffer, productId, now)) {
      throw new ProductMediaCandidateImportError("AFFILIATE_OFFER_UNAVAILABLE", "The affiliate offer recorded by the latest eligibility evidence no longer has an active, usable link.", 409);
    }

    const mediaUrl = candidate.mediaKind === "video" ? candidate.videoUrl : candidate.imageUrl;
    if (!mediaUrl || (candidate.mediaKind === "video" ? candidate.imageUrl !== null : candidate.videoUrl !== null)) {
      throw new ProductMediaCandidateImportError("CANDIDATE_NOT_APPROVED", "The candidate media kind and URL fields are inconsistent.", 409);
    }

    // Candidate approval is the audited human identity decision for this exact
    // provider result. Mirror that decision onto the imported asset through the
    // asset-level identity audit so the publication gate can verify it without
    // treating catalog metadata or a license as proof of product identity.
    const ensureCandidateIdentityReview = async (asset: ProductMediaAsset): Promise<ProductMediaAsset> => {
      if (!isProductMediaIdentitySnapshot(candidate.reviewedProductIdentitySnapshot) ||
          !candidate.reviewedProductIdentitySnapshotHash ||
          hashProductMediaIdentitySnapshot(candidate.reviewedProductIdentitySnapshot) !== candidate.reviewedProductIdentitySnapshotHash) {
        throw new ProductMediaCandidateImportError(
          "MEDIA_CANDIDATE_IDENTITY_SNAPSHOT_MISSING",
          "The approved candidate has no valid product-identity snapshot. Re-review the candidate before importing it.",
          409
        );
      }
      if (asset.identityStatus === "rejected") {
        throw new ProductMediaCandidateImportError(
          "MEDIA_ASSET_IDENTITY_REJECTED",
          "This product media asset has an explicit identity rejection and cannot be re-approved by re-importing its candidate.",
          409
        );
      }
      const identityReviewedAt = asset.identityReviewedAt ? Date.parse(asset.identityReviewedAt) : Number.NaN;
      const identityReviewReason = asset.identityReviewReason?.trim() ?? "";
      const identityAlreadyVerified = asset.identityStatus === "verified" &&
        Boolean(asset.identityReviewedBy?.trim()) &&
        Number.isFinite(identityReviewedAt) && identityReviewedAt <= Date.now() &&
        identityReviewReason.length >= 20 &&
        isProductMediaIdentitySnapshot(asset.productIdentitySnapshot) &&
        Boolean(asset.productIdentitySnapshotHash) &&
        hashProductMediaIdentitySnapshot(asset.productIdentitySnapshot) === asset.productIdentitySnapshotHash &&
        asset.productIdentitySnapshotHash === candidate.reviewedProductIdentitySnapshotHash;
      if (identityAlreadyVerified) return asset;

      const reviewIdentity = assets.reviewIdentity;
      if (!reviewIdentity) {
        throw new ProductMediaCandidateImportError(
          "MEDIA_IMPORT_FAILED",
          "Audited product-media identity review storage is not configured.",
          503
        );
      }
      let reviewed: ProductMediaAsset | undefined;
      try {
        reviewed = await reviewIdentity.call(assets, asset.id, productId, {
          status: "verified",
          actorId: candidate.reviewedBy!,
          actorRole: "admin",
          reason: candidate.reviewReason!,
          expectedProductIdentitySnapshotHash: candidate.reviewedProductIdentitySnapshotHash!
        });
      } catch (error) {
        if (error instanceof Error && error.message.includes("Product identity changed after candidate approval")) {
          throw new ProductMediaCandidateImportError(
            "MEDIA_CANDIDATE_IDENTITY_STALE",
            "Product identity changed after this candidate was approved. Review the candidate again before importing its media.",
            409
          );
        }
        throw error;
      }
      const reviewedAt = reviewed?.identityReviewedAt ? Date.parse(reviewed.identityReviewedAt) : Number.NaN;
      if (!reviewed || reviewed.identityStatus !== "verified" ||
          !reviewed.identityReviewedBy?.trim() || !Number.isFinite(reviewedAt) || reviewedAt > Date.now() ||
          !reviewed.identityReviewReason?.trim() || reviewed.identityReviewReason.trim().length < 20 ||
          !isProductMediaIdentitySnapshot(reviewed.productIdentitySnapshot) ||
          !reviewed.productIdentitySnapshotHash ||
          hashProductMediaIdentitySnapshot(reviewed.productIdentitySnapshot) !== reviewed.productIdentitySnapshotHash) {
        throw new ProductMediaCandidateImportError(
          "MEDIA_IMPORT_FAILED",
          "The approved candidate could not be linked to an audited product-identity decision on its imported asset.",
          503
        );
      }
      return reviewed;
    };

    // Idempotency must not bypass current product/selection/offer eligibility.
    const existing = await assets.findBySourceCandidateId?.(candidate.id);
    if (existing) {
      if (existing.rightsStatus === "revoked") {
        throw new ProductMediaCandidateImportError("MEDIA_ASSET_RIGHTS_REVOKED", "This candidate was already imported, but the asset rights have been revoked. Review the asset rights before using it.", 409);
      }
      return { asset: await ensureCandidateIdentityReview(existing), alreadyImported: true };
    }

    const result = await ingestion.ingest({
      productId,
      nonMediaEligibilityPassed: true,
      candidates: [{
        kind: candidate.mediaKind,
        url: mediaUrl,
        source: "catalog",
        provenance: {
          provider: candidate.provider,
          candidateId: candidate.id,
          landingPageUrl: candidate.landingPageUrl,
          title: candidate.title,
          query: candidate.query,
          creator: candidate.creator,
          creatorUrl: candidate.creatorUrl,
          license: candidate.license,
          licenseVersion: candidate.licenseVersion,
          licenseUrl: candidate.licenseUrl,
          sourcePublisher: candidate.sourcePublisher
        }
      }]
    });
    const imported = result.stored.find((asset) => asset.sourceCandidateId === candidate.id);
    if (!imported) {
      throw new ProductMediaCandidateImportError(
        "MEDIA_IMPORT_FAILED",
        result.skipped[0]?.reason ?? "The candidate did not produce a new provenance-linked media asset.",
        422
      );
    }
    return { asset: await ensureCandidateIdentityReview(imported), alreadyImported: false };
  }
}
