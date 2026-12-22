CREATE INDEX IF NOT EXISTS "content_published_product_published_at_idx"
  ON "content" ("product_id", "published_at")
  WHERE "status" = 'published' AND "published_at" IS NOT NULL;
