import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import test from "node:test";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL deletion guards reject content and active publication references to tombstoned media", {
  skip: !databaseUrl,
  timeout: 30_000
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 3 });
  const marketplaceId = randomUUID();
  const productId = randomUUID();
  const assetId = randomUUID();
  const contentId = randomUUID();
  const jobId = randomUUID();
  const reservationId = randomUUID();
  const timestamp = new Date().toISOString();
  const bucket = "affiliate-media";
  const objectKey = `integration-tests/${assetId}.jpg`;

  try {
    await pool.query(
      `INSERT INTO public.marketplaces
        (id, name, slug, provider_slug, connection_mode, status, configuration, created_at, updated_at)
       VALUES ($1, 'Deletion guard integration test', $2, 'test-provider', 'affiliate_feed', 'active', '{}'::jsonb, $3, $3)`,
      [marketplaceId, `deletion-guard-${marketplaceId}`, timestamp]
    );
    await pool.query(
      `INSERT INTO public.products
        (id, marketplace_id, external_product_id, name, price_cents, currency, product_url, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'Deletion guard fixture', 1000, 'IDR', 'https://example.test/product', 'active', $4, $4)`,
      [productId, marketplaceId, `external-${productId}`, timestamp]
    );
    await pool.query(
      `INSERT INTO public.product_media_assets
        (id, product_id, kind, bucket, object_key, mime_type, byte_size, sha256, source_url,
         deletion_status, deleted_at, deleted_by, deletion_reason, storage_cleanup_attempts)
       VALUES ($1, $2, 'image', $3, $4, 'image/jpeg', 128, $5, 'https://example.test/media.jpg',
         'pending_cleanup', $6, 'integration-test-admin', 'integration test tombstone', 0)`,
      [assetId, productId, bucket, objectKey, "a".repeat(64), timestamp]
    );
    await pool.query(
      `INSERT INTO public.content (id, product_id, platform, content_type, status, created_at, updated_at)
       VALUES ($1, $2, 'instagram', 'image', 'draft', $3, $3)`,
      [contentId, productId, timestamp]
    );

    await assert.rejects(
      () => pool.query(
        `INSERT INTO public.media_assets (id, content_id, kind, source, reference, created_at, updated_at)
         VALUES ($1, $2, 'image', 'object-storage', $3, $4, $4)`,
        [randomUUID(), contentId, `${bucket}/${objectKey}`, timestamp]
      ),
      /not active and cannot be attached/
    );

    await pool.query(
      `INSERT INTO public.publication_jobs
        (id, content_id, idempotency_key, status, attempt_count, scheduled_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'processing', 1, $4, $4, $4)`,
      [jobId, contentId, `deletion-guard:${jobId}`, timestamp]
    );

    await assert.rejects(
      () => pool.query(
        `INSERT INTO public.publication_dispatch_reservations
          (id, job_id, content_id, provider, state, idempotency_key, snapshot, snapshot_hash, created_at, updated_at)
         VALUES ($1, $2, $3, 'instagram-graph', 'reserved', $4, $5::jsonb, $6, $7, $7)`,
        [
          reservationId,
          jobId,
          contentId,
          `deletion-guard:${reservationId}`,
          JSON.stringify({ mediaIntegrity: { productMediaAssets: [{ id: assetId }] } }),
          "b".repeat(64),
          timestamp
        ]
      ),
      /missing or deleted product media asset/
    );
  } finally {
    await pool.query("DELETE FROM public.publication_dispatch_reservations WHERE id = $1", [reservationId]);
    await pool.query("DELETE FROM public.publication_jobs WHERE id = $1", [jobId]);
    await pool.query("DELETE FROM public.media_assets WHERE content_id = $1", [contentId]);
    await pool.query("DELETE FROM public.content WHERE id = $1", [contentId]);
    await pool.query("DELETE FROM public.product_media_deletion_audits WHERE asset_id = $1", [assetId]);
    await pool.query("DELETE FROM public.product_media_assets WHERE id = $1", [assetId]);
    await pool.query("DELETE FROM public.products WHERE id = $1", [productId]);
    await pool.query("DELETE FROM public.marketplaces WHERE id = $1", [marketplaceId]);
    await pool.end();
  }
});
