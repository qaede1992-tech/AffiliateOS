import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AffiliateOffer, Campaign, Content, Product, TrackingLink } from "@affiliateos/shared";
import { buildPublicShopProductUrl, CampaignOrchestrator, DeterministicCampaignContentGenerator } from "../../src/domain/campaign-orchestrator.js";
import { hashProductMediaIdentitySnapshot } from "../../src/domain/product-media-identity-snapshot.js";
import { AutonomousRunService } from "../../src/domain/autonomous-run-service.js";
import { InMemoryAutonomousRunRepository } from "../../src/domain/autonomous-run.js";
import type { ScoredOpportunity } from "../../src/domain/opportunity-scoring.js";

const product: Product = {
  id: "product-1", marketplaceId: "market-1", externalProductId: "external-1", name: "Skincare Serum",
  description: "Daily skincare serum", category: "skincare", priceCents: 5000, currency: "USD", ratingMilli: 4600,
  reviewCount: 1200, soldCount: 8500, productUrl: "https://example.test/product-1", imageUrl: "https://cdn.example.test/skincare-serum.jpg", status: "active",
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};
const offer: AffiliateOffer = {
  id: "offer-1", productId: product.id, affiliateAccountId: "account-1", externalOfferId: "external-offer-1",
  priceCents: 5000, currency: "USD", commissionRateBps: 1200, availability: "in_stock", availabilityMetadata: {},
  affiliateUrl: "https://affiliate.example.test/offer-1", affiliateLinkStatus: "active", status: "active",
  createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z"
};
const opportunity: ScoredOpportunity = {
  product, offerId: offer.id, score: 82, breakdown: { commission: 20, demand: 20, audienceFit: 15, socialProof: 15, priceAppeal: 7, availability: 5, confidencePenalty: 0, total: 82 },
  reasons: ["Strong commission", "Strong demand"], disclaimer: "Scores are decision support only."
};
const campaign: Campaign = { id: "campaign-1", name: "Autonomous: Skincare Serum", objective: "Drive qualified affiliate traffic and conversions", status: "draft", audience: {}, createdAt: "2026-09-20T00:00:00.000Z", updatedAt: "2026-09-20T00:00:00.000Z" };
const attachment = { campaignId: campaign.id, affiliateOfferId: offer.id, createdAt: campaign.createdAt };
const link: TrackingLink = { id: "link-1", affiliateOfferId: offer.id, campaignId: campaign.id, code: "abc123", destinationUrl: offer.affiliateUrl!, status: "active", createdAt: campaign.createdAt, updatedAt: campaign.updatedAt };

class StubCampaigns {
  created = 0;
  async list() { return this.created ? [{ ...campaign, audience: { autonomousOrchestrationKey: "run-1" } }] : []; }
  async create(input: { audience: Campaign["audience"] }) { this.created += 1; return { ...campaign, audience: input.audience }; }
  async validateOfferForExecution() { return offer; }
  async attachOffer() { return attachment; }
}
class StubTracking {
  created = 0;
  codes: string[] = [];
  async list() { return this.created ? [link] : []; }
  async create(input: { code?: string }) { this.created += 1; if (input.code) this.codes.push(input.code); return link; }
}
class StubContent {
  created: Content[] = [];
  async list() { return this.created; }
  async validateProductForPublication() { return product; }
  async create(input: Record<string, unknown>) { const item = { id: `content-${this.created.length + 1}`, ...input } as unknown as Content; this.created.push(item); return item; }
  async update(id: string, input: Record<string, unknown>) { const current = this.created.find((item) => item.id === id); if (!current) throw new Error("content not found"); const next = { ...current, ...input } as Content; this.created[this.created.indexOf(current)] = next; return next; }
}
class StubMediaAssets {
  assets: any[] = [];
  async listByContent(contentId: string) { return this.assets.filter((asset) => asset.contentId === contentId); }
  async findById(id: string) { return this.assets.find((asset) => asset.id === id); }
  async save(asset: any) { this.assets.push(asset); return asset; }
}
const verifiedProductIdentitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
const verifiedProductMediaAssets = {
  async listByProduct() {
    return [{
      id: "verified-video-fixture", productId: product.id, kind: "video", bucket: "affiliate-media",
      objectKey: `products/${product.id}/verified.mp4`, mimeType: "video/mp4", byteSize: 1234,
      sha256: "verified-fixture", sourceUrl: "https://cdn.example.test/verified.mp4",
      sourcePublisher: "Example", rightsStatus: "verified", rightsBasis: "user_owned",
      rightsEvidenceUrl: "https://example.test/rights", rightsVerifiedAt: "2026-10-01T00:00:00.000Z",
      identityStatus: "verified", deletionStatus: "active", identityReviewedBy: "test-reviewer",
      identityReviewedAt: "2026-11-03T00:00:00.000Z",
      identityReviewReason: "Fixture product identity checked against the linked listing.",
      productIdentitySnapshot: verifiedProductIdentitySnapshot,
      productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(verifiedProductIdentitySnapshot),
      createdAt: "2026-10-01T00:00:00.000Z"
    }];
  },
  async getCurrentProductIdentitySnapshot() {
    return { snapshot: verifiedProductIdentitySnapshot, hash: hashProductMediaIdentitySnapshot(verifiedProductIdentitySnapshot) };
  }
};

class StubDistribution {
  scheduled: Content[] = [];
  listPublishers() { return [{ provider: "test", supports: () => true }]; }
  async validateBatch() {}
  async schedule(input: { content: Content; scheduledAt: string }) { this.scheduled.push(input.content); return { content: { ...input.content, status: "scheduled", scheduledAt: input.scheduledAt, socialAccountId: "social-1" }, account: { id: "social-1" }, scheduledAt: input.scheduledAt, publishable: false } as never; }
}

describe("campaign orchestrator", () => {
  it("builds a direct HTTPS Public Shop URL for a product reference", () => {
    assert.equal(buildPublicShopProductUrl("https://affiliateos.example/shop", "123"), "https://affiliateos.example/shop?query=123");
    assert.equal(buildPublicShopProductUrl(undefined, "123"), undefined);
    assert.equal(buildPublicShopProductUrl("https://affiliateos.example/shop", undefined), undefined);
  });

  it("adds a direct Public Shop product link to Instagram only when configured", async () => {
    const productWithReference = { ...product, referenceNumber: 123 };
    const opportunityWithReference = { ...opportunity, product: productWithReference };
    const instagramContent = new StubContent();
    instagramContent.validateProductForPublication = async () => productWithReference;
    await new CampaignOrchestrator(
      new StubCampaigns() as never,
      new StubTracking() as never,
      instagramContent as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      "https://affiliateos.example/shop"
    ).execute({
      opportunity: opportunityWithReference,
      offer,
      product: productWithReference,
      platforms: ["instagram"],
      draftOnly: true
    });
    assert.match(instagramContent.created[0]?.caption ?? "", /https:\/\/affiliateos\.example\/shop\?query=123/);

    const tiktokContent = new StubContent();
    tiktokContent.validateProductForPublication = async () => productWithReference;
    await new CampaignOrchestrator(
      new StubCampaigns() as never,
      new StubTracking() as never,
      tiktokContent as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      "https://affiliateos.example/shop"
    ).execute({
      opportunity: opportunityWithReference,
      offer,
      product: productWithReference,
      platforms: ["tiktok"],
      draftOnly: true
    });
    assert.doesNotMatch(tiktokContent.created[0]?.caption ?? "", /https:\/\/affiliateos\.example\/shop\?query=/);
    assert.match(tiktokContent.created[0]?.caption ?? "", /tautan di bio/);
  });

  it("revalidates the live product before creating campaign artifacts", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent() as StubContent & { validateProductForPublication: () => Promise<never> };
    content.validateProductForPublication = async () => { throw new Error("PRODUCT_NOT_ACTIVE"); };
    await assert.rejects(
      () => new CampaignOrchestrator(campaigns as never, new StubTracking() as never, content as never).execute({ opportunity, offer, product, platforms: ["tiktok"] }),
      /PRODUCT_NOT_ACTIVE/
    );
    assert.equal(campaigns.created, 0);
    assert.equal(content.created.length, 0);
  });

  it("revalidates the live affiliate offer before creating campaign artifacts", async () => {
    const campaigns = new StubCampaigns();
    campaigns.validateOfferForExecution = async () => { throw new Error("AFFILIATE_LINK_EXPIRED"); };
    const content = new StubContent();
    await assert.rejects(
      () => new CampaignOrchestrator(campaigns as never, new StubTracking() as never, content as never).execute({ opportunity, offer, product, platforms: ["tiktok"] }),
      /AFFILIATE_LINK_EXPIRED/
    );
    assert.equal(campaigns.created, 0);
    assert.equal(content.created.length, 0);
  });

  it("fails closed before creating artifacts when autonomous social media identity storage is missing", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    await assert.rejects(
      () => new CampaignOrchestrator(campaigns as never, new StubTracking() as never, content as never)
        .execute({ opportunity, offer, product, idempotencyKey: "missing-media-repository-run", platforms: ["instagram"] }),
      /Product media identity repository is required before autonomous social campaign creation/
    );
    assert.equal(campaigns.created, 0);
    assert.equal(content.created.length, 0);
  });

  it("allows an autonomous Instagram campaign with a current, publishable image and no video", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const mediaAssets = new StubMediaAssets();
    const identitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
    const imageAsset = {
      id: "verified-image-1", productId: product.id, kind: "image", bucket: "affiliate-media",
      objectKey: `products/${product.id}/verified-image.jpg`, mimeType: "image/jpeg", byteSize: 1234,
      width: 1024, height: 1024, sha256: "image-hash", sourceUrl: "https://cdn.example.test/image.jpg",
      sourcePublisher: "Example publisher", sourceProvider: "licensed-catalog",
      rightsStatus: "verified", rightsBasis: "user_owned", rightsEvidenceUrl: "https://example.test/rights",
      rightsVerifiedAt: "2026-10-01T00:00:00.000Z", identityStatus: "verified", deletionStatus: "active",
      identityReviewedBy: "test-reviewer", identityReviewedAt: "2026-11-03T00:00:00.000Z",
      identityReviewReason: "Fixture product identity checked against the linked listing.",
      productIdentitySnapshot: identitySnapshot,
      productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
      createdAt: "2026-10-01T00:00:00.000Z"
    };
    const productMediaAssets = {
      async listByProduct() { return [imageAsset]; },
      async getCurrentProductIdentitySnapshot() { return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }; }
    };
    const result = await new CampaignOrchestrator(
      campaigns as never, new StubTracking() as never, content as never, undefined, undefined, undefined,
      mediaAssets as never, undefined, productMediaAssets as never
    ).execute({
      opportunity, offer, product, idempotencyKey: "instagram-image-required-run", platforms: ["instagram"]
    });

    assert.equal(result.content.length, 1);
    assert.equal(result.content[0]?.mediaAssetIds?.length, 1);
    assert.equal(mediaAssets.assets[0]?.kind, "image");
  });

  it("allows autonomous TikTok campaign creation when the stored video has unverified rights but current product identity is verified", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const identitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
    const unverifiedVideo = {
      id: "video-unverified-only", productId: product.id, kind: "video", bucket: "affiliate-media",
      objectKey: `products/${product.id}/unverified.mp4`, mimeType: "video/mp4", byteSize: 1234,
      sha256: "unverified", sourceUrl: "https://cdn.example.test/video.mp4",
      sourcePublisher: null, rightsStatus: "unverified", rightsBasis: null,
      rightsEvidenceUrl: null, rightsVerifiedAt: null, identityStatus: "verified", deletionStatus: "active",
      identityReviewedBy: "test-reviewer", identityReviewedAt: "2026-11-03T00:00:00.000Z",
      identityReviewReason: "Fixture product identity checked against the linked listing.",
      productIdentitySnapshot: identitySnapshot, productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
      createdAt: "2026-10-01T00:00:00.000Z"
    };
    const productMediaAssets = {
      async listByProduct() { return [unverifiedVideo]; },
      async getCurrentProductIdentitySnapshot() { return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }; }
    };
    const result = await new CampaignOrchestrator(
      campaigns as never, new StubTracking() as never, content as never,
      undefined, undefined, undefined, undefined, undefined, productMediaAssets as never
    ).execute({ opportunity, offer, product, idempotencyKey: "unverified-video-run", platforms: ["tiktok"] });
    assert.equal(result.content.length, 1);
    assert.equal(campaigns.created, 1);
    assert.equal(content.created.length, 1);
  });

  it("still requires a stored product video for autonomous TikTok campaigns", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const productMediaAssets = { async listByProduct() { return []; } };
    await assert.rejects(
      () => new CampaignOrchestrator(
        campaigns as never,
        new StubTracking() as never,
        content as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        productMediaAssets as never
      ).execute({
        opportunity,
        offer,
        product,
        idempotencyKey: "tiktok-video-required-run",
        platforms: ["tiktok"]
      }),
      /stored, validated product video is required before autonomous social campaign creation/
    );

    assert.equal(campaigns.created, 0);
    assert.equal(content.created.length, 0);
  });

  it("attaches the validated stored video as the sole Instagram campaign media asset", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const mediaAssets = new StubMediaAssets();
    const identitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
    const videoAsset = { id: "video-asset-1", productId: product.id, kind: "video", bucket: "affiliate-media", objectKey: `products/${product.id}/verified-hash.mp4`, mimeType: "video/mp4", byteSize: 1234, sha256: "abc", sourceUrl: "https://cdn.example.test/video.mp4", sourcePublisher: "Example", rightsStatus: "verified", rightsBasis: "user_owned", rightsEvidenceUrl: "https://example.test/rights", rightsVerifiedAt: "2026-10-01T00:00:00.000Z", identityStatus: "verified", deletionStatus: "active", identityReviewedBy: "test-reviewer", identityReviewedAt: "2026-11-03T00:00:00.000Z", identityReviewReason: "Fixture product identity checked against the linked listing.", productIdentitySnapshot: identitySnapshot, productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot), createdAt: "2026-10-01T00:00:00.000Z" };
    const unverifiedVideoAsset = { ...videoAsset, id: "video-unverified-first", objectKey: `products/${product.id}/unverified-first.mp4`, rightsStatus: "unverified", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null, sourcePublisher: null };
    const productMediaAssets = {
      async listByProduct() { return [unverifiedVideoAsset, videoAsset]; },
      async getCurrentProductIdentitySnapshot() { return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }; }
    };
    const result = await new CampaignOrchestrator(
      campaigns as never, new StubTracking() as never, content as never, undefined, undefined, undefined,
      mediaAssets as never, undefined, productMediaAssets as never
    ).execute({ opportunity, offer, product, idempotencyKey: "instagram-video-run", platforms: ["instagram"] });
    assert.equal(result.content.length, 1);
    assert.deepEqual(result.content[0]?.mediaAssetIds, [mediaAssets.assets[0]?.id]);
    assert.equal(mediaAssets.assets[0]?.kind, "video");
    assert.equal(mediaAssets.assets[0]?.source, "object-storage");
    assert.equal(mediaAssets.assets[0]?.reference, `affiliate-media/products/${product.id}/unverified-first.mp4`);
  });

  it("allows autonomous Instagram campaign creation for Shopee media with unverified rights", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const identitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
    const imageAsset = {
      id: "shopee-image-1", productId: product.id, kind: "image", bucket: "local-volume",
      storageBackend: "local_volume", objectKey: "shopee-image-object", mimeType: "image/jpeg",
      byteSize: 1024, width: 1024, height: 1024, sha256: "a".repeat(64),
      sourceUrl: "https://down-id.img.susercontent.com/file/image.jpg",
      sourcePublisher: "Shopee Indonesia public product listing",
      sourceProvider: "external_public_listing",
      sourceLandingPageUrl: "https://shopee.co.id/product/123/456",
      rightsStatus: "unverified", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
      identityStatus: "verified", deletionStatus: "active", identityReviewedBy: "test-reviewer",
      identityReviewedAt: "2026-11-03T00:00:00.000Z",
      identityReviewReason: "Product identity reviewed against the Shopee listing.",
      productIdentitySnapshot: identitySnapshot,
      productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
      createdAt: "2026-10-01T00:00:00.000Z"
    };
    const productMediaAssets = {
      async listByProduct() { return [imageAsset]; },
      async getCurrentProductIdentitySnapshot() { return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }; }
    };
    const result = await new CampaignOrchestrator(
      campaigns as never, new StubTracking() as never, content as never, undefined, undefined, undefined,
      undefined, undefined, productMediaAssets as never, true
    ).execute({ opportunity, offer, product, idempotencyKey: "instagram-shopee-unverified-run", platforms: ["instagram"] });
    assert.equal(result.content.length, 1);
    assert.equal(campaigns.created, 1);
    assert.equal(content.created.length, 1);
  });

  it("attaches Shopee media with unverified rights to a manual Instagram draft", async () => {
    const content = new StubContent();
    const mediaAssets = new StubMediaAssets();
    const productWithoutImage = { ...product, imageUrl: undefined };
    content.validateProductForPublication = async () => productWithoutImage;
    const identitySnapshot = { version: 1 as const, productName: product.name, externalProductId: product.externalProductId, brand: null, model: null, sku: null, variant: null };
    const imageAsset = {
      id: "shopee-image-manual-draft", productId: product.id, kind: "image", bucket: "local-volume",
      storageBackend: "local_volume", objectKey: "shopee-image-manual-draft", mimeType: "image/jpeg",
      byteSize: 1024, width: 1024, height: 1024, sha256: "b".repeat(64),
      sourceUrl: "https://down-id.img.susercontent.com/file/image.jpg",
      sourcePublisher: "Shopee Indonesia public product listing",
      sourceProvider: "external_public_listing",
      sourceLandingPageUrl: "https://shopee.co.id/product/123/456",
      rightsStatus: "unverified", rightsBasis: null, rightsEvidenceUrl: null, rightsVerifiedAt: null,
      identityStatus: "verified", deletionStatus: "active", identityReviewedBy: "test-reviewer",
      identityReviewedAt: "2026-11-03T00:00:00.000Z",
      identityReviewReason: "Product identity reviewed against the Shopee listing.",
      productIdentitySnapshot: identitySnapshot,
      productIdentitySnapshotHash: hashProductMediaIdentitySnapshot(identitySnapshot),
      createdAt: "2026-10-01T00:00:00.000Z"
    };
    const productMediaAssets = {
      async listByProduct() { return [imageAsset]; },
      async getCurrentProductIdentitySnapshot() { return { snapshot: identitySnapshot, hash: hashProductMediaIdentitySnapshot(identitySnapshot) }; }
    };
    const result = await new CampaignOrchestrator(
      new StubCampaigns() as never, new StubTracking() as never, content as never, undefined, undefined, undefined,
      mediaAssets as never, undefined, productMediaAssets as never, true
    ).execute({
      opportunity: { ...opportunity, product: productWithoutImage },
      offer,
      product: productWithoutImage,
      platforms: ["instagram"],
      manualDraft: true
    });

    assert.equal(result.content.length, 1);
    assert.equal(result.content[0]?.mediaAssetIds?.length ?? 0, 1);
    assert.equal(mediaAssets.assets.length, 1);
  });

  it("generates new campaign copy from the revalidated live product snapshot", async () => {
    const campaigns = new StubCampaigns();
    const content = new StubContent();
    const liveProduct: Product = {
      ...product,
      name: "Updated Serum Name",
      description: "Updated product description"
    };
    content.validateProductForPublication = async () => liveProduct;

    const result = await new CampaignOrchestrator(
      campaigns as never,
      new StubTracking() as never,
      content as never
    ).execute({ opportunity, offer, product, platforms: ["tiktok"] });

    assert.equal(result.content[0]?.title, liveProduct.name);
    assert.match(result.content[0]?.caption ?? "", /Updated Serum Name/);
    assert.match(result.content[0]?.script ?? "", /Updated Serum Name/);
    assert.match(result.content[0]?.script ?? "", /Updated product description/);
  });

  it("connects a selected opportunity to campaign, tracking, and platform-specific content", async () => {
    const content = new StubContent();
    const result = await new CampaignOrchestrator(new StubCampaigns() as never, new StubTracking() as never, content as never).execute({ opportunity, offer, product, audience: ["skincare"], platforms: ["tiktok", "instagram", "tiktok"] });
    assert.equal(result.campaign.id, campaign.id);
    assert.deepEqual(result.campaign.audience.audience, ["skincare"]);
    assert.equal(result.campaign.audience.marketplaceId, product.marketplaceId);
    assert.equal(result.offerAttachment.affiliateOfferId, offer.id);
    assert.equal(result.trackingLink.destinationUrl, offer.affiliateUrl);
    assert.equal(result.content.length, 2);
    assert.deepEqual(result.content.map((item) => item.platform), ["tiktok", "instagram"]);
    assert.equal(content.created.length, 2);
    assert.equal(result.distribution.length, 0);
  });

  it("schedules media-backed Instagram content when an explicit schedule is requested", async () => {
    const content = new StubContent();
    const mediaAssets = new StubMediaAssets();
    const distribution = new StubDistribution();
    const scheduledAt = "2026-09-21T12:00:00.000Z";
    const result = await new CampaignOrchestrator(new StubCampaigns() as never, new StubTracking() as never, content as never, undefined, distribution as never, undefined, mediaAssets as never).execute({ opportunity, offer, product, platforms: ["instagram"], scheduledAt });
    assert.equal(distribution.scheduled.length, 1);
    assert.equal(result.distribution.length, 1);
    assert.equal(result.content[0]?.status, "scheduled");
    assert.equal(result.content[0]?.scheduledAt, scheduledAt);
  });

  it("rejects a scheduled campaign when no requested platform is publishable", async () => {
    const content = new StubContent();
    content.validateProductForPublication = async () => ({ ...product, imageUrl: undefined });
    const mediaAssets = new StubMediaAssets();
    const distribution = new StubDistribution();
    await assert.rejects(
      () => new CampaignOrchestrator(
        new StubCampaigns() as never,
        new StubTracking() as never,
        content as never,
        undefined,
        distribution as never,
        undefined,
        mediaAssets as never
      ).execute({
        opportunity,
        offer,
        product,
        platforms: ["tiktok"],
        scheduledAt: "2026-09-21T12:00:00.000Z"
      }),
      /at least one publishable social destination/
    );
    assert.equal(distribution.scheduled.length, 0);
  });

  it("uses a deterministic tracking code for an orchestration key", async () => {
    const tracking = new StubTracking();
    const content = new StubContent();
    await new CampaignOrchestrator(new StubCampaigns() as never, tracking as never, content as never, undefined, undefined, undefined, undefined, undefined, verifiedProductMediaAssets as never).execute({
      opportunity, offer, product, idempotencyKey: "stable-run", platforms: ["tiktok"]
    });
    assert.equal(tracking.codes.length, 1);
    assert.match(tracking.codes[0]!, /^auto-[a-f0-9]{32}$/);
  });

  it("is idempotent for a supplied orchestration key", async () => {
    const campaigns = new StubCampaigns();
    const tracking = new StubTracking();
    const content = new StubContent();
    const orchestrator = new CampaignOrchestrator(campaigns as never, tracking as never, content as never, undefined, undefined, undefined, undefined, undefined, verifiedProductMediaAssets as never);
    const input = { opportunity, offer, product, idempotencyKey: "run-1", platforms: ["tiktok", "instagram"] as const };
    const first = await orchestrator.execute(input);
    const second = await orchestrator.execute(input);
    assert.equal(campaigns.created, 1);
    assert.equal(tracking.created, 1);
    assert.equal(content.created.length, 2);
    assert.equal(first.campaign.id, second.campaign.id);
    assert.deepEqual(first.content.map((item) => item.id), second.content.map((item) => item.id));
  });

  it("does not reuse an inactive tracking link", async () => {
    const campaigns = new StubCampaigns();
    const tracking = new StubTracking();
    tracking.list = async () => [{ ...link, status: "inactive" }];
    const content = new StubContent();
    const result = await new CampaignOrchestrator(campaigns as never, tracking as never, content as never, undefined, undefined, undefined, undefined, undefined, verifiedProductMediaAssets as never).execute({
      opportunity, offer, product, idempotencyKey: "inactive-link-run", platforms: ["tiktok"]
    });
    assert.equal(tracking.created, 1);
    assert.equal(result.trackingLink.status, "active");
  });

  it("avoids reusing a deterministic code occupied by an inactive link", async () => {
    const campaigns = new StubCampaigns();
    const tracking = new StubTracking();
    const baseCode = `auto-${createHash("sha256").update("occupied-code-run:offer-1:0").digest("hex").slice(0, 32)}`;
    tracking.list = async () => [{ ...link, status: "inactive", code: baseCode }];
    const content = new StubContent();
    await new CampaignOrchestrator(campaigns as never, tracking as never, content as never, undefined, undefined, undefined, undefined, undefined, verifiedProductMediaAssets as never).execute({
      opportunity, offer, product, idempotencyKey: "occupied-code-run", platforms: ["tiktok"]
    });
    assert.equal(tracking.created, 1);
    assert.notEqual(tracking.codes[0], baseCode);
    assert.match(tracking.codes[0]!, /^auto-[a-f0-9]{32}$/);
  });

  it("restores failed affiliate content to draft for retry", async () => {
    const campaigns = new StubCampaigns();
    const tracking = new StubTracking();
    const content = new StubContent();
    await content.create({
      id: "content-failed",
      productId: product.id,
      campaignId: campaign.id,
      platform: "tiktok",
      contentType: "affiliate-promotion",
      status: "failed",
      publishedAt: undefined
    });
    const result = await new CampaignOrchestrator(campaigns as never, tracking as never, content as never, undefined, undefined, undefined, undefined, undefined, verifiedProductMediaAssets as never).execute({
      opportunity, offer, product, platforms: ["tiktok"]
    });
    assert.equal(content.created.length, 1);
    assert.equal(result.content[0]?.id, "content-failed");
    assert.equal(result.content[0]?.status, "draft");
  });

  it("persists the autonomous run through orchestration completion", async () => {
    const runs = new InMemoryAutonomousRunRepository();
    const autonomousRuns = new AutonomousRunService(runs);
    const campaigns = new StubCampaigns();
    const tracking = new StubTracking();
    const content = new StubContent();
    const orchestrator = new CampaignOrchestrator(campaigns as never, tracking as never, content as never, undefined, undefined, autonomousRuns, undefined, undefined, verifiedProductMediaAssets as never);
    await orchestrator.execute({ opportunity, offer, product, idempotencyKey: "run-1", platforms: ["tiktok"] });
    const run = await runs.findByIdempotencyKey("run-1");
    assert.ok(run);
    assert.equal(run.status, "completed");
    assert.equal(run.campaignId, campaign.id);
    assert.equal(run.opportunityProductId, product.id);
    assert.equal(run.offerId, offer.id);
  });
  it("rejects an affiliate offer with an invalid expiry timestamp", async () => {
    const campaigns = new StubCampaigns();
    const invalidOffer = { ...offer, affiliateLinkExpiresAt: "not-a-timestamp" };
    campaigns.validateOfferForExecution = async () => invalidOffer;
    const content = new StubContent();
    await assert.rejects(
      () => new CampaignOrchestrator(campaigns as never, new StubTracking() as never, content as never).execute({
        opportunity, offer: invalidOffer, product, platforms: ["tiktok"]
      }),
      /non-expired affiliate link/
    );
    assert.equal(campaigns.created, 0);
    assert.equal(content.created.length, 0);
  });

  it("does not mark an unavailable autonomous run failed", async () => {
    const runs = new InMemoryAutonomousRunRepository();
    const autonomousRuns = new AutonomousRunService(runs);
    const now = new Date();
    const accepted = await autonomousRuns.accept({
      idempotencyKey: "busy-run",
      productId: product.id,
      offerId: offer.id,
      now
    });
    await autonomousRuns.claimProcessing(accepted.id, now);

    const orchestrator = new CampaignOrchestrator(
      new StubCampaigns() as never,
      new StubTracking() as never,
      new StubContent() as never,
      undefined,
      undefined,
      autonomousRuns,
      undefined,
      undefined,
      verifiedProductMediaAssets as never
    );

    await assert.rejects(
      orchestrator.execute({ opportunity, offer, product, idempotencyKey: "busy-run", platforms: ["tiktok"] }),
      /not currently available for execution/
    );
    const run = await runs.findById(accepted.id);
    assert.equal(run?.status, "processing");
    assert.equal(run?.attemptCount, 1);
  });

  it("recovers a stale autonomous run without duplicating campaign, tracking, or content", async () => {
    const runs = new InMemoryAutonomousRunRepository();
    const autonomousRuns = new AutonomousRunService(runs);
    const campaigns = new StubCampaigns();
    campaigns.created = 1;
    const tracking = new StubTracking();
    tracking.created = 1;
    const content = new StubContent();
    await content.create({ productId: product.id, campaignId: campaign.id, platform: "tiktok", contentType: "affiliate-promotion", status: "draft" });
    await content.create({ productId: product.id, campaignId: campaign.id, platform: "instagram", contentType: "affiliate-promotion", status: "draft" });

    const accepted = await autonomousRuns.accept({
      idempotencyKey: "run-1",
      productId: product.id,
      offerId: offer.id,
      now: new Date("2026-09-20T10:00:00.000Z")
    });
    const processing = await autonomousRuns.claimProcessing(accepted.id, new Date("2026-09-20T10:00:00.000Z"));
    await runs.save({
      ...processing.run,
      campaignId: campaign.id,
      updatedAt: "2026-09-20T10:00:00.000Z"
    });

    const orchestrator = new CampaignOrchestrator(
      campaigns as never,
      tracking as never,
      content as never,
      undefined,
      undefined,
      autonomousRuns,
      undefined,
      undefined,
      verifiedProductMediaAssets as never
    );
    const result = await orchestrator.execute({
      opportunity,
      offer,
      product,
      idempotencyKey: "run-1",
      platforms: ["tiktok", "instagram"]
    });

    assert.equal(result.campaign.id, campaign.id);
    assert.equal(campaigns.created, 1);
    assert.equal(tracking.created, 1);
    assert.equal(content.created.length, 2);
    assert.equal((await runs.findById(accepted.id))?.status, "completed");
  });

  it("connects scheduled autonomous campaign content to the publication worker", async () => {
    const repository = await import("../../src/domain/repository.js");
    const campaignRepository = new repository.InMemoryRepository<Campaign>();
    const campaignOffers = new repository.InMemoryCampaignOfferRepository();
    const affiliateOffers = new repository.InMemoryAffiliateOfferRepository();
    const trackingLinks = new repository.InMemoryTrackingLinkRepository();
    const clicks = new repository.InMemoryClickRepository();
    const contentRepository = new repository.InMemoryRepository<Content>();
    const products = new repository.InMemoryProductCatalogRepository();
    const accounts = new repository.InMemorySocialAccountRepository();
    const jobs = new (await import("../../src/domain/publication-job.js")).InMemoryPublicationJobRepository();
    const jobService = new (await import("../../src/domain/publication-job-service.js")).PublicationJobService(jobs);

    await products.save(product);
    await affiliateOffers.save(offer);
    await accounts.save({
      id: "social-1", platform: "instagram", accountReference: "test-account", status: "active", connection: {},
      createdAt: campaign.createdAt, updatedAt: campaign.updatedAt
    });

    const campaignService = new (await import("../../src/domain/campaigns.js")).CampaignService(
      campaignRepository, campaignOffers, affiliateOffers
    );
    const trackingService = new (await import("../../src/domain/campaigns.js")).TrackingService(
      trackingLinks, clicks, campaignRepository, affiliateOffers, campaignOffers
    );
    const contentService = new (await import("../../src/domain/content.js")).ContentService(
      contentRepository, campaignRepository, products
    );
    const publisher = {
      provider: "test",
      supports: (platform: string) => platform === "instagram",
      publish: async () => ({ status: "published" as const, externalPostId: "post-lifecycle-1" })
    };
    const distribution = new (await import("../../src/domain/distribution-engine.js")).DistributionEngine(
      contentService, accounts, [publisher], jobService
    );
    const mediaAssets = new (await import("../../src/domain/repository.js")).InMemoryMediaAssetRepository();
    const orchestrator = new CampaignOrchestrator(
      campaignService, trackingService, contentService, undefined, distribution, undefined, mediaAssets
    );

    const result = await orchestrator.execute({
      opportunity, offer, product, platforms: ["instagram"], scheduledAt: "2026-09-21T12:00:00.000Z"
    });
    const scheduledContent = result.content[0];
    assert.equal(scheduledContent?.status, "scheduled");
    assert.equal((await jobs.list()).length, 1);
    assert.equal((await jobs.list())[0]?.contentId, scheduledContent?.id);

    const worker = new (await import("../../src/domain/publication-worker.js")).PublicationWorker(
      jobs,
      jobService,
      new (await import("../../src/domain/publisher-executor.js")).PublisherExecutor(contentService, accounts, [publisher]),
      contentService
    );
    const published = await worker.runOnce(new Date("2026-09-21T13:00:00.000Z"));
    assert.deepEqual(published[0], {
      jobId: (await jobs.list())[0]!.id,
      contentId: scheduledContent!.id,
      status: "succeeded",
      externalPostId: "post-lifecycle-1"
    });
    assert.equal((await contentService.get(scheduledContent!.id)).status, "published");
  });

  it("rejects an explicitly ineligible offer before creating a tracking link", async () => {
    const repository = await import("../../src/domain/repository.js");
    const { TrackingService } = await import("../../src/domain/campaigns.js");
    const { DomainError } = await import("../../src/domain/errors.js");
    const campaigns = new repository.InMemoryRepository<Campaign>();
    const affiliateOffers = new repository.InMemoryAffiliateOfferRepository();
    const campaignOffers = new repository.InMemoryCampaignOfferRepository();
    const trackingLinks = new repository.InMemoryTrackingLinkRepository();
    const clicks = new repository.InMemoryClickRepository();

    await campaigns.save(campaign);
    await affiliateOffers.save({ ...offer, availabilityMetadata: { affiliateEligible: false } });
    await campaignOffers.save({ campaignId: campaign.id, affiliateOfferId: offer.id, createdAt: campaign.createdAt });

    const tracking = new TrackingService(trackingLinks, clicks, campaigns, affiliateOffers, campaignOffers);
    await assert.rejects(
      () => tracking.create({ affiliateOfferId: offer.id, campaignId: campaign.id, destinationUrl: offer.affiliateUrl! }),
      (error: unknown) => error instanceof DomainError && error.code === "AFFILIATE_OFFER_NOT_ELIGIBLE"
    );
    assert.equal((await trackingLinks.list()).length, 0);
  });


  it("attaches additional products and affiliate offers to a single content story", async () => {
    const secondProduct: Product = { ...product, id: "product-2", externalProductId: "external-2", name: "Hair Serum" };
    const secondOffer: AffiliateOffer = { ...offer, id: "offer-2", productId: secondProduct.id, externalOfferId: "external-offer-2", affiliateUrl: "https://affiliate.example.test/offer-2" };
    const content = new StubContent();
    content.validateProductForPublication = async (id?: string) => id === secondProduct.id ? secondProduct : product;
    const stories: Array<{ contentId: string; products: Array<{ productId: string; affiliateOfferId?: string; position: number; role: string }> }> = [];
    const storyService = {
      replaceProducts: async (contentId: string, products: Array<{ productId: string; affiliateOfferId?: string; position: number; role: string }>) => {
        stories.push({ contentId, products });
        return { content: content.created.find((item) => item.id === contentId)!, products };
      }
    };
    const campaigns = new StubCampaigns();
    campaigns.validateOfferForExecution = async (id?: string) => id === secondOffer.id ? secondOffer : offer;
    const result = await new CampaignOrchestrator(
      campaigns as never,
      new StubTracking() as never,
      content as never,
      undefined,
      undefined,
      undefined,
      undefined,
      storyService as never
    ).execute({
      opportunity,
      offer,
      product,
      platforms: ["tiktok"],
      storyProducts: [{ product: secondProduct, offer: secondOffer, role: "recommendation", position: 1 }]
    });
    assert.equal(result.content.length, 1);
    assert.equal(result.trackingLinks.length, 2);
    assert.equal(stories.length, 1);
    assert.deepEqual(stories[0]?.products.map((item) => item.productId), [product.id, secondProduct.id]);
    assert.deepEqual(stories[0]?.products.map((item) => item.affiliateOfferId), [offer.id, secondOffer.id]);
  });

  it("reconciles multi-product story membership during completed-run recovery without duplicating content or tracking", async () => {
    const secondProduct: Product = { ...product, id: "product-2", externalProductId: "external-2", name: "Hair Serum" };
    const secondOffer: AffiliateOffer = { ...offer, id: "offer-2", productId: secondProduct.id, externalOfferId: "external-offer-2", affiliateUrl: "https://affiliate.example.test/offer-2" };
    const runs = new InMemoryAutonomousRunRepository();
    const autonomousRuns = new AutonomousRunService(runs);
    const campaigns = new StubCampaigns();
    campaigns.validateOfferForExecution = async (id?: string) => id === secondOffer.id ? secondOffer : offer;
    const tracking = new StubTracking();
    tracking.list = async () => [
      link,
      ...(tracking.created >= 1 ? [{ ...link, id: "link-2", affiliateOfferId: secondOffer.id, destinationUrl: secondOffer.affiliateUrl! }] : [])
    ];
    const content = new StubContent();
    content.validateProductForPublication = async (id?: string) => id === secondProduct.id ? secondProduct : product;
    const stories: Array<Array<{ productId: string; affiliateOfferId?: string; position: number; role: string }>> = [];
    const storyService = {
      replaceProducts: async (_contentId: string, products: Array<{ productId: string; affiliateOfferId?: string; position: number; role: string }>) => {
        stories.push(products);
        return { content: content.created[0]!, products };
      }
    };
    const orchestrator = new CampaignOrchestrator(
      campaigns as never,
      tracking as never,
      content as never,
      undefined,
      undefined,
      autonomousRuns,
      undefined,
      storyService as never,
      verifiedProductMediaAssets as never
    );
    const input = {
      opportunity,
      offer,
      product,
      idempotencyKey: "run-1",
      platforms: ["tiktok"] as const,
      storyProducts: [{ product: secondProduct, offer: secondOffer, role: "recommendation" as const, position: 1 }]
    };

    await orchestrator.execute(input);
    const run = await runs.findByIdempotencyKey("run-1");
    assert.equal(run?.status, "completed");

    const firstContentCount = content.created.length;
    const firstTrackingCount = tracking.created;
    const firstStoryCount = stories.length;

    await orchestrator.execute(input);

    assert.equal(campaigns.created, 1);
    assert.equal(tracking.created, firstTrackingCount);
    assert.equal(content.created.length, firstContentCount);
    assert.equal(stories.length, firstStoryCount + 1);
    assert.equal(stories.at(-1)?.map((item) => item.productId).join(","), [product.id, secondProduct.id].join(","));
  });

  it("generates Indonesian campaign copy without exposing internal scoring reasons", () => {
    const productIdr: Product = {
      ...product,
      name: "Kursi Lipat Lesehan Sofa Lantai Minimalis Floor Chair",
      currency: "IDR",
      priceCents: 5_500_000
    };
    const offerIdr: AffiliateOffer = {
      ...offer,
      productId: productIdr.id,
      currency: "IDR",
      priceCents: 5_500_000
    };
    const generated = new DeterministicCampaignContentGenerator().generate({
      product: productIdr,
      offer: offerIdr,
      opportunity: { ...opportunity, product: productIdr, offerId: offerIdr.id, reasons: ["Strong commission potential"] },
      platform: "instagram"
    });

    assert.equal(generated.title, productIdr.name);
    assert.match(generated.caption, /Harga pada katalog saat ini/);
    assert.match(generated.caption, /Rp\s?55\.000/);
    assert.match(generated.script, /Sedang mencari/);
    assert.equal(generated.cta, "Lihat detail produk");
    assert.doesNotMatch(generated.caption, /Strong commission potential/);
  });


});
