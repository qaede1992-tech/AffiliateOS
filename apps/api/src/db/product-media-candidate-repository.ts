import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import { buildProductMediaIdentitySnapshot, hashProductMediaIdentitySnapshot } from "../domain/product-media-identity-snapshot.js";
import type { ProductMediaIdentitySnapshot } from "../domain/product-media-identity-snapshot.js";
import { MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE, MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE, type ProductMediaCandidateRecord, type ProductMediaCandidateRepository, type ProductMediaCandidateReviewAudit, type ProductMediaCandidateReviewCommand } from "../domain/product-media-candidate.js";
import { products, productMediaCandidates, productMediaCandidateReviewAudits } from "./schema.js";

type DatabaseExecutor = any;
type CandidateRow = typeof productMediaCandidates.$inferSelect;

const toCandidate = (row: CandidateRow): ProductMediaCandidateRecord => ({
  id: row.id, productId: row.productId, provider: row.provider, candidateHash: row.candidateHash,
  query: row.query, title: row.title, mediaKind: row.mediaKind as ProductMediaCandidateRecord["mediaKind"], imageUrl: row.imageUrl, videoUrl: row.videoUrl, landingPageUrl: row.landingPageUrl, sourceMetadata: row.sourceMetadata as ProductMediaCandidateRecord["sourceMetadata"],
  creator: row.creator, creatorUrl: row.creatorUrl, license: row.license,
  licenseVersion: row.licenseVersion, licenseUrl: row.licenseUrl, sourcePublisher: row.sourcePublisher,
  identityScore: row.identityScore, identityStatus: row.identityStatus as ProductMediaCandidateRecord["identityStatus"],
  identityReasons: row.identityReasons, reviewStatus: row.reviewStatus as ProductMediaCandidateRecord["reviewStatus"],
  rightsStatus: row.rightsStatus as ProductMediaCandidateRecord["rightsStatus"],
  reviewedBy: row.reviewedBy, reviewedAt: row.reviewedAt, reviewReason: row.reviewReason,
  reviewedProductIdentitySnapshot: row.reviewedProductIdentitySnapshot as ProductMediaCandidateRecord["reviewedProductIdentitySnapshot"],
  reviewedProductIdentitySnapshotHash: row.reviewedProductIdentitySnapshotHash,
  createdAt: row.createdAt, updatedAt: row.updatedAt
});

export class DrizzleProductMediaCandidateRepository implements ProductMediaCandidateRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async findById(candidateId: string): Promise<ProductMediaCandidateRecord | undefined> {
    const rows = await this.db.select().from(productMediaCandidates).where(eq(productMediaCandidates.id, candidateId)).limit(1);
    return rows[0] ? toCandidate(rows[0]) : undefined;
  }

  async saveMany(candidates: ProductMediaCandidateRecord[]): Promise<ProductMediaCandidateRecord[]> {
    if (candidates.length === 0) return [];
    const rows = await this.db.insert(productMediaCandidates).values(candidates.map((candidate) => ({
      ...candidate,
      imageUrl: candidate.mediaKind === "image" ? candidate.imageUrl : null,
      videoUrl: candidate.mediaKind === "video" ? candidate.videoUrl : null,
      creator: candidate.creator ?? null,
      creatorUrl: candidate.creatorUrl ?? null,
      license: candidate.license ?? null,
      licenseVersion: candidate.licenseVersion ?? null,
      licenseUrl: candidate.licenseUrl ?? null,
      sourcePublisher: candidate.sourcePublisher ?? null,
      identityReasons: candidate.identityReasons ?? [],
      reviewStatus: "pending",
      rightsStatus: "unverified",
      reviewedBy: null, reviewedAt: null, reviewReason: null
    }))).onConflictDoUpdate({
      target: [productMediaCandidates.productId, productMediaCandidates.provider, productMediaCandidates.candidateHash],
      setWhere: and(eq(productMediaCandidates.reviewStatus, "pending"), eq(productMediaCandidates.rightsStatus, "unverified")),
      set: {
        query: sql`excluded.query`, title: sql`excluded.title`, mediaKind: sql`excluded.media_kind`, imageUrl: sql`excluded.image_url`, videoUrl: sql`excluded.video_url`,
        landingPageUrl: sql`excluded.landing_page_url`, sourceMetadata: sql`excluded.source_metadata`, creator: sql`excluded.creator`, creatorUrl: sql`excluded.creator_url`,
        license: sql`excluded.license`, licenseVersion: sql`excluded.license_version`, licenseUrl: sql`excluded.license_url`,
        sourcePublisher: sql`excluded.source_publisher`, identityScore: sql`excluded.identity_score`,
        identityStatus: sql`excluded.identity_status`, identityReasons: sql`excluded.identity_reasons`,
        updatedAt: sql`excluded.updated_at`
      }
    }).returning();
    return rows.map(toCandidate);
  }

  async hasPendingByProductAndQuery(productId: string, query: string): Promise<boolean> {
    const rows = await this.db.select({ id: productMediaCandidates.id }).from(productMediaCandidates)
      .where(and(
        eq(productMediaCandidates.productId, productId),
        eq(productMediaCandidates.reviewStatus, "pending"),
        gte(productMediaCandidates.identityScore, MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE),
        eq(productMediaCandidates.query, query)
      )).limit(1);
    return rows.length > 0;
  }

  async listPendingByProduct(productId: string, limit = 20): Promise<ProductMediaCandidateRecord[]> {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = await this.db.select().from(productMediaCandidates)
      .where(and(eq(productMediaCandidates.productId, productId), eq(productMediaCandidates.reviewStatus, "pending"), or(eq(productMediaCandidates.provider, "external_public_listing"), gte(productMediaCandidates.identityScore, MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE), and(eq(productMediaCandidates.identityStatus, "review_required"), gte(productMediaCandidates.identityScore, MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE)))))
      .orderBy(desc(productMediaCandidates.createdAt)).limit(boundedLimit);
    return rows.map(toCandidate);
  }

  async listByProductAndReviewStatus(
    productId: string,
    status: ProductMediaCandidateRecord["reviewStatus"],
    limit = 50
  ): Promise<ProductMediaCandidateRecord[]> {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = await this.db.select().from(productMediaCandidates)
      .where(status === "pending"
        ? and(eq(productMediaCandidates.productId, productId), eq(productMediaCandidates.reviewStatus, status), or(eq(productMediaCandidates.provider, "external_public_listing"), gte(productMediaCandidates.identityScore, MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE), and(eq(productMediaCandidates.identityStatus, "review_required"), gte(productMediaCandidates.identityScore, MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE))))
        : and(eq(productMediaCandidates.productId, productId), eq(productMediaCandidates.reviewStatus, status)))
      .orderBy(desc(productMediaCandidates.createdAt)).limit(boundedLimit);
    return rows.map(toCandidate);
  }

  async review(candidateId: string, productId: string, command: ProductMediaCandidateReviewCommand): Promise<ProductMediaCandidateRecord | undefined> {
    const actorId = command.actorId.trim();
    const reason = command.reason.trim();
    if (!actorId || actorId.length > 255 || command.actorRole !== "admin" || reason.length < 20 || reason.length > 1000) {
      throw new Error("A valid administrator and a specific candidate identity review reason of at least 20 characters are required.");
    }
    return this.db.transaction(async (tx: DatabaseExecutor) => {
      const rows = await tx.select().from(productMediaCandidates).where(and(
        eq(productMediaCandidates.id, candidateId),
        eq(productMediaCandidates.productId, productId),
        eq(productMediaCandidates.reviewStatus, "pending")
      )).limit(1).for("update");
      const existing = rows[0];
      if (!existing) return undefined;
      if (command.status === "approved" && existing.provider !== "external_public_listing" && existing.identityScore < MINIMUM_PRODUCT_MEDIA_IDENTITY_SCORE && !(existing.identityStatus === "review_required" && existing.identityScore >= MINIMUM_MANUAL_REVIEW_IDENTITY_SCORE)) return undefined;
      const reviewedAt = new Date().toISOString();
      const nextStatus = command.status;
      let productIdentitySnapshot: ProductMediaIdentitySnapshot | null = null;
      let productIdentitySnapshotHash: string | null = null;
      if (command.status === "approved") {
        const productRows = await tx.select({
          name: products.name,
          externalProductId: products.externalProductId,
          discoverySignals: products.discoverySignals
        }).from(products).where(eq(products.id, productId)).limit(1);
        const product = productRows[0];
        if (!product) return undefined;
        productIdentitySnapshot = buildProductMediaIdentitySnapshot({
          productName: product.name,
          externalProductId: product.externalProductId,
          discoverySignals: product.discoverySignals
        });
        productIdentitySnapshotHash = hashProductMediaIdentitySnapshot(productIdentitySnapshot);
      }
      const updatedRows = await tx.update(productMediaCandidates).set({
        reviewStatus: nextStatus,
        reviewedBy: actorId,
        reviewedAt,
        reviewReason: reason,
        reviewedProductIdentitySnapshot: productIdentitySnapshot,
        reviewedProductIdentitySnapshotHash: productIdentitySnapshotHash,
        updatedAt: reviewedAt
      }).where(and(
        eq(productMediaCandidates.id, candidateId),
        eq(productMediaCandidates.productId, productId),
        eq(productMediaCandidates.reviewStatus, "pending")
      )).returning();
      const updated = updatedRows[0];
      if (!updated) return undefined;
      await tx.insert(productMediaCandidateReviewAudits).values({
        id: randomUUID(),
        candidateId,
        productId,
        actorId,
        actorRole: command.actorRole,
        action: nextStatus === "approved" ? "approve" : "reject",
        reason,
        previousStatus: "pending",
        newStatus: nextStatus,
        productIdentitySnapshot,
        productIdentitySnapshotHash,
        createdAt: reviewedAt
      });
      return toCandidate(updated);
    });
  }

  async listReviewAudits(productId: string, candidateId: string, limit = 50): Promise<ProductMediaCandidateReviewAudit[]> {
    const rows = await this.db.select().from(productMediaCandidateReviewAudits).where(and(
      eq(productMediaCandidateReviewAudits.productId, productId),
      eq(productMediaCandidateReviewAudits.candidateId, candidateId)
    )).orderBy(desc(productMediaCandidateReviewAudits.createdAt)).limit(Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.trunc(limit))) : 50);
    return rows.map((row: typeof productMediaCandidateReviewAudits.$inferSelect) => ({
      id: row.id, candidateId: row.candidateId, productId: row.productId, actorId: row.actorId,
      actorRole: "admin", action: row.action as ProductMediaCandidateReviewAudit["action"],
      reason: row.reason, previousStatus: "pending", newStatus: row.newStatus as ProductMediaCandidateReviewAudit["newStatus"],
      productIdentitySnapshot: row.productIdentitySnapshot as ProductMediaCandidateReviewAudit["productIdentitySnapshot"],
      productIdentitySnapshotHash: row.productIdentitySnapshotHash,
      createdAt: row.createdAt
    }));
  }
}
