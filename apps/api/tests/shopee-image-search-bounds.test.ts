import assert from "node:assert/strict";
import test from "node:test";
import { BoundedJsonResponseError } from "../src/domain/bounded-json-response.js";
import { searchShopeeImageCandidates } from "../src/domain/shopee-image-search.js";

test("rejects oversized Brave Image Search JSON before parsing", async () => {
  const fetchImpl: typeof fetch = async () => new Response("{}", {
    headers: { "content-length": "1000001" }
  });

  await assert.rejects(
    () => searchShopeeImageCandidates("produk uji", {
      apiKey: "test-key",
      fetchImpl
    }),
    BoundedJsonResponseError
  );
});
