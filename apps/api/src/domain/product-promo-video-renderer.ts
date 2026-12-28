import { createHash, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Product } from "@affiliateos/shared";
import { isStructurallyValidMedia } from "./media-file-validation.js";
import type { ProductMediaAsset, ProductMediaAssetRepository } from "./product-media-ingestion.js";
import type { ProductMediaStorageClient } from "./supabase-storage.js";
import { hasSnapshotBoundProductIdentity } from "./product-media-publication-rights.js";

const execFile = promisify(execFileCallback);
const DEFAULT_MAX_OUTPUT_BYTES = 45 * 1024 * 1024;
const DEFAULT_MAX_INPUT_BYTES = 10 * 1024 * 1024;
const VIDEO_DURATION_SECONDS = 12;
const VIDEO_FPS = 25;
const DEFAULT_TIMEOUT_MS = 90_000;
const FONT_PATH = "/usr/share/fonts/dejavu/DejaVuSans.ttf";

export interface ProductPromoVideoRendererOptions {
  ffmpegPath?: string;
  maxInputBytes?: number;
  maxOutputBytes?: number;
  timeoutMs?: number;
  /** Test seam; production uses execFile without a shell. */
  runProcess?: (binary: string, args: string[], timeoutMs: number) => Promise<void>;
}

export interface ProductPromoVideoRenderResult {
  generated: boolean;
  asset?: ProductMediaAsset;
  reason?: string;
}

const defaultRunProcess = async (binary: string, args: string[], timeoutMs: number): Promise<void> => {
  await execFile(binary, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });
};

export function inheritProductMediaSourceProvenance(source: ProductMediaAsset): Pick<ProductMediaAsset,
  "sourcePublisher" | "sourceProvider" | "sourceLandingPageUrl" | "sourceTitle" | "sourceQuery" |
  "sourceCreator" | "sourceCreatorUrl" | "sourceLicense" | "sourceLicenseVersion" | "sourceLicenseUrl"
> {
  return {
    sourcePublisher: source.sourcePublisher,
    sourceProvider: source.sourceProvider ?? null,
    sourceLandingPageUrl: source.sourceLandingPageUrl ?? null,
    sourceTitle: source.sourceTitle ?? null,
    sourceQuery: source.sourceQuery ?? null,
    sourceCreator: source.sourceCreator ?? null,
    sourceCreatorUrl: source.sourceCreatorUrl ?? null,
    sourceLicense: source.sourceLicense ?? null,
    sourceLicenseVersion: source.sourceLicenseVersion ?? null,
    sourceLicenseUrl: source.sourceLicenseUrl ?? null
  };
}


const safeTitle = (name: string): string => {
  const normalized = name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  return chars.length > 38 ? `${chars.slice(0, 37).join("")}…` : normalized || "Produk pilihan";
};

const escapeFilterPath = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");

const buildFilter = (textPath: string): string => [
  "scale=720:1280:force_original_aspect_ratio=increase",
  "crop=720:1280",
  "zoompan=z='min(zoom+0.0007,1.10)':d=300:s=720x1280:fps=25",
  `drawtext=fontfile=${FONT_PATH}:textfile=${escapeFilterPath(textPath)}:reload=0:fontcolor=white:fontsize=42:borderw=3:bordercolor=black:box=1:boxcolor=black@0.55:boxborderw=24:x=(w-text_w)/2:y=h*0.76`,
  "fade=t=in:st=0:d=0.5",
  "fade=t=out:st=11:d=1"
].join(",");

/**
 * Creates a silent 9:16 product promo from a private product image whose
 * identity review is bound to the current product snapshot. Rights metadata is
 * informational only. It never fetches marketplace pages or creates social content itself.
 */
export class ProductPromoVideoRenderer {
  private readonly maxInputBytes: number;
  private readonly maxOutputBytes: number;
  private readonly runProcess: (binary: string, args: string[], timeoutMs: number) => Promise<void>;

  constructor(
    private readonly storage: ProductMediaStorageClient,
    private readonly assets: ProductMediaAssetRepository,
    private readonly options: ProductPromoVideoRendererOptions = {}
  ) {
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.runProcess = options.runProcess ?? defaultRunProcess;
    if (!Number.isSafeInteger(this.maxInputBytes) || this.maxInputBytes <= 0 ||
        !Number.isSafeInteger(this.maxOutputBytes) || this.maxOutputBytes <= 0) {
      throw new Error("Promo video input and output limits must be positive safe integers.");
    }
    if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
      throw new Error("Promo video render timeout must be a positive safe integer.");
    }
  }

  async render(product: Pick<Product, "id" | "name">): Promise<ProductPromoVideoRenderResult> {
    const existing = await this.assets.listByProduct(product.id);
    const existingVideo = existing.find((asset) => asset.kind === "video" && asset.bucket === this.storage.bucketName);
    if (existingVideo) return { generated: false, asset: existingVideo, reason: "An existing private product video is retained to avoid duplicate renders; product identity and technical readiness are evaluated separately." };

    const currentIdentity = await this.assets.getCurrentProductIdentitySnapshot?.(product.id);
    const image = existing.find((asset) =>
      asset.kind === "image" &&
      asset.bucket === this.storage.bucketName &&
      hasSnapshotBoundProductIdentity(asset) &&
      Boolean(currentIdentity?.hash) &&
      currentIdentity?.hash === asset.productIdentitySnapshotHash
    );
    if (!image) {
      return {
        generated: false,
        reason: "No private product image with a current, reviewed product-identity snapshot is available."
      };
    }
    if (!this.storage.download) return { generated: false, reason: "Supabase Storage download is not available in this runtime." };

    let tempDir: string | undefined;
    let uploadedKey: string | undefined;
    try {
      const workingDir = await mkdtemp(join(tmpdir(), "affiliateos-promo-"));
      tempDir = workingDir;
      const imageBytes = await this.storage.download(image.objectKey, this.maxInputBytes);
      if (imageBytes.byteLength === 0 || imageBytes.byteLength > this.maxInputBytes ||
          !isStructurallyValidMedia(image.mimeType, imageBytes)) {
        return { generated: false, reason: "Stored product image failed validation before rendering." };
      }

      const imagePath = join(workingDir, `source.${image.mimeType === "image/jpeg" ? "jpg" : image.mimeType === "image/png" ? "png" : "webp"}`);
      const textPath = join(workingDir, "overlay.txt");
      const outputPath = join(workingDir, "promo.mp4");
      await writeFile(imagePath, imageBytes, { flag: "wx" });
      await writeFile(textPath, `${safeTitle(product.name)}\nLihat detail produk`, { encoding: "utf8", flag: "wx" });

      try {
        await this.runProcess(this.options.ffmpegPath ?? process.env.FFMPEG_PATH ?? "ffmpeg", [
          "-hide_banner", "-loglevel", "error", "-y",
          "-loop", "1", "-framerate", String(VIDEO_FPS), "-i", imagePath,
          "-vf", buildFilter(textPath),
          "-t", String(VIDEO_DURATION_SECONDS), "-r", String(VIDEO_FPS),
          "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
          "-pix_fmt", "yuv420p", "-movflags", "+faststart", outputPath
        ], this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return { generated: false, reason: "FFmpeg is not installed in this API runtime." };
        return { generated: false, reason: "FFmpeg could not render the product promo video." };
      }

      const outputStats = await stat(outputPath);
      if (!outputStats.isFile() || outputStats.size <= 0 || outputStats.size > this.maxOutputBytes) {
        return { generated: false, reason: "Rendered video is empty or exceeds the configured output size limit." };
      }
      const videoBytes = await readFile(outputPath);
      if (!isStructurallyValidMedia("video/mp4", videoBytes)) {
        return { generated: false, reason: "FFmpeg output is not a structurally valid MP4." };
      }

      const sha256 = createHash("sha256").update(videoBytes).digest("hex");
      const prior = await this.assets.findByProductAndHash(product.id, sha256);
      if (prior) return { generated: false, asset: prior, reason: "An identical generated video already exists." };

      // Use a unique object key so concurrent renders cannot overwrite or remove
      // the object referenced by the render that successfully saves its asset.
      const objectKey = `products/${product.id}/${sha256}-${randomUUID()}.mp4`;
      const stored = await this.storage.upload({ key: objectKey, bytes: videoBytes, contentType: "video/mp4", upsert: true });
      uploadedKey = stored.key;
      const asset: ProductMediaAsset = {
        id: randomUUID(),
        productId: product.id,
        kind: "video",
        bucket: stored.bucket,
        objectKey: stored.key,
        mimeType: "video/mp4",
        byteSize: videoBytes.byteLength,
        width: 720,
        height: 1280,
        durationMs: VIDEO_DURATION_SECONDS * 1000,
        hasAudio: false,
        sha256,
        sourceUrl: "generated:ffmpeg",
        // A derivative is a new asset and must receive its own explicit review.
        // Retain source provenance for audit; never inherit rights approval or candidate identity.
        ...inheritProductMediaSourceProvenance(image),
        rightsStatus: "unverified",
        rightsBasis: null,
        rightsEvidenceUrl: null,
        rightsVerifiedAt: null,
        identityStatus: "pending",
        identityReviewedBy: null,
        identityReviewedAt: null,
        identityReviewReason: null,
        productIdentitySnapshot: null,
        productIdentitySnapshotHash: null,
        createdAt: new Date().toISOString()
      };
      try {
        const saved = await this.assets.save(asset);
        if (saved.objectKey !== stored.key) {
          try { await this.storage.remove(stored.key); } catch {}
        }
        uploadedKey = undefined;
        return { generated: saved.objectKey === stored.key, asset: saved, reason: saved.objectKey === stored.key ? undefined : "An identical generated video was saved by a concurrent renderer." };
      } catch (error) {
        try { await this.storage.remove(stored.key); } catch {}
        uploadedKey = undefined;
        throw error;
      }
    } catch (error) {
      return { generated: false, reason: error instanceof Error ? error.message : "Product promo video generation failed." };
    } finally {
      if (uploadedKey) {
        try { await this.storage.remove(uploadedKey); } catch {}
      }
      if (tempDir) await rm(tempDir, { recursive: true, force: true });
    }
  }
}
