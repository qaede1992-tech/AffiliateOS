import test from "node:test";
import assert from "node:assert/strict";
import { extractProductMediaCandidates } from "../src/domain/product-media-discovery.js";

const pageUrl = "https://shopee.co.id/product/123/456";

test("extracts Open Graph image and video metadata independent of attribute order", () => {
  const html = `
    <html><head>
      <meta content="https://down-id.img.susercontent.com/file/main.jpg" property="og:image">
      <meta property='og:video' content='https://video.example-cdn.com/item.mp4'>
      <meta name="twitter:image" content="https://cdn.example.com/second.webp">
    </head></html>`;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.deepEqual(result.map(({ kind, url, source }) => ({ kind, url, source })), [
    { kind: "image", url: "https://down-id.img.susercontent.com/file/main.jpg", source: "og" },
    { kind: "video", url: "https://video.example-cdn.com/item.mp4", source: "og" },
    { kind: "image", url: "https://cdn.example.com/second.webp", source: "twitter" }
  ]);
});

test("extracts product images and videos from JSON-LD", () => {
  const html = `<script type="application/ld+json">
    {"@type":"Product","image":["https://cdn.example.com/a.jpg",{"url":"https://cdn.example.com/b.jpg"}],
     "video":{"contentUrl":"https://cdn.example.com/a.mp4"}}
  </script>`;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.deepEqual(result.map(({ kind, url }) => ({ kind, url })), [
    { kind: "image", url: "https://cdn.example.com/a.jpg" },
    { kind: "image", url: "https://cdn.example.com/b.jpg" },
    { kind: "video", url: "https://cdn.example.com/a.mp4" }
  ]);
});

test("resolves relative public media URLs and deduplicates candidates", () => {
  const html = `
    <meta property="og:image" content="//cdn.example.com/a.jpg">
    <meta property="og:image:url" content="https://cdn.example.com/a.jpg">
    <img src="/images/primary.jpg">
  `;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.deepEqual(result.map(({ url }) => url), [
    "https://cdn.example.com/a.jpg",
    "https://shopee.co.id/images/primary.jpg"
  ]);
});

test("rejects non-HTTPS, credentialed, and private-network candidates", () => {
  const html = `
    <meta property="og:image" content="http://cdn.example.com/a.jpg">
    <meta property="og:image" content="https://user:pass@cdn.example.com/b.jpg">
    <meta property="og:image" content="https://127.0.0.1/private.jpg">
    <meta property="og:image" content="https://192.168.1.10/private.jpg">
    <meta property="og:image" content="https://198.18.0.1/non-public-range.jpg">
    <meta property="og:image" content="https://203.0.113.7/documentation-range.jpg">
    <meta property="og:image" content="https://8.8.8.8/ip-literal.jpg">
    <meta property="og:image" content="https://[::1]/ipv6-loopback.jpg">
    <meta property="og:image" content="https://localhost./trailing-dot-localhost.jpg">
    <meta property="og:image" content="https://host.local/private.jpg">
    <meta property="og:image" content="data:image/png;base64,AAAA">
    <meta property="og:image" content="https://cdn.example.com/good.jpg">
  `;
  assert.deepEqual(extractProductMediaCandidates(html, { pageUrl }).map(({ url }) => url), [
    "https://cdn.example.com/good.jpg"
  ]);
});

test("ignores malformed JSON-LD and invalid page URLs without throwing", () => {
  assert.deepEqual(extractProductMediaCandidates("<script type='application/ld+json'>{bad</script>", { pageUrl }), []);
  assert.deepEqual(extractProductMediaCandidates("<meta property='og:image' content='https://cdn.example.com/a.jpg'>", { pageUrl: "javascript:alert(1)" }), []);
});

test("does not throw on invalid numeric HTML entities in metadata attributes", () => {
  const html = `
    <meta property="og:image" content="https://cdn.example.com/invalid&#x110000;.jpg">
    <meta property="og:image" content="https://cdn.example.com/valid.jpg">
  `;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.ok(result.some(({ url }) => url === "https://cdn.example.com/valid.jpg"));
});

test("caps candidate count and rejects unreasonable limits", () => {
  const html = Array.from({ length: 5 }, (_, i) => `<meta property="og:image" content="https://cdn.example.com/${i}.jpg">`).join("");
  assert.equal(extractProductMediaCandidates(html, { pageUrl, maxCandidates: 2 }).length, 2);
  assert.throws(() => extractProductMediaCandidates(html, { pageUrl, maxCandidates: 101 }), /maxCandidates/);
});

test("ignores oversized HTML input", () => {
  assert.deepEqual(extractProductMediaCandidates("x".repeat(2_000_001), { pageUrl }), []);
});

test("extracts Shopee image IDs from public server-rendered image arrays", () => {
  const html = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":123,"itemid":456,"images":["0123456789abcdef0123456789abcdef","abcdef0123456789abcdef0123456789"]}};</script>`;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.deepEqual(result.map(({ kind, url, source }) => ({ kind, url, source })), [
    { kind: "image", url: "https://down-id.img.susercontent.com/file/0123456789abcdef0123456789abcdef", source: "shopee-json" },
    { kind: "image", url: "https://down-id.img.susercontent.com/file/abcdef0123456789abcdef0123456789", source: "shopee-json" }
  ]);
});

test("does not treat unrelated Shopee state strings as image IDs", () => {
  const html = `<script>window.__INITIAL_STATE__ = {"seller":{"id":"0123456789abcdef0123456789abcdef","images":["0123456789abcdef0123456789abcdef"]},"product":{"shopid":999,"itemid":888,"images":["0123456789abcdef0123456789abcdef"]}};</script>`;
  assert.deepEqual(extractProductMediaCandidates(html, { pageUrl }), []);
});


test("extracts Shopee image IDs when the gallery array exceeds the former 12 KB limit", () => {
  const filler = Array.from({ length: 1200 }, (_, index) => `"skip-${index}"`).join(",");
  const html = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":123,"itemid":456,"images":[${filler},"last-image-id-12345678901234567890"]}};</script>`;
  const result = extractProductMediaCandidates(html, { pageUrl, maxCandidates: 100 });
  assert.ok(result.some(({ url }) => url.endsWith("/last-image-id-12345678901234567890")));
});

test("handles escaped delimiters inside Shopee image array strings without truncating the gallery", () => {
  const html = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":123,"itemid":456,"images":["first-image-id-12345678901234567890","ignored\\\\]text","last-image-id-12345678901234567890"]}};</script>`;
  const result = extractProductMediaCandidates(html, { pageUrl });
  assert.deepEqual(result.map(({ url }) => url.split("/").at(-1)), [
    "first-image-id-12345678901234567890",
    "last-image-id-12345678901234567890"
  ]);
});

test("ignores Shopee product image arrays whose shop or item IDs do not match the page URL", () => {
  const html = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":123,"itemid":999,"images":["0123456789abcdef0123456789abcdef"]}};</script>`;
  assert.deepEqual(extractProductMediaCandidates(html, { pageUrl }), []);
});

test("extracts only the matching product gallery when multiple product objects exist", () => {
  const html = `<script>window.__INITIAL_STATE__ = {"seller":{"images":["seller-image-id-12345678901234567890"]},"recommendation":{"product":{"shopid":999,"itemid":888,"images":["recommended-image-id-12345678901234567890"]}},"product":{"shopid":123,"itemid":456,"images":["target-image-id-12345678901234567890"]}};</script>`;
  assert.deepEqual(extractProductMediaCandidates(html, { pageUrl }).map(({ url }) => url.split("/").at(-1)), [
    "target-image-id-12345678901234567890"
  ]);
});


test("requires exact Shopee shop and item ID boundaries", () => {
  const shopPrefixCollision = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":1234,"itemid":456,"images":["wrong-shop-image-id-12345678901234567890"]}};</script>`;
  const itemPrefixCollision = `<script>window.__INITIAL_STATE__ = {"product":{"shopid":123,"itemid":4567,"images":["wrong-item-image-id-12345678901234567890"]}};</script>`;
  assert.deepEqual(extractProductMediaCandidates(shopPrefixCollision, { pageUrl }), []);
  assert.deepEqual(extractProductMediaCandidates(itemPrefixCollision, { pageUrl }), []);
});
