import assert from "node:assert/strict";
import test from "node:test";
import { evaluateProductMediaIdentity } from "../src/domain/product-media-catalog-search.js";

const identity = { name: "GSM Crisper Tray Cooper Carbon Steel Ceramic" };

test("rejects category-only Commons titles that do not identify the Shopee product", () => {
  const categoryOnlyTitles = [
    "Oven Tray.jpg",
    "Sliced Zucchini, air fried with herbs - In basket.jpg",
    "Baking tray.jpg",
    "French fries cooked in an air fryer.jpg",
    "AirFryer Basket.jpg"
  ];

  for (const title of categoryOnlyTitles) {
    assert.equal(evaluateProductMediaIdentity(identity, title).status, "rejected", title);
  }
});

test("retains a product-specific title as review-required rather than auto-approved", () => {
  const result = evaluateProductMediaIdentity(identity, "GSM Cooper Crisper Tray Carbon Steel Ceramic");
  assert.equal(result.status, "review_required");
  assert.ok(result.score >= 65);
});

test("admits lipstick storage synonyms only to manual review", () => {
  const rakLipstick = { name: "Rak Lipstick" };
  for (const title of ["Lipstick Organizer.jpg", "Acrylic Lipstick Holder", "Lipstick Display Stand"]) {
    const result = evaluateProductMediaIdentity(rakLipstick, title);
    assert.equal(result.status, "review_required", title);
    assert.ok(result.score >= 50, title);
    assert.ok(result.reasons.some((reason) => reason.includes("wajib diperiksa manusia")), title);
  }
});

test("does not treat lipstick products or unrelated holders as lipstick racks", () => {
  const rakLipstick = { name: "Rak Lipstick" };
  for (const title of ["Lipstick Tube", "Lipstick Bottle", "Lipstick Product", "Makeup Brush Holder", "Lipstick Makeup Set", "Vintage Volupte Compact and Lipstick Holder", "Antique Lipstick Holder and Mirror", "Vintage Stratton Lipstick Holder"]) {
    assert.equal(evaluateProductMediaIdentity(rakLipstick, title).status, "rejected", title);
  }
});

test("structured SKU mismatch remains a hard rejection for semantic synonyms", () => {
  const result = evaluateProductMediaIdentity(
    { name: "Rak Lipstick", sku: "SKU-RAK-01" },
    "Lipstick Organizer"
  );
  assert.equal(result.status, "rejected");
  assert.equal(result.score, 0);
});
