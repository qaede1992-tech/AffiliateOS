import { createHash, randomUUID } from "node:crypto";
import type { ProductMediaIdentitySnapshot } from "./product-media-identity-snapshot.js";
import type { ProductMediaCandidate } from "./product-media-discovery.js";
import { fetchPublicHttps } from "./public-https-fetch.js";
import type { SafePublicHttpsFetchOptions } from "./public-https-fetch.js";
import { isStructurallyValidMedia } from "./media-file-validation.js";
import { extractProductMediaTechnicalMetadata, type ProductMediaTechnicalMetadata } from "./product-media-technical-metadata.js";
import type { ProductMediaStorageClient } from "./supabase-storage.js";
import { hasWebmEbmlSignature, transcodeWebmToMp4 } from "./webm-to-mp4-transcoder.js";

export interface ProductMediaAsset {
  id: string;
  productId: string;
  kind: "image" | "video";
  bucket: string;
  storageBackend?: "supabase" | "local_volume";
  objectKey: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp" | "video/mp4";
  byteSize: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  hasAudio?: boolean | null;
  sha256: string;
  sourceUrl: string;
  sourceImportProvider?: string | null;
  sourceImportReference?: string | null;
  sourceImportedAt?: string | null;
  sourcePublisher: string | null;
  sourceProvider?: string | null;
  sourceCandidateId?: string | null;
  sourceLandingPageUrl?: string | null;
  sourceTitle?: string | null;
  sourceQuery?: string | null;
  sourceCreator?: string | null;
  sourceCreatorUrl?: string | null;
  sourceLicense?: string | null;
  sourceLicenseVersion?: string | null;
  sourceLicenseUrl?: string | null;
  rightsStatus: "unverified" | "verified" | "revoked";
  rightsBasis: "explicit_permission" | "license" | "public_domain" | "user_owned" | "platform_authorization" | null;
  rightsEvidenceUrl: string | null;
  rightsVerifiedAt: string | null;
  identityStatus?: "not_required" | "pending" | "verified" | "rejected";
  identityReviewedBy?: string | null;
  identityReviewedAt?: string | null;
  identityReviewReason?: string | null;
  productIdentitySnapshot?: ProductMediaIdentitySnapshot | null;
  productIdentitySnapshotHash?: string | null;
  deletionStatus?: "active" | "pending_cleanup" | "cleanup_failed" | "deleted";
  deletedAt?: string | null;
  deletedBy?: string | null;
  deletionReason?: string | null;
  storageCleanupCompletedAt?: string | null;
  storageCleanupAttempts?: number;
  storageCleanupNextAttemptAt?: string | null;
  storageCleanupLeaseUntil?: string | null;
  storageCleanupLastError?: string | null;
  createdAt: string;
}

export interface ProductMediaRightsReviewCommand {
  status: "verified" | "revoked";
  rightsBasis?: Exclude<ProductMediaAsset["rightsBasis"], null>;
  rightsEvidenceUrl?: string;
  sourcePublisher?: string;
  actorId: string;
  actorRole: "admin";
  reason: string;
}

export interface ProductMediaRightsAudit {
  id: string;
  assetId: string;
  productId: string;
  actorId: string;
  actorRole: string;
  action: "verify" | "revoke";
  reason: string;
  previousRightsStatus: string;
  newRightsStatus: string;
  rightsBasis: ProductMediaAsset["rightsBasis"];
  rightsEvidenceUrl: string | null;
  sourcePublisher: string | null;
  createdAt: string;
}


export interface ProductMediaIdentityReviewCommand {
  status: "verified" | "rejected";
  actorId: string;
  actorRole: "admin" | "system";
  reason: string;
  expectedProductIdentitySnapshotHash?: string;
}

export interface ProductMediaIdentityAudit {
  id: string;
  assetId: string;
  productId: string;
  actorId: string;
  actorRole: string;
  action: "verify" | "reject";
  reason: string;
  previousIdentityStatus: string;
  newIdentityStatus: string;
  productIdentitySnapshot?: ProductMediaIdentitySnapshot | null;
  productIdentitySnapshotHash?: string | null;
  createdAt: string;
}

export interface ProductMediaDeletionRequestCommand {
  actorId: string;
  actorRole: "admin";
  reason: string;
}

export class ProductMediaDeletionBlockedError extends Error {
  constructor(readonly code: "ASSET_ATTACHED_TO_CONTENT" | "ACTIVE_PUBLICATION_RESERVATION") {
    super(code === "ASSET_ATTACHED_TO_CONTENT"
      ? "Product media is still attached to content."
      : "Product media is referenced by an active publication reservation.");
    this.name = "ProductMediaDeletionBlockedError";
  }
}

export interface ProductMediaAssetRepository {
  findById(id: string): Promise<ProductMediaAsset | undefined>;
  findByProductAndHash(productId: string, sha256: string): Promise<ProductMediaAsset | undefined>;
  findBySourceCandidateId?(candidateId: string): Promise<ProductMediaAsset | undefined>;
  findByProductAndSourceUrl?(productId: string, sourceUrl: string, kind: ProductMediaAsset["kind"]): Promise<ProductMediaAsset | undefined>;
  attachCandidateProvenance?(
    productId: string,
    sha256: string,
    sourceUrl: string,
    provenance: {
      provider: string; candidateId: string; landingPageUrl: string; title: string; query: string;
      creator: string | null; creatorUrl: string | null; license: string | null;
      licenseVersion: string | null; licenseUrl: string | null; sourcePublisher: string | null;
    }
  ): Promise<ProductMediaAsset | undefined>;
  listByProduct(productId: string): Promise<ProductMediaAsset[]>;
  listLocalVolumeObjectKeys?(limit: number): Promise<{ keys: string[]; truncated: boolean }>;
  listByProducts?(productIds: string[]): Promise<ProductMediaAsset[]>;
  requestDeletion?(assetId: string, productId: string, command: ProductMediaDeletionRequestCommand): Promise<ProductMediaAsset | undefined>;
  claimDeletionCleanupBatch?(input: { limit: number; now: string; leaseUntil: string }): Promise<ProductMediaAsset[]>;
  completeDeletionCleanup?(input: { assetId: string; leaseUntil: string; completedAt: string }): Promise<boolean>;
  failDeletionCleanup?(input: { assetId: string; leaseUntil: string; failedAt: string; nextAttemptAt: string; errorType: string }): Promise<boolean>;
  nextDeletionCleanupAt?(): Promise<string | undefined>;
  save(asset: ProductMediaAsset): Promise<ProductMediaAsset>;
  /**
   * Implementations must atomically update the asset and append its immutable rights-audit row.
   * Repositories without that transaction must omit this method so the HTTP route fails closed.
   */
  reviewRights?(assetId: string, productId: string, review: ProductMediaRightsReviewCommand): Promise<ProductMediaAsset | undefined>;
  listRightsAudits?(productId: string, assetId: string): Promise<ProductMediaRightsAudit[]>;
  /** Atomically persists an identity decision and its immutable audit record. */
  reviewIdentity?(assetId: string, productId: string, review: ProductMediaIdentityReviewCommand): Promise<ProductMediaAsset | undefined>;
  listIdentityAudits?(productId: string, assetId: string): Promise<ProductMediaIdentityAudit[]>;
  getCurrentProductIdentitySnapshot?(productId: string): Promise<{ snapshot: ProductMediaIdentitySnapshot; hash: string } | undefined>;
  getCurrentProductIdentitySnapshots?(productIds: string[]): Promise<Array<{ productId: string; snapshot: ProductMediaIdentitySnapshot; hash: string }>>;
}

export interface ProductMediaIngestionPolicy {
  maxImageBytes: number;
  maxVideoBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  maxTranscodedVideoBytes?: number;
  maxTranscodeDurationSeconds?: number;
  transcodeTimeoutMs?: number;
}

export interface ProductMediaIngestionResult {
  stored: ProductMediaAsset[];
  skipped: Array<{ url: string; reason: string }>;
}

const MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "video/mp4"] as const;
type SupportedMime = typeof MIME_TYPES[number];
const EXTENSION: Record<SupportedMime, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4"
};

const detectMime = (bytes: Uint8Array): SupportedMime | undefined =>
  MIME_TYPES.find((mimeType) => isStructurallyValidMedia(mimeType, bytes));

/** Keep database and transport details out of persisted media skip reasons. */
const safeErrorType = (error: unknown): string =>
  error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)
    ? error.name
    : "UnknownError";

const validateProductId = (productId: string): void => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(productId)) {
    throw new Error("A valid product UUID is required.");
  }
};

/**
 * Downloads and stores product-owned media. This deliberately does not create content.
 * Callers must only invoke it for products that passed non-media affiliate eligibility
 * checks; final publish selection must still validate offer, commission, score and media.
 */
export class ProductMediaIngestionService {
  constructor(
    private readonly storage: ProductMediaStorageClient,
    private readonly assets: ProductMediaAssetRepository,
    private readonly policy: ProductMediaIngestionPolicy,
    private readonly fetcher: typeof fetchPublicHttps = fetchPublicHttps,
    private readonly transcoder: typeof transcodeWebmToMp4 = transcodeWebmToMp4
  ) {
    for (const [name, value] of Object.entries(policy)) {
      if (name.endsWith("Bytes") && (!Number.isSafeInteger(value) || value <= 0)) {
        throw new Error(`Product media policy ${name} must be a positive safe integer.`);
      }
    }
  }

  async ingest(input: {
    productId: string;
    nonMediaEligibilityPassed: boolean;
    candidates: Array<ProductMediaCandidate & {
      importProvenance?: { provider: "shopee-affiliate-csv"; sourceReference?: string; importedAt: string };
      provenance?: {
        provider: string; candidateId: string; landingPageUrl: string; title: string; query: string;
        creator: string | null; creatorUrl: string | null; license: string | null;
        licenseVersion: string | null; licenseUrl: string | null; sourcePublisher: string | null;
      };
    }>;
    transport?: Pick<SafePublicHttpsFetchOptions, "fetchImpl" | "resolveHost" | "allowedHosts">;
  }): Promise<ProductMediaIngestionResult> {
    validateProductId(input.productId);
    if (!input.nonMediaEligibilityPassed) {
      throw new Error("Product must pass non-media affiliate eligibility before media ingestion.");
    }

    const stored: ProductMediaAsset[] = [];
    const skipped: Array<{ url: string; reason: string }> = [];
    // Video is the preferred campaign format. Do not require an image before
    // ingesting a valid video; image candidates are useful fallback media only.
    const orderedCandidates = [...input.candidates].sort((left, right) =>
      left.kind === right.kind ? 0 : left.kind === "video" ? -1 : 1
    );
    for (const candidate of orderedCandidates) {
      try {
        // A previously ingested provider candidate is immutable for this candidate ID.
        // Reuse its persisted asset before downloading bytes again; this avoids repeated
        // source-network transfer and unnecessary Supabase Storage writes on later cycles.
        if (candidate.provenance && this.assets.findBySourceCandidateId) {
          const existingCandidateAsset = await this.assets.findBySourceCandidateId(candidate.provenance.candidateId);
          if (existingCandidateAsset) {
            // A provider candidate is product-scoped. Never let a stale or mismatched
            // provenance reference make another product's asset appear reusable here.
            if (existingCandidateAsset.productId !== input.productId) {
              skipped.push({ url: candidate.url, reason: "candidate_asset_product_mismatch" });
              continue;
            }
            stored.push(existingCandidateAsset);
            continue;
          }
        }
        // Explicit catalog URLs do not carry provider candidate IDs. Reuse their
        // product-scoped persisted asset before fetching bytes, otherwise every
        // autonomous cycle downloads the same image/video again just to re-check hash.
        if (!candidate.provenance && this.assets.findByProductAndSourceUrl) {
          const existingSourceAsset = await this.assets.findByProductAndSourceUrl(
            input.productId, candidate.url, candidate.kind
          );
          if (existingSourceAsset) {
            stored.push(existingSourceAsset);
            continue;
          }
        }
        const limit = candidate.kind === "video" ? this.policy.maxVideoBytes : this.policy.maxImageBytes;
        const response = await this.fetcher(candidate.url, {
          maxBytes: limit,
          timeoutMs: this.policy.timeoutMs,
          maxRedirects: this.policy.maxRedirects,
          ...input.transport
        });
        if (response.status < 200 || response.status >= 300) throw new Error("Media source returned an unsuccessful status.");
        let mediaBytes = response.bytes;
        let mimeType = detectMime(mediaBytes);
        if (!mimeType && candidate.kind === "video" && hasWebmEbmlSignature(mediaBytes)) {
          mediaBytes = await this.transcoder(mediaBytes, {
            maxInputBytes: limit,
            maxOutputBytes: this.policy.maxTranscodedVideoBytes ?? limit,
            maxDurationSeconds: this.policy.maxTranscodeDurationSeconds ?? 30,
            timeoutMs: this.policy.transcodeTimeoutMs ?? 30_000
          });
          mimeType = detectMime(mediaBytes);
        }
        if (!mimeType) throw new Error("Downloaded bytes are not a supported, structurally valid image, MP4, or convertible WebM.");
        if ((candidate.kind === "image") !== mimeType.startsWith("image/")) {
          throw new Error("Downloaded media kind does not match the extracted candidate.");
        }
        const storedByteLimit = candidate.kind === "video" ? (this.policy.maxTranscodedVideoBytes ?? limit) : limit;
        if (mediaBytes.byteLength > storedByteLimit) throw new Error("Downloaded or transcoded media exceeds configured size limit.");

        const technicalMetadata: ProductMediaTechnicalMetadata = extractProductMediaTechnicalMetadata(mimeType, mediaBytes);
        const sha256 = createHash("sha256").update(mediaBytes).digest("hex");
        const prior = await this.assets.findByProductAndHash(input.productId, sha256);
        if (prior) {
          if (candidate.provenance && !prior.sourceCandidateId && prior.rightsStatus === "unverified" && this.assets.attachCandidateProvenance) {
            const linked = await this.assets.attachCandidateProvenance(input.productId, sha256, candidate.url, candidate.provenance);
            if (linked) {
              stored.push(linked);
              continue;
            }
            skipped.push({ url: candidate.url, reason: "existing_asset_provenance_could_not_be_safely_linked" });
            continue;
          }
          if (candidate.provenance && prior.sourceCandidateId !== candidate.provenance.candidateId) {
            skipped.push({ url: candidate.url, reason: "existing_asset_has_conflicting_candidate_provenance_or_verified_rights" });
            continue;
          }
          stored.push(prior);
          continue;
        }
        const id = randomUUID();
        // Isolate concurrent uploads: a losing duplicate insert must never remove the winner's object.
        const objectKey = `products/${input.productId}/${sha256}-${randomUUID()}.${EXTENSION[mimeType]}`;
        const savedObject = await this.storage.upload({ key: objectKey, bytes: mediaBytes, contentType: mimeType, upsert: true });
        const asset: ProductMediaAsset = {
          id, productId: input.productId, kind: candidate.kind, bucket: savedObject.bucket,
          storageBackend: savedObject.backend ?? "supabase", objectKey: savedObject.key, mimeType, byteSize: mediaBytes.byteLength,
          ...technicalMetadata, sha256, sourceUrl: candidate.url,
          sourceImportProvider: candidate.importProvenance?.provider ?? null,
          sourceImportReference: candidate.importProvenance?.sourceReference ?? null,
          sourceImportedAt: candidate.importProvenance?.importedAt ?? null,
          sourcePublisher: candidate.provenance?.sourcePublisher ?? null,
          sourceProvider: candidate.provenance?.provider ?? null,
          sourceCandidateId: candidate.provenance?.candidateId ?? null,
          sourceLandingPageUrl: candidate.provenance?.landingPageUrl ?? null,
          sourceTitle: candidate.provenance?.title ?? null,
          sourceQuery: candidate.provenance?.query ?? null,
          sourceCreator: candidate.provenance?.creator ?? null,
          sourceCreatorUrl: candidate.provenance?.creatorUrl ?? null,
          sourceLicense: candidate.provenance?.license ?? null,
          sourceLicenseVersion: candidate.provenance?.licenseVersion ?? null,
          sourceLicenseUrl: candidate.provenance?.licenseUrl ?? null,
          rightsStatus: "unverified",
          rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null, createdAt: new Date().toISOString()
        };
        try {
          const persisted = await this.assets.save(asset);
          // A concurrent insert may return the winning row instead of throwing.
          // Remove only this worker's uniquely named object when that happens.
          if (persisted.objectKey !== savedObject.key) {
            try { await this.storage.remove(savedObject.key); } catch {}
          }
          stored.push(persisted);
        } catch (error) {
          try { await this.storage.remove(savedObject.key); } catch {}
          throw error;
        }
      } catch (error) {
        skipped.push({ url: candidate.url, reason: `Media ingestion failed (${safeErrorType(error)}).` });
      }
    }
    return { stored, skipped };
  }
}
