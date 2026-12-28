import { createHash, randomUUID } from "node:crypto";
import type { Product } from "@affiliateos/shared";
import { evaluateProductMediaIdentity } from "./product-media-catalog-search.js";
import type { ProductMediaCandidateRecord, ProductMediaCandidateRepository } from "./product-media-candidate.js";

export class ExternalProductMediaCandidateError extends Error {
  constructor(
    readonly code: "PRODUCT_NOT_FOUND" | "PRODUCT_INACTIVE" | "NOT_SHOPEE_PRODUCT" | "INVALID_SOURCE_URL" | "IDENTITY_NOT_MATCHED",
    message: string,
    readonly statusCode: number
  ) {
    super(message);
    this.name = "ExternalProductMediaCandidateError";
  }
}

export interface ExternalProductMediaCandidateInput {
  mediaKind: "image" | "video";
  mediaUrl: string;
  landingPageUrl: string;
  title: string;
  sourcePublisher?: string;
  galleryIndex?: number;
  /** Stable provider candidate ID supplied by discovery to make retries idempotent. */
  candidateId?: string;
}

const safePublicHttpsUrl = (value: string): string | undefined => {
  if (value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password ||
        !host.includes(".") || host === "localhost" ||
        /^(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
        /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
        host.endsWith(".local") || host.endsWith(".internal") ||
        host.endsWith(".test") || host.endsWith(".invalid") ||
        host.endsWith(".example") || host.endsWith(".localhost")) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
};

const isShopeeUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return url.protocol === "https:" && !url.username && !url.password &&
      (host === "shopee.co.id" || host.endsWith(".shopee.co.id") ||
       host === "shopee.com" || host.endsWith(".shopee.com"));
  } catch {
    return false;
  }
};

/**
 * Adds a public external listing as a review lead only. It never fetches media,
 * verifies rights, or creates a publishable asset.
 */
export class ExternalProductMediaCandidateService {
  constructor(
    private readonly products: { findById(id: string): Promise<Product | undefined> },
    private readonly candidates: ProductMediaCandidateRepository,
    private readonly now: () => Date = () => new Date()
  ) {}

  async register(productId: string, input: ExternalProductMediaCandidateInput): Promise<{ candidate: ProductMediaCandidateRecord; created: boolean }> {
    const product = await this.products.findById(productId);
    if (!product) throw new ExternalProductMediaCandidateError("PRODUCT_NOT_FOUND", "Product was not found.", 404);
    if (product.status !== "active") throw new ExternalProductMediaCandidateError("PRODUCT_INACTIVE", "Only active products can receive media candidates.", 409);
    if (!isShopeeUrl(product.productUrl)) throw new ExternalProductMediaCandidateError("NOT_SHOPEE_PRODUCT", "External listing intake is limited to Shopee products.", 400);

    const mediaUrl = safePublicHttpsUrl(input.mediaUrl);
    const landingPageUrl = safePublicHttpsUrl(input.landingPageUrl);
    if (!mediaUrl || !landingPageUrl || !isShopeeUrl(landingPageUrl)) {
      throw new ExternalProductMediaCandidateError("INVALID_SOURCE_URL", "Media and source URLs must be public HTTPS URLs, and the source page must be a public Shopee listing.", 400);
    }

    const sourceUrl = new URL(landingPageUrl);
    const listingPath = sourceUrl.pathname.split("/").filter(Boolean);
    let sellerId: string | null = null;
    let itemId: string | null = null;
    const productPathIndex = listingPath.indexOf("product");
    if (productPathIndex >= 0 && /^\d+$/.test(listingPath[productPathIndex + 1] ?? "") && /^\d+$/.test(listingPath[productPathIndex + 2] ?? "")) {
      sellerId = listingPath[productPathIndex + 1] ?? null;
      itemId = listingPath[productPathIndex + 2] ?? null;
    } else {
      const slug = listingPath.find((segment) => /(?:-i|\.i)\.\d+\.\d+/.test(segment));
      const ids = slug?.match(/(?:-i|\.i)\.(\d+)\.(\d+)/);
      sellerId = ids?.[1] ?? null;
      itemId = ids?.[2] ?? null;
    }
    const extraParams = sourceUrl.searchParams.get("extraParams");
    let nestedModelId: string | null = null;
    if (extraParams) {
      try {
        const parsedExtraParams: unknown = JSON.parse(extraParams);
        if (parsedExtraParams && typeof parsedExtraParams === "object" && !Array.isArray(parsedExtraParams)) {
          const values = parsedExtraParams as Record<string, unknown>;
          const candidateModelId = values.display_model_id ?? values.model_id;
          if (typeof candidateModelId === "string" || typeof candidateModelId === "number") {
            nestedModelId = String(candidateModelId);
          }
        }
      } catch {
        // Ignore malformed optional listing metadata; it must not block intake.
      }
    }
    const modelId = sourceUrl.searchParams.get("display_model_id") ??
      sourceUrl.searchParams.get("model_id") ??
      nestedModelId;
    const sourceMetadata = { marketplace: "shopee" as const, sellerId, itemId, modelId: modelId && /^\d+$/.test(modelId) ? modelId : null, galleryIndex: input.galleryIndex ?? null };

    const title = input.title.trim().slice(0, 500);
    if (!title) throw new ExternalProductMediaCandidateError("INVALID_SOURCE_URL", "A source listing title is required.", 400);
    const identity = product.discoverySignals?.productIdentity;
    const match = evaluateProductMediaIdentity({
      name: product.name,
      category: product.category,
      brand: identity?.brand,
      model: identity?.model,
      sku: identity?.sku,
      variant: identity?.variant
    }, title);
    // Shopee listing media is admitted as a discovery lead regardless of title,
    // brand, SKU, model, or seller overlap. Text matching is diagnostic only;
    // it is not a visual similarity score and never auto-approves identity.
    const extractSellerId = (value: string): string | null => {
      try {
        const segments = new URL(value).pathname.split("/").filter(Boolean);
        const productIndex = segments.indexOf("product");
        if (productIndex >= 0 && /^\d+$/.test(segments[productIndex + 1] ?? "")) return segments[productIndex + 1] ?? null;
        const listingSegment = segments.find((segment) => /(?:-i|\.i)\.\d+\.\d+/.test(segment));
        return listingSegment?.match(/(?:-i|\.i)\.(\d+)\.\d+/)?.[1] ?? null;
      } catch {
        return null;
      }
    };
    const productSellerId = extractSellerId(product.productUrl);
    const sourceSellerId = extractSellerId(landingPageUrl);
    const sameSellerEvidence = productSellerId !== null && sourceSellerId !== null && productSellerId === sourceSellerId;
    const identityStatus = "review_required" as const;
    const identityScore = match.score;
    const identityReasons = [
      ...match.reasons,
      "Skor ini hanya kemiripan teks judul, bukan skor visual. Kandidat Shopee diterima untuk pemeriksaan visual manusia tanpa syarat merek, SKU, model, penjual, atau ambang judul.",
      ...(sameSellerEvidence ? ["Seller ID sumber sama dengan seller produk; ini hanya informasi provenance, bukan bukti SKU yang sama."] : []),
      "Kemiripan visual 50–70% merupakan sasaran pemeriksaan manusia; sistem belum mengukur kemiripan visual secara otomatis."
    ];

    const now = this.now().toISOString();
    if (input.candidateId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.candidateId)) {
      throw new ExternalProductMediaCandidateError("INVALID_SOURCE_URL", "A stable candidate ID must be a valid UUID.", 400);
    }
    const candidateHash = createHash("sha256")
      .update(input.mediaKind + "|" + landingPageUrl + "|" + mediaUrl)
      .digest("hex");
    const candidateId = input.candidateId ?? randomUUID();
    const record: ProductMediaCandidateRecord = {
      id: candidateId,
      productId,
      provider: "external_public_listing",
      candidateHash,
      query: "external-public-listing",
      title,
      mediaKind: input.mediaKind,
      imageUrl: input.mediaKind === "image" ? mediaUrl : null,
      videoUrl: input.mediaKind === "video" ? mediaUrl : null,
      landingPageUrl,
      sourceMetadata,
      creator: null,
      creatorUrl: null,
      license: null,
      licenseVersion: null,
      licenseUrl: null,
      sourcePublisher: input.sourcePublisher?.trim().slice(0, 255) || null,
      identityScore,
      identityStatus,
      identityReasons: [...identityReasons, "Kandidat berasal dari pendaftaran sumber publik eksternal; kecocokan identitas produk tetap memerlukan persetujuan admin. Metadata hak penggunaan hanya disimpan sebagai informasi dan bukan syarat publikasi."],
      reviewStatus: "pending",
      rightsStatus: "unverified",
      reviewedBy: null,
      reviewedAt: null,
      reviewReason: null,
      createdAt: now,
      updatedAt: now
    };
    const saved = await this.candidates.saveMany([record]);
    return { candidate: saved[0] ?? record, created: saved.length > 0 };
  }
}
