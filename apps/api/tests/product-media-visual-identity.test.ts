import assert from "node:assert/strict";
import test from "node:test";
import { buildProductMediaSearchQuery, evaluateProductMediaIdentity } from "../src/domain/product-media-catalog-search.js";

test("different brand remains eligible when non-brand product identity is similar", () => {
  const result = evaluateProductMediaIdentity({
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
    brand: "GSM"
  }, "Bakindo Crisper Tray Peniris Minyak Cooper Persegi");

  assert.equal(result.status, "review_required");
  assert.ok(result.score >= 40);
  assert.ok(result.reasons.some((reason) => reason.includes("Merek tidak digunakan")));
  assert.ok(result.reasons.some((reason) => reason.includes("dibandingkan secara visual")));
});

test("catalog query may use brand as a search hint without requiring brand equality", () => {
  const query = buildProductMediaSearchQuery({
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
    brand: "GSM"
  });
  assert.equal(query.includes("GSM"), true);
  assert.match(query, /Crisper Tray Cooper Carbon Steel Ceramic/);
});

test("explicit model and SKU mismatches remain hard rejects", () => {
  const result = evaluateProductMediaIdentity({
    name: "GSM Crisper Tray Cooper Carbon Steel Ceramic",
    brand: "GSM",
    model: "CT-100",
    sku: "SKU-RED"
  }, "Bakindo Crisper Tray Cooper CT-100 SKU-BLACK");

  assert.equal(result.status, "rejected");
  assert.equal(result.score, 0);
});
