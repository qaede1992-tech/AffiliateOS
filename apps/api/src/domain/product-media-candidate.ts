/** Candidates below this score are category-only leads, not reviewable product media. */
export const MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE = 50;
/** Lower bound for explicitly admin-reviewed identity leads; never an automatic match. */
export const MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE = 40;

import type { ProductMediaIdentitySnapshot } from "./product-media-identity-snapshot.js";

export interface ProductMediaCandidateRecord {
  id: string;
  productId: string;
  provider: string;
  candidateHash: string;
  query: string;
  title: string;
  mediaKind: "image" | "video";
  imageUrl: string | null;
  videoUrl: string | null;
  landingPageUrl: string;
  sourceMetadata?: { marketplace: "shopee"; sellerId: string | null; itemId: string | null; modelId: string | null; galleryIndex: number | null } | null;
  creator: string | null;
  creatorUrl: string | null;
  license: string | null;
  licenseVersion: string | null;
  licenseUrl: string | null;
  sourcePublisher: string | null;
  identityScore: number;
  identityStatus: "strong_match" | "review_required";
  identityReasons: string[];
  reviewStatus: "pending" | "approved" | "rejected";
  rightsStatus: "unverified" | "verified" | "revoked";
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewReason: string | null;
  reviewedProductIdentitySnapshot?: ProductMediaIdentitySnapshot | null;
  reviewedProductIdentitySnapshotHash?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProductMediaCandidateRepository {
  findById?(candidateId: string): Promise<ProductMediaCandidateRecord | undefined>;
  saveMany(candidates: ProductMediaCandidateRecord[]): Promise<ProductMediaCandidateRecord[]>;
  listPendingByProduct(productId: string, limit?: number): Promise<ProductMediaCandidateRecord[]>;
  hasPendingByProductAndQuery?(productId: string, query: string): Promise<boolean>;
  listByProductAndReviewStatus?(productId: string, status: ProductMediaCandidateRecord["reviewStatus"], limit?: number): Promise<ProductMediaCandidateRecord[]>;
  review(candidateId: string, productId: string, command: ProductMediaCandidateReviewCommand): Promise<ProductMediaCandidateRecord | undefined>;
  listReviewAudits(productId: string, candidateId: string, limit?: number): Promise<ProductMediaCandidateReviewAudit[]>;
}


export interface ProductMediaCandidateReviewCommand {
  status: "approved" | "rejected";
  actorId: string;
  actorRole: "admin";
  reason: string;
}

export interface ProductMediaCandidateReviewAudit {
  id: string;
  candidateId: string;
  productId: string;
  actorId: string;
  actorRole: "admin";
  action: "approve" | "reject";
  reason: string;
  previousStatus: "pending";
  newStatus: "approved" | "rejected";
  productIdentitySnapshot?: ProductMediaIdentitySnapshot | null;
  productIdentitySnapshotHash?: string | null;
  createdAt: string;
}
