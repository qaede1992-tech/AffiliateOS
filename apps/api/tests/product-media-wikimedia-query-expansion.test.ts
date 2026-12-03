import assert from "node:assert/strict";
import test from "node:test";
import { buildWikimediaCommonsQueries } from "../src/domain/product-media-wikimedia-search.js";

test("uses a bounded set of category-specific Commons queries for crisper trays", () => {
  assert.deepEqual(
    buildWikimediaCommonsQueries({ name: "GSM Crisper Tray Cooper Carbon Steel Ceramic" }),
    ["gsm crisper tray cooper carbon", "air fryer basket", "oven baking tray"]
  );
});

test("does not broaden Commons queries for generic product names", () => {
  assert.deepEqual(
    buildWikimediaCommonsQueries({ name: "GSM Premium Collection Cooper Edition" }),
    ["gsm collection cooper edition"]
  );
});

test("uses organizer and rack-specific Wikimedia queries for Indonesian lipstick racks", () => {
  const queries = buildWikimediaCommonsQueries({ name: "Rak Lipstick / Rak Tempat Lipstick / Rak Meja Lipstick / Rak Lipstick Slot Top006" });
  assert.equal(queries.length, 3);
  assert.match(queries[1] ?? "", /lipstick holder organizer/);
  assert.match(queries[2] ?? "", /lipstick storage rack/);
  assert.ok(!queries.some((query) => query === "cosmetics and skincare"));
});

test("prioritizes normalized category queries for noisy Indonesian storage-rack listings", () => {
  assert.deepEqual(
    buildWikimediaCommonsQueries({
      name: "Square rak susun serbaguna rak dapur portable rak troli plastik organizer sayur dengan 4 roda"
    }),
    ["household storage rack", "plastic storage trolley", "4 tier rolling storage rack"]
  );
});
