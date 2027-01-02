import assert from "node:assert/strict";
import test from "node:test";
import { evaluateProductMediaIdentity } from "../../src/domain/product-media-catalog-search.js";

test("a shorter catalog title remains reviewable when a Shopee model code is omitted", () => {
  const result = evaluateProductMediaIdentity({
    name: "Wireless Headphones WH-1000XM5",
    brand: "Sony",
    model: "WH-1000XM5",
    variant: "Black"
  }, "Wireless Headphones");

  assert.equal(result.status, "review_required");
  assert.ok(result.score >= 50);
  assert.ok(result.reasons.some((reason) => reason.includes("Model tidak tercantum")));
  assert.ok(result.reasons.some((reason) => reason.includes("Varian tidak tercantum")));
});

test("long SEO-heavy Shopee names can match concise catalog titles by core product terms", () => {
  const result = evaluateProductMediaIdentity({
    name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006",
    category: "Perlengkapan Kecantikan"
  }, "Acrylic Lipstick Holder Organizer Rack");

  assert.equal(result.status, "review_required");
  assert.ok(result.score >= 50);
});

test("missing brand does not block an otherwise relevant manual-review candidate", () => {
  const result = evaluateProductMediaIdentity({
    name: "Portable Rak Susun Serbaguna Organizer Dapur 4 Tingkat",
    brand: "Brand Toko"
  }, "Four Tier Plastic Storage Trolley");

  assert.equal(result.status, "review_required");
  assert.ok(result.score >= 50);
});

test("a clearly conflicting model from the same identifier family is rejected", () => {
  const result = evaluateProductMediaIdentity({
    name: "Wireless Headphones WH-1000XM5",
    model: "WH-1000XM5"
  }, "Wireless Headphones WH-1000XM4");

  assert.equal(result.status, "rejected");
  assert.equal(result.score, 0);
});

test("title similarity alone never upgrades a candidate to a strong match", () => {
  const result = evaluateProductMediaIdentity({
    name: "Wireless Headphones"
  }, "Wireless Headphones Black");

  assert.equal(result.status, "review_required");
});
