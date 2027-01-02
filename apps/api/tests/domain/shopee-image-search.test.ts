import assert from "node:assert/strict";
import test from "node:test";
import { searchShopeeImageCandidates, ShopeeImageSearchError } from "../../src/domain/shopee-image-search.js";

test("searches Brave once and keeps only Shopee listing pages with Shopee CDN images", async () => {
  let calls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls++;
    const url = new URL(String(input));
    assert.equal(url.hostname, "api.search.brave.com");
    assert.equal(url.searchParams.get("country"), "ID");
    assert.equal(url.searchParams.get("search_lang"), "id");
    assert.equal(url.searchParams.get("count"), "10");
    assert.equal(new Headers(init?.headers).get("X-Subscription-Token"), "test-secret");
    return new Response(JSON.stringify({ results: [
      {
        title: "Shopee product",
        url: "https://shopee.co.id/product/123/456",
        properties: { url: "https://down-id.img.susercontent.com/file/photo-1" }
      },
      {
        title: "Unrelated source",
        url: "https://example.com/product",
        properties: { url: "https://down-id.img.susercontent.com/file/photo-2" }
      },
      {
        title: "Wrong CDN",
        url: "https://shopee.co.id/product/123/456",
        properties: { url: "https://images.example.com/photo-3.jpg" }
      },
      {
        title: "Duplicate",
        url: "https://shopee.co.id/product/123/456",
        properties: { url: "https://down-id.img.susercontent.com/file/photo-1" }
      }
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const results = await searchShopeeImageCandidates("rak dapur", {
    apiKey: "test-secret",
    fetchImpl
  });
  assert.equal(calls, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.title, "Shopee product");
  assert.equal(results[0]?.sourcePublisher, "Shopee");
});

test("does not call Brave when the API key is absent", async () => {
  let called = false;
  await assert.rejects(
    () => searchShopeeImageCandidates("rak", { fetchImpl: (async () => { called = true; return new Response("{}"); }) as typeof fetch }),
    (error: unknown) => error instanceof ShopeeImageSearchError && error.code === "NOT_CONFIGURED"
  );
  assert.equal(called, false);
});

test("rejects non-official endpoints and reports provider errors without exposing the key", async () => {
  await assert.rejects(
    () => searchShopeeImageCandidates("rak", { apiKey: "secret", endpoint: "https://evil.example/search" }),
    (error: unknown) => error instanceof ShopeeImageSearchError && error.code === "INVALID_RESPONSE"
  );
  await assert.rejects(
    () => searchShopeeImageCandidates("rak", {
      apiKey: "secret",
      fetchImpl: (async () => new Response("denied", { status: 429 })) as typeof fetch
    }),
    (error: unknown) => error instanceof ShopeeImageSearchError && error.code === "HTTP_ERROR" && !error.message.includes("secret")
  );
});


test("rejects oversized Brave image search responses before parsing", async () => {
  await assert.rejects(
    () => searchShopeeImageCandidates("rak", {
      apiKey: "test-secret",
      fetchImpl: (async () => new Response("{}", {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": "600000"
        }
      })) as typeof fetch
    }),
    (error: unknown) => error instanceof ShopeeImageSearchError &&
      error.code === "INVALID_RESPONSE" &&
      /size limit/.test(error.message)
  );
});

test("rejects chunked Brave image search responses that exceed the byte limit", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(" ".repeat(300_000)));
      controller.enqueue(new TextEncoder().encode(" ".repeat(300_000)));
      controller.close();
    }
  });
  await assert.rejects(
    () => searchShopeeImageCandidates("rak", {
      apiKey: "test-secret",
      fetchImpl: (async () => new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" }
      })) as typeof fetch
    }),
    (error: unknown) => error instanceof ShopeeImageSearchError &&
      error.code === "INVALID_RESPONSE" &&
      /size limit/.test(error.message)
  );
});
