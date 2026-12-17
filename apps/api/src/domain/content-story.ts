import type { ContentProduct, ContentStory, EntityId } from "@affiliateos/shared";
import { DomainError } from "./errors.js";
import { isExplicitlyAffiliateEligible } from "./opportunity-scoring.js";
import type { AffiliateOfferRepository, ContentProductRepository, ProductCatalogRepository, Repository, TrackingLinkRepository } from "./repository.js";
import type { MediaAssetRepository } from "./media-asset.js";
import type { Content } from "@affiliateos/shared";

export const isInstagramStoryAspectRatio = (widthPx?: number, heightPx?: number): boolean =>
  Number.isFinite(widthPx) && Number.isFinite(heightPx) &&
  Number(widthPx) > 0 && Number(heightPx) > 0 &&
  Math.abs(Number(widthPx) / Number(heightPx) - 9 / 16) <= 0.02;

export interface SetContentProductsInput {
  productId: EntityId;
  affiliateOfferId?: EntityId;
  position: number;
  role: ContentProduct["role"];
}

export class ContentStoryService {
  constructor(
    private readonly contents: Repository<Content>,
    private readonly products: ProductCatalogRepository,
    private readonly affiliateOffers: AffiliateOfferRepository,
    private readonly contentProducts: ContentProductRepository,
    private readonly trackingLinks: TrackingLinkRepository,
    private readonly mediaAssets: MediaAssetRepository
  ) {}

  async get(contentId: EntityId): Promise<ContentStory> {
    const content = await this.contents.findById(contentId);
    if (!content) throw new DomainError("CONTENT_NOT_FOUND", "The content does not exist.", 404);
    const products = await this.contentProducts.listByContent(contentId);
    products.sort((a, b) => a.position - b.position);
    return { content, products };
  }

  async getHandoff(contentId: EntityId) {
    const story = await this.get(contentId);
    if (story.content.platform !== "instagram" || story.content.contentType !== "story") {
      throw new DomainError("INSTAGRAM_STORY_REQUIRED", "Manual Link Sticker handoff is only available for Instagram Story content.", 409);
    }

    const assets = await this.mediaAssets.listByContent(contentId);
    const attachedIds = new Set(story.content.mediaAssetIds ?? []);
    const attachedAssets = assets.filter((asset) => attachedIds.has(asset.id));
    const storyMediaAssets = attachedAssets.filter((asset) => asset.kind === "image" || asset.kind === "video");
    const verticalMedia = storyMediaAssets.find((asset) =>
      isInstagramStoryAspectRatio(asset.widthPx, asset.heightPx)
    );

    const products = await Promise.all(story.products.map(async (item) => {
      if (!item.affiliateOfferId) {
        return { ...item, linkStatus: "missing_offer" as const };
      }
      const offer = await this.affiliateOffers.findById(item.affiliateOfferId);
      const expiresAt = offer?.affiliateLinkExpiresAt
        ? Date.parse(offer.affiliateLinkExpiresAt)
        : undefined;
      if (!offer || offer.productId !== item.productId || offer.status !== "active" ||
          offer.affiliateLinkStatus !== "active" || !offer.affiliateUrl ||
          (expiresAt !== undefined && (!Number.isFinite(expiresAt) || expiresAt <= Date.now()))) {
        return { ...item, linkStatus: "unavailable" as const };
      }
      const link = await this.trackingLinks.findActiveForOffer(
        offer.id,
        offer.affiliateUrl,
        story.content.campaignId
      );
      return link
        ? { ...item, linkStatus: "ready" as const, trackingPath: `/r/${link.code}` }
        : { ...item, linkStatus: "tracking_link_missing" as const };
    }));

    return {
      contentId,
      mode: "manual_link_sticker" as const,
      manualLinkStickerRequired: true,
      apiCanAttachLinkSticker: false,
      media: {
        assetId: verticalMedia?.id,
        kind: verticalMedia?.kind === "image" || verticalMedia?.kind === "video" ? verticalMedia.kind : undefined,
        imageAssetId: verticalMedia?.kind === "image" ? verticalMedia.id : undefined,
        videoAssetId: verticalMedia?.kind === "video" ? verticalMedia.id : undefined,
        widthPx: verticalMedia?.widthPx,
        heightPx: verticalMedia?.heightPx,
        readyForStoryAspectRatio: Boolean(verticalMedia),
        attachedImageCount: attachedAssets.filter((asset) => asset.kind === "image").length,
        attachedVideoCount: attachedAssets.filter((asset) => asset.kind === "video").length
      },
      products
    };
  }

  async replaceProducts(contentId: EntityId, input: SetContentProductsInput[]): Promise<ContentStory> {
    await this.requireContent(contentId);
    const seen = new Set<string>();
    const items: ContentProduct[] = [];
    for (const item of input) {
      if (seen.has(item.productId)) throw new DomainError("DUPLICATE_CONTENT_PRODUCT", "A product can only appear once in a story.");
      seen.add(item.productId);
      const product = await this.products.findById(item.productId);
      if (!product) throw new DomainError("PRODUCT_NOT_FOUND", "The product does not exist.", 404);
      if (product.status !== "active") throw new DomainError("PRODUCT_NOT_ACTIVE", "Story recommendations require active products.");
      if (item.affiliateOfferId) {
        const offer = await this.affiliateOffers.findById(item.affiliateOfferId);
        if (!offer) throw new DomainError("AFFILIATE_OFFER_NOT_FOUND", "The affiliate offer does not exist.", 404);
        if (offer.productId !== product.id) throw new DomainError("AFFILIATE_OFFER_PRODUCT_MISMATCH", "The affiliate offer does not belong to the selected product.");
        if (offer.status !== "active") throw new DomainError("AFFILIATE_OFFER_NOT_ACTIVE", "Story recommendations require an active affiliate offer.");
        if (!isExplicitlyAffiliateEligible(offer)) throw new DomainError("AFFILIATE_OFFER_NOT_ELIGIBLE", "Story recommendations require an affiliate-eligible offer.");
        if (offer.affiliateLinkStatus !== "active" || !offer.affiliateUrl) throw new DomainError("AFFILIATE_LINK_NOT_ACTIVE", "Story recommendations require an active affiliate link.");
        if (offer.affiliateLinkExpiresAt) {
          const expiresAt = Date.parse(offer.affiliateLinkExpiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new DomainError("AFFILIATE_LINK_EXPIRED", "Story recommendations require a non-expired affiliate link.");
        }
      }
      items.push({ contentId, productId: product.id, affiliateOfferId: item.affiliateOfferId, position: item.position, role: item.role, createdAt: new Date().toISOString() });
    }
    await this.contentProducts.replaceForContent(contentId, items);
    return this.get(contentId);
  }

  private async requireContent(contentId: EntityId) {
    const content = await this.contents.findById(contentId);
    if (!content) throw new DomainError("CONTENT_NOT_FOUND", "The content does not exist.", 404);
    return content;
  }
}
