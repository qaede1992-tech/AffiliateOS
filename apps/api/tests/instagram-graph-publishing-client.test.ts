import assert from "node:assert/strict";
import test from "node:test";
import { InstagramGraphPublishingClient } from "../src/domain/instagram-graph-publishing-client.js";

const account = {
  id: "ig-account",
  platform: "instagram",
  accountReference: "178900000001",
  status: "active" as const,
  connection: {},
  createdAt: "2026-09-26T00:00:00.000Z",
  updatedAt: "2026-09-26T00:00:00.000Z"
};
const content = {
  id: "content-1",
  platform: "instagram" as const,
  contentType: "affiliate-promotion",
  caption: "Affiliate test",
  status: "scheduled" as const,
  createdAt: "2026-09-26T00:00:00.000Z",
  updatedAt: "2026-09-26T00:00:00.000Z"
};
const asset = {
  id: "asset-1",
  contentId: "content-1",
  kind: "image" as const,
  source: "url" as const,
  reference: "https://media.example.test/image.jpg",
  mimeType: "image/jpeg",
  createdAt: "2026-09-26T00:00:00.000Z",
  updatedAt: "2026-09-26T00:00:00.000Z"
};

test("Instagram image publishing persists its container before media_publish", async () => {
  const calls: string[] = [];
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    assertPublicationRights: async () => undefined,
    fetchImpl: async (input, init) => {
      calls.push(String(input));
      if (new URL(String(input)).pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id", username: "test" }), { status: 200 });
      const body = String(init?.body ?? "");
      if (String(input).endsWith("/media")) {
        assert.match(body, /image_url/);
        return new Response(JSON.stringify({ id: "container-1" }), { status: 200 });
      }
      if (String(input).includes("/container-1?")) {
        return new Response(JSON.stringify({ id: "container-1", status_code: "FINISHED" }), { status: 200 });
      }
      assert.match(body, /creation_id=container-1/);
      return new Response(JSON.stringify({ id: "media-1" }), { status: 200 });
    }
  });
  const result = await client.publish({ content, account, mediaAssets: [asset], idempotencyKey: "idem-1" });
  assert.deepEqual(result, { status: "accepted", providerOperationId: "container-1" });
  assert.equal(calls.length, 2);

  const published = await client.checkPublication({
    content, account, mediaAssets: [asset],
    operation: {
      id: "operation-image", jobId: "job-1", contentId: "content-1",
      provider: "instagram-graph-publishing", providerOperationId: "container-1",
      status: "accepted", attemptCount: 1,
      createdAt: "2026-09-26T00:00:00.000Z", updatedAt: "2026-09-26T00:00:00.000Z"
    }
  });
  assert.deepEqual(published, { status: "published", externalPostId: "media-1" });
  assert.equal(calls.length, 5);
});


test("Instagram rechecks media rights before publishing a finished container", async () => {
  let rightsChecks = 0;
  const calls: string[] = [];
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    assertPublicationRights: async () => {
      rightsChecks += 1;
      throw new Error("product media rights were revoked");
    },
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id" }), { status: 200 });
      if (url.pathname.endsWith("/container-rights")) return new Response(JSON.stringify({ id: "container-rights", status_code: "FINISHED" }), { status: 200 });
      if (url.pathname.endsWith("/media_publish")) return new Response(JSON.stringify({ id: "unexpected-publication" }), { status: 200 });
      throw new Error("Unexpected Instagram request");
    }
  });
  await assert.rejects(() => client.checkPublication({
    content, account, mediaAssets: [asset],
    operation: { id: "op-rights", jobId: "job-1", contentId: "content-1", provider: "instagram-graph", providerOperationId: "container-rights", status: "accepted", createdAt: "2026-09-26T00:00:00.000Z", updatedAt: "2026-09-26T00:00:00.000Z" }
  }), /product media rights were revoked/);
  assert.equal(rightsChecks, 1);
  assert.equal(calls.some((call) => call.endsWith("/media_publish")), false);
});

test("Instagram client rejects non-HTTPS media", async () => {
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    fetchImpl: async () => new Response("{}", { status: 200 })
  });
  await assert.rejects(() => client.publish({
    content,
    account,
    mediaAssets: [{ ...asset, reference: "http://media.example.test/image.jpg" }],
    idempotencyKey: "idem-1"
  }), /HTTPS/);
});


test("Instagram video publishing waits for a finished container before media_publish", async () => {
  const videoAsset = { ...asset, kind: "video" as const, mimeType: "video/mp4", reference: "https://media.example.test/reel.mp4" };
  const calls: string[] = [];
  let status = "IN_PROGRESS";
  let rightsChecks = 0;
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    assertPublicationRights: async () => { rightsChecks += 1; },
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id", username: "test" }), { status: 200 });
      if (url.pathname.endsWith("/media")) return new Response(JSON.stringify({ id: "container-2" }), { status: 200 });
      if (url.pathname.endsWith("/container-2")) return new Response(JSON.stringify({ id: "container-2", status_code: status }), { status: 200 });
      if (url.pathname.endsWith("/media_publish")) {
        assert.equal(init?.method, "POST");
        assert.match(String(init?.body ?? ""), /creation_id=container-2/);
      }
      return new Response(JSON.stringify({ id: "media-2" }), { status: 200 });
    }
  });

  const accepted = await client.publish({ content, account, mediaAssets: [videoAsset], idempotencyKey: "idem-video" });
  assert.deepEqual(accepted, { status: "accepted", providerOperationId: "container-2" });
  assert.equal(calls.length, 2);

  const processing = await client.checkPublication({
    content,
    account,
    mediaAssets: [videoAsset],
    operation: { ...({
      id: "operation-video",
      jobId: "job-1",
      contentId: "content-1",
      provider: "instagram-graph-publishing",
      providerOperationId: "container-2",
      status: "accepted" as const,
      attemptCount: 1,
      createdAt: "2026-09-26T00:00:00.000Z",
      updatedAt: "2026-09-26T00:00:00.000Z"
    }) }
  });
  assert.deepEqual(processing, { status: "processing" });
  assert.equal(rightsChecks, 0, "rights are not rechecked while the container is still processing");

  status = "FINISHED";
  const published = await client.checkPublication({
    content,
    account,
    mediaAssets: [videoAsset],
    operation: { ...({
      id: "operation-video",
      jobId: "job-1",
      contentId: "content-1",
      provider: "instagram-graph-publishing",
      providerOperationId: "container-2",
      status: "accepted" as const,
      attemptCount: 1,
      createdAt: "2026-09-26T00:00:00.000Z",
      updatedAt: "2026-09-26T00:00:00.000Z"
    }) }
  });
  assert.deepEqual(published, { status: "published", externalPostId: "media-2" });
  assert.equal(rightsChecks, 1, "rights are checked immediately before the final publish call");
  assert.equal(calls.length, 7);
});

test("Instagram recovers the actual media ID only for a unique recent caption match", async () => {
  let rightsChecks = 0;
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    assertPublicationRights: async () => { rightsChecks += 1; },
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id", username: "test" }), { status: 200 });
      if (url.pathname.endsWith("/container-published")) {
        return new Response(JSON.stringify({ id: "container-published", status_code: "PUBLISHED" }), { status: 200 });
      }
      if (url.pathname.endsWith("/canonical-ig-id/media")) {
        assert.match(url.searchParams.get("fields") ?? "", /caption/);
        return new Response(JSON.stringify({ data: [{ id: "actual-media-7", caption: "Affiliate test", timestamp: "2026-09-26T00:02:00+0000", media_type: "IMAGE" }] }), { status: 200 });
      }
      throw new Error("Unexpected Instagram request");
    }
  });
  const result = await client.checkPublication({
    content, account, mediaAssets: [asset],
    operation: { id: "op-published", jobId: "job-1", contentId: "content-1", provider: "instagram-graph-publishing", providerOperationId: "container-published", status: "processing", attemptCount: 1, createdAt: "2026-09-26T00:00:00.000Z", updatedAt: "2026-09-26T00:00:00.000Z" }
  });
  assert.deepEqual(result, { status: "published", externalPostId: "actual-media-7" });
  assert.equal(rightsChecks, 0, "already-published containers only reconcile and never re-run the dispatch gate");
});

test("Instagram keeps published status pending when recent media matches are ambiguous", async () => {
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id", username: "test" }), { status: 200 });
      if (url.pathname.endsWith("/container-published")) return new Response(JSON.stringify({ id: "container-published", status_code: "PUBLISHED" }), { status: 200 });
      return new Response(JSON.stringify({ data: [
        { id: "media-a", caption: "Affiliate test", timestamp: "2026-09-26T00:02:00+0000", media_type: "IMAGE" },
        { id: "media-b", caption: "Affiliate test", timestamp: "2026-09-26T00:03:00+0000", media_type: "IMAGE" }
      ] }), { status: 200 });
    }
  });
  const result = await client.checkPublication({
    content, account, mediaAssets: [asset],
    operation: { id: "op-ambiguous", jobId: "job-1", contentId: "content-1", provider: "instagram-graph-publishing", providerOperationId: "container-published", status: "processing", attemptCount: 1, createdAt: "2026-09-26T00:00:00.000Z", updatedAt: "2026-09-26T00:00:00.000Z" }
  });
  assert.deepEqual(result, { status: "processing" });
});
test("Instagram recovers a published Story ID from the dedicated Stories edge", async () => {
  const requestedPaths: string[] = [];
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      requestedPaths.push(url.pathname);
      if (url.pathname.endsWith("/me")) {
        return new Response(JSON.stringify({ user_id: "canonical-ig-id", username: "test" }), { status: 200 });
      }
      if (url.pathname.endsWith("/container-story-published")) {
        return new Response(JSON.stringify({ id: "container-story-published", status_code: "PUBLISHED" }), { status: 200 });
      }
      if (url.pathname.endsWith("/canonical-ig-id/stories")) {
        assert.match(url.searchParams.get("fields") ?? "", /media_product_type/);
        return new Response(JSON.stringify({
          data: [{
            id: "actual-story-42",
            media_type: "IMAGE",
            media_product_type: "STORY",
            timestamp: "2026-09-26T00:02:00+0000"
          }]
        }), { status: 200 });
      }
      throw new Error(`Unexpected Instagram request: ${url.pathname}`);
    }
  });
  const result = await client.checkPublication({
    content: { ...content, contentType: "story", caption: undefined },
    account,
    mediaAssets: [asset],
    operation: {
      id: "op-story-published",
      jobId: "job-1",
      contentId: "content-1",
      provider: "instagram-graph-publishing",
      providerOperationId: "container-story-published",
      status: "processing",
      attemptCount: 1,
      createdAt: "2026-09-26T00:00:00.000Z",
      updatedAt: "2026-09-26T00:00:00.000Z"
    }
  });
  assert.deepEqual(result, { status: "published", externalPostId: "actual-story-42" });
  assert.ok(requestedPaths.includes("/canonical-ig-id/stories"));
  assert.equal(requestedPaths.includes("/canonical-ig-id/media"), false);
});

test("Instagram Story creates a STORIES container without caption or unsupported Link Sticker parameters", async () => {
  let mediaBody = "";
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id" }), { status: 200 });
      if (url.pathname.endsWith("/media")) {
        mediaBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ id: "story-container-1" }), { status: 200 });
      }
      throw new Error("Unexpected Instagram request");
    }
  });
  const storyContent = { ...content, contentType: "story" };
  const result = await client.publish({
    content: storyContent,
    account,
    mediaAssets: [asset],
    idempotencyKey: "idem-story"
  });

  assert.deepEqual(result, { status: "accepted", providerOperationId: "story-container-1" });
  const parameters = new URLSearchParams(mediaBody);
  assert.equal(parameters.get("media_type"), "STORIES");
  assert.equal(parameters.get("image_url"), asset.reference);
  assert.equal(parameters.has("caption"), false);
  assert.equal(parameters.has("link_sticker"), false);
  assert.equal(parameters.has("sticker_url"), false);
});


test("Instagram video Story creates a STORIES video container without Reel caption or Link Sticker fields", async () => {
  let mediaBody = "";
  const videoAsset = { ...asset, kind: "video" as const, mimeType: "video/mp4", reference: "https://media.example.test/story.mp4" };
  const client = new InstagramGraphPublishingClient({
    accessTokenResolver: async () => "secret-token",
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/me")) return new Response(JSON.stringify({ user_id: "canonical-ig-id" }), { status: 200 });
      if (url.pathname.endsWith("/media")) {
        mediaBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ id: "story-video-container" }), { status: 200 });
      }
      throw new Error("Unexpected Instagram request");
    }
  });

  const result = await client.publish({
    content: { ...content, contentType: "story", caption: "This caption must not be sent" },
    account,
    mediaAssets: [videoAsset],
    idempotencyKey: "idem-story-video"
  });
  const parameters = new URLSearchParams(mediaBody);
  assert.deepEqual(result, { status: "accepted", providerOperationId: "story-video-container" });
  assert.equal(parameters.get("media_type"), "STORIES");
  assert.equal(parameters.get("video_url"), videoAsset.reference);
  assert.equal(parameters.has("caption"), false);
  assert.equal(parameters.has("link_sticker"), false);
  assert.equal(parameters.has("sticker_url"), false);
});
