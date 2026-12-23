import assert from "node:assert/strict";
import test from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import { createPostgresRepositories } from "../../src/db/repositories.js";

function createCatalogRepository(capture: (query: unknown) => void, rowCount = 1) {
  const repositories = createPostgresRepositories({
    execute: async (query: unknown) => {
      capture(query);
      return {
        rows: Array.from({ length: rowCount }, (_, index) => ({
          id: `product-${index + 1}`,
          reference_number: 42 + index,
          name: "Lampu Uji",
          category: "Elektronik",
          price_cents: 125000,
          currency: "IDR",
          rating_milli: 4900,
          review_count: 8,
          tracking_code: `track-${index + 1}`,
          image_url: null,
          video_url: null,
        }))
      };
    }
  } as never);
  if (!repositories.publicShopCatalog) throw new Error("Public Shop SQL repository is not registered.");
  return repositories.publicShopCatalog;
}

test("Public Shop SQL filters eligible offers, deduplicates products and fetches one extra row to detect another page", async () => {
  let captured: unknown;
  const catalog = createCatalogRepository((query) => { captured = query; });
  const page = await catalog.listPage({ query: "lampu", page: 2, pageSize: 24 });
  const compiled = new PgDialect().sqlToQuery(captured as never);

  assert.match(compiled.sql, /DISTINCT ON \(p\.id\)/);
  assert.match(compiled.sql, /p\.status = 'active'/);
  assert.match(compiled.sql, /ao\.status = 'active'/);
  assert.match(compiled.sql, /ao\.affiliate_link_status = 'active'/);
  assert.match(compiled.sql, /ao\.affiliate_link_expires_at/);
  assert.match(compiled.sql, /JOIN LATERAL/);
  assert.match(compiled.sql, /ESCAPE E'\\\\'/);
  assert.match(compiled.sql, /t\.status = 'active'/);
  assert.match(compiled.sql, /ORDER BY p\.id, ao\.created_at DESC, ao\.id DESC/);
  assert.doesNotMatch(compiled.sql, /count\(\*\)/i);
  assert.match(compiled.sql, /LEFT JOIN LATERAL/);
  assert.match(compiled.sql, /publication\.latest_published_at IS NOT NULL AS has_published_content/);
  assert.match(compiled.sql, /published_content\.status = 'published'/);
  assert.match(compiled.sql, /published_content\.published_at IS NOT NULL/);
  assert.match(compiled.sql, /published_content\.product_id = p\.id OR published_content_product\.product_id = p\.id/);
  assert.match(compiled.sql, /ORDER BY\s+has_published_content DESC,\s*latest_published_at DESC NULLS LAST,\s*reference_number ASC NULLS LAST,\s*id ASC\s+LIMIT \$\d+ OFFSET \$\d+/);
  assert.ok(compiled.params.includes("%lampu%"));
  assert.ok(compiled.params.includes(25));
  assert.deepEqual(page, {
    data: [{
      id: "product-1",
      referenceNumber: 42,
      name: "Lampu Uji",
      category: "Elektronik",
      priceCents: 125000,
      currency: "IDR",
      ratingMilli: 4900,
      reviewCount: 8,
      trackingCode: "track-1",
      imageUrl: undefined,
      videoUrl: undefined
    }],
    hasMore: false,
    page: 2,
    pageSize: 24
  });
});

test("Public Shop reports another page from the extra sentinel row without returning it", async () => {
  const catalog = createCatalogRepository(() => {}, 25);
  const page = await catalog.listPage({ query: "", page: 1, pageSize: 24 });
  assert.equal(page.data.length, 24);
  assert.equal(page.data[0]?.id, "product-1");
  assert.equal(page.data[23]?.id, "product-24");
  assert.equal(page.hasMore, true);
});

test("Public Shop SQL uses an exact reference-number predicate for numeric searches", async () => {
  let captured: unknown;
  const catalog = createCatalogRepository((query) => { captured = query; });
  await catalog.listPage({ query: "42", page: 1, pageSize: 24 });
  const compiled = new PgDialect().sqlToQuery(captured as never);

  assert.match(compiled.sql, /p\.reference_number = \$\d+/);
  assert.ok(compiled.params.includes(42));
});

test("Public Shop SQL repository rejects deep pages before executing SQL", async () => {
  let calls = 0;
  const catalog = createCatalogRepository(() => { calls += 1; });
  await assert.rejects(
    () => catalog.listPage({ query: "", page: 101, pageSize: 24 }),
    /page must be between 1 and 100/
  );
  assert.equal(calls, 0);
});
