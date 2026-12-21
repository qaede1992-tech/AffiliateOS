import type { Content, SocialAccount } from "@affiliateos/shared";
import type { MediaAsset } from "./media-asset.js";
import type { PublicationOperation } from "./publication-operation.js";
import type { PublicationCheckResult, PublishOutcome } from "./distribution-engine.js";
import type { InstagramContentPublisherClient } from "./instagram-content-publisher.js";

type InstagramMediaResponse = { id?: string; access_token?: string; error?: { message?: string; type?: string; code?: number } };
type InstagramPublishResponse = { id?: string; error?: { message?: string; type?: string; code?: number } };
type InstagramContainerStatusResponse = { id?: string; status_code?: string; status?: string; error?: { message?: string; type?: string; code?: number } };
type InstagramAccountMediaResponse = { data?: Array<{ id?: string; caption?: string; timestamp?: string; media_type?: string; media_product_type?: string }> };
type InstagramProfileResponse = { user_id?: string | number; username?: string; error?: { message?: string; type?: string; code?: number } };

export type InstagramGraphPublishingClientConfiguration = {
  accessTokenResolver: (account: SocialAccount) => Promise<string>;
  mediaUrlResolver?: (asset: MediaAsset) => Promise<string>;
  assertPublicationRights?: (input: { content: Content; operation: PublicationOperation }) => Promise<void>;
  fetchImpl?: typeof fetch;
  graphBaseUrl?: string;
};

export class InstagramGraphPublishingClient implements InstagramContentPublisherClient {
  private readonly fetchImpl: typeof fetch;
  private readonly graphBaseUrl: string;

  constructor(private readonly configuration: InstagramGraphPublishingClientConfiguration) {
    this.fetchImpl = configuration.fetchImpl ?? fetch;
    this.graphBaseUrl = (configuration.graphBaseUrl ?? "https://graph.instagram.com").replace(/\/$/, "");
  }

  async publish(input: { content: Content; account: SocialAccount; mediaAssets: MediaAsset[]; idempotencyKey: string }): Promise<PublishOutcome> {
    const accessToken = await this.configuration.accessTokenResolver(input.account);
    const asset = input.mediaAssets.find((candidate) => candidate.kind === "image" || candidate.kind === "video");
    if (!asset) throw new Error("Instagram publishing requires an image or video media asset.");
    const mediaUrl = asset.source === "url"
      ? asset.reference
      : await this.configuration.mediaUrlResolver?.(asset) ?? "";
    if (!this.isHttpsUrl(mediaUrl)) {
      throw new Error("Instagram publishing requires a publicly accessible HTTPS media URL.");
    }
    const accountId = await this.resolveTokenAccountId(accessToken);

    const isVideo = asset.kind === "video";
    const isStory = input.content.contentType === "story";
    const caption = input.content.caption ?? input.content.title ?? "";
    const mediaParameters = new URLSearchParams({ access_token: accessToken });
    if (isStory) {
      mediaParameters.set("media_type", "STORIES");
      mediaParameters.set(isVideo ? "video_url" : "image_url", mediaUrl);
    } else {
      if (isVideo) {
        mediaParameters.set("media_type", "REELS");
        mediaParameters.set("video_url", mediaUrl);
      } else {
        mediaParameters.set("image_url", mediaUrl);
      }
      mediaParameters.set("caption", caption);
    }
    const container = await this.request<InstagramMediaResponse>(`/${encodeURIComponent(accountId)}/media`, accessToken, {
      method: "POST",
      body: mediaParameters
    });
    if (!container.id) throw new Error(container.error?.message ?? "Instagram did not return a media container id.");

    // Defer media_publish to reconciliation for both images and video. Persisting the
    // container ID first means a lost media_publish response cannot cause the job to
    // be retried as a fresh publication and create duplicate public content.
    return { status: "accepted", providerOperationId: container.id };
  }

  async checkPublication(input: { content: Content; account: SocialAccount; mediaAssets: MediaAsset[]; operation: PublicationOperation }): Promise<PublicationCheckResult> {
    const accessToken = await this.configuration.accessTokenResolver(input.account);
    const accountId = await this.resolveTokenAccountId(accessToken);
    const result = await this.request<InstagramContainerStatusResponse>(`/${encodeURIComponent(input.operation.providerOperationId)}`, accessToken, {
      method: "GET",
      body: undefined
    });
    const status = result.status_code?.toUpperCase();
    if (status === "FINISHED") {
      // Re-check rights immediately before Meta publishes the finished container.
      // PUBLISHED containers take the reconciliation-only path below.
      if (!this.configuration.assertPublicationRights) {
        throw new Error("Instagram publication rights revalidation is not configured; final publication is blocked.");
      }
      await this.configuration.assertPublicationRights({ content: input.content, operation: input.operation });
      const externalPostId = await this.publishContainer(accountId, input.operation.providerOperationId, accessToken);
      return { status: "published", externalPostId };
    }
    if (status === "PUBLISHED") {
      // Meta returns the container ID here, not the published media ID. Recover only
      // when exactly one recent account-media item matches this operation's caption
      // and time window; ambiguous matches stay pending to avoid false attribution.
      const recoveredId = await this.reconcilePublishedMediaId(input, accessToken, accountId);
      return recoveredId ? { status: "published", externalPostId: recoveredId } : { status: "processing" };
    }
    if (status === "ERROR" || status === "EXPIRED") {
      return { status: "failed", error: result.status ?? result.error?.message ?? "Instagram media container failed." };
    }
    return { status: "processing" };
  }

  private async reconcilePublishedMediaId(input: { content: Content; account: SocialAccount; mediaAssets: MediaAsset[]; operation: PublicationOperation }, accessToken: string, accountId: string): Promise<string | undefined> {
    const isStory = input.content.contentType === "story";
    const expectedCaption = input.content.caption ?? input.content.title ?? "";
    if (!isStory && !expectedCaption) return undefined;
    // This provider is configured for Instagram Login (graph.instagram.com).
    // Meta's Stories read edge is documented on the Facebook Graph API path,
    // not as a supported Instagram Login edge. Do not issue an unsupported
    // request or infer a published media ID when a media_publish response is lost.
    if (isStory && new URL(this.graphBaseUrl).hostname === "graph.instagram.com") return undefined;
    const createdAt = Date.parse(input.operation.createdAt);
    if (!Number.isFinite(createdAt)) return undefined;
    const asset = input.mediaAssets.find((candidate) => candidate.kind === "image" || candidate.kind === "video");
    if (!asset) return undefined;

    // Instagram Stories are excluded from the account's regular /media listing.
    // Query the dedicated /stories edge and identify them by media_product_type;
    // Story media_type itself is IMAGE or VIDEO, not STORIES.
    const path = isStory
      ? `/${encodeURIComponent(accountId)}/stories`
      : `/${encodeURIComponent(accountId)}/media`;
    const query = new URLSearchParams({ fields: "id,caption,timestamp,media_type,media_product_type", limit: "50" });
    let response: InstagramAccountMediaResponse;
    try {
      response = await this.request<InstagramAccountMediaResponse>(`${path}?${query.toString()}`, accessToken, { method: "GET", body: undefined });
    } catch {
      // Some account/login configurations may not expose the Stories read edge.
      // Keep the operation pending rather than guessing an external media ID.
      return undefined;
    }

    const matches = (response.data ?? []).filter((media) => {
      if (!media.id || !media.timestamp) return false;
      const publishedAt = Date.parse(media.timestamp);
      if (!Number.isFinite(publishedAt) || publishedAt < createdAt - 120_000 || publishedAt > createdAt + 24 * 60 * 60 * 1000) return false;
      if (isStory) {
        if (media.media_product_type !== "STORY") return false;
        return asset.kind === "video" ? media.media_type === "VIDEO" : media.media_type === "IMAGE";
      }
      if (media.caption !== expectedCaption) return false;
      if (asset.kind === "video" && media.media_type !== "VIDEO" && media.media_type !== "REELS") return false;
      if (asset.kind === "image" && media.media_type !== "IMAGE" && media.media_type !== "CAROUSEL_ALBUM") return false;
      return true;
    });
    return matches.length === 1 ? matches[0]?.id : undefined;
  }
  private async resolveTokenAccountId(accessToken: string): Promise<string> {
    const profile = await this.request<InstagramProfileResponse>("/me?fields=user_id,username", accessToken, { method: "GET", body: undefined });
    if (profile.user_id === undefined || profile.user_id === null || String(profile.user_id).trim() === "") {
      throw new Error(profile.error?.message ?? "Instagram token did not resolve to a professional account user_id.");
    }
    return String(profile.user_id).trim();
  }

  private async publishContainer(accountId: string, containerId: string, accessToken: string): Promise<string> {
    const publication = await this.request<InstagramPublishResponse>(`/${encodeURIComponent(accountId)}/media_publish`, accessToken, {
      method: "POST",
      body: new URLSearchParams({ creation_id: containerId, access_token: accessToken })
    });
    if (!publication.id) throw new Error(publication.error?.message ?? "Instagram did not return a published media id.");
    return publication.id;
  }

  private async request<T>(path: string, accessToken: string, init: RequestInit): Promise<T> {
    const url = new URL(this.graphBaseUrl + path);
    if (init.method === "GET") url.searchParams.set("access_token", accessToken);
    const response = await this.fetchImpl(url, {
      ...init,
      headers: { ...(init.headers ?? {}) }
    });
    const raw = await response.text();
    let payload: T;
    try { payload = JSON.parse(raw) as T; } catch { throw new Error(`Instagram returned invalid JSON (HTTP ${response.status}).`); }
    if (!response.ok) {
      const error = (payload as { error?: { message?: string } }).error?.message;
      throw new Error(error ?? `Instagram request failed (HTTP ${response.status}).`);
    }
    return payload;
  }

  private isHttpsUrl(value: string): boolean {
    try { return new URL(value).protocol === "https:"; } catch { return false; }
  }
}
